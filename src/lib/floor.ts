import "server-only";
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { notFound } from "next/navigation";
import { z } from "zod";
import { diningTables, orderItems, orders, restaurants, tableSessions } from "@/db/schema";
import { REOPEN_WINDOW_MINUTES, lastSessionOf } from "@/lib/closing";
import { moveItem } from "@/lib/kitchen";
import { sumAmounts, timesQuantity } from "@/lib/pricing";
import { IDLE_EXPIRY_MINUTES } from "@/lib/session-idle";
import { recordAudit } from "@/lib/tenant/audit";
import { type TenantContext, type TenantTransaction, withTenant } from "@/lib/tenant/scope";

/**
 * Front-of-house's view of the floor (spec 06, Staff: floor view), for owner and
 * staff alike (S-26): every live table with the state of its open session, a
 * table's orders and items, mark delivered, and dismissing a waiter call (#77).
 * Voiding and rejecting are in src/lib/voids.ts (#73), clearing and
 * force-closing and reopening in src/lib/closing.ts (#74, #76).
 */

type Tenant = Pick<TenantContext, "restaurantId">;
type Actor = Pick<TenantContext, "restaurantId" | "staffId" | "platformAdminId">;

type ItemStatus = (typeof orderItems.$inferSelect)["status"];

/** The statuses the grid counts. A voided line was never served or owed, so it isn't one of them. */
const counted = ["placed", "cooking", "done", "delivered"] as const;
export type ItemCounts = Record<(typeof counted)[number], number>;

const noCounts = (): ItemCounts => ({ placed: 0, cooking: 0, done: 0, delivered: 0 });

/**
 * The live tables in sort order, each with its open session, if any, found
 * from the table on table_sessions_one_open_per_table. Not a read of the
 * restaurant's sessions filtered on status: as app_tenant, under RLS, Postgres
 * can't use status's statistics (the enum's comparisons aren't leakproof), so
 * it would read every session the restaurant ever had to find the open ones.
 * Exported, with floorCounts, so a test can EXPLAIN exactly what the grid sends.
 */
export const floorTables = (tx: TenantTransaction, ctx: Tenant) =>
  tx
    .select({
      id: diningTables.id,
      label: diningTables.label,
      capacity: diningTables.capacity,
      sessionId: tableSessions.id,
      openedAt: tableSessions.openedAt,
      waiterRequestedAt: tableSessions.waiterRequestedAt,
      // Idle expiry's test (spec 06), on the clock last_activity_at is written by.
      idle: sql<boolean | null>`${tableSessions.lastActivityAt} <= now() - make_interval(mins => ${IDLE_EXPIRY_MINUTES})`,
    })
    .from(diningTables)
    .leftJoin(
      tableSessions,
      and(
        eq(tableSessions.restaurantId, diningTables.restaurantId),
        eq(tableSessions.tableId, diningTables.id),
        eq(tableSessions.status, "open"),
      ),
    )
    .where(and(eq(diningTables.restaurantId, ctx.restaurantId), isNull(diningTables.archivedAt)))
    .orderBy(asc(diningTables.sortOrder), asc(diningTables.label));

/**
 * The counted lines of the given sessions by session and status, read from
 * their orders (orders_restaurant_id_session_id_placed_at_index) and those
 * orders' lines, so none of the restaurant's history is read.
 */
export const floorCounts = (tx: TenantTransaction, ctx: Tenant, sessionIds: string[]) =>
  tx
    .select({
      sessionId: orders.sessionId,
      status: orderItems.status,
      lines: sql<number>`count(*)::int`,
    })
    .from(orders)
    .innerJoin(
      orderItems,
      and(eq(orderItems.restaurantId, orders.restaurantId), eq(orderItems.orderId, orders.id)),
    )
    .where(
      and(
        eq(orders.restaurantId, ctx.restaurantId),
        inArray(orders.sessionId, sessionIds),
        inArray(orderItems.status, [...counted]),
      ),
    )
    .groupBy(orders.sessionId, orderItems.status);

/**
 * The latest session of each given table, by table_latest_session (migration
 * 0048), the reopen rule's own pinned probe: one entry at the newest end of
 * table_sessions_table_opened each. Not a join to table_sessions on the
 * function: Postgres plans that as a scan of the restaurant's sessions
 * (EXPLAIN-tested). Exported so a test can EXPLAIN it.
 */
export const latestSessionIds = (tx: TenantTransaction, ctx: Tenant, tableIds: string[]) =>
  tx
    .select({ id: sql<string | null>`table_latest_session(${diningTables.restaurantId}, ${diningTables.id})` })
    .from(diningTables)
    .where(and(eq(diningTables.restaurantId, ctx.restaurantId), inArray(diningTables.id, tableIds)));

/**
 * Of those sessions, the ones that closed within the reopen window (#76, #102),
 * read by their keys alone. Exported so a test can EXPLAIN it.
 */
export const reopenableAmong = (tx: TenantTransaction, ctx: Tenant, sessionIds: string[]) =>
  tx
    .select({ tableId: tableSessions.tableId })
    .from(tableSessions)
    .where(
      and(
        eq(tableSessions.restaurantId, ctx.restaurantId),
        inArray(tableSessions.id, sessionIds),
        eq(tableSessions.status, "closed"),
        sql`${tableSessions.closedAt} > now() - make_interval(mins => ${REOPEN_WINDOW_MINUTES})`,
      ),
    );

/** The free tables, of those given, whose last session can still be reopened: two reads, however many. */
async function reopenableTables(tx: TenantTransaction, ctx: Tenant, tableIds: string[]) {
  if (tableIds.length === 0) return new Set<string>();
  const latest = (await latestSessionIds(tx, ctx, tableIds)).flatMap((row) => (row.id ? [row.id] : []));
  if (latest.length === 0) return new Set<string>();
  return new Set((await reopenableAmong(tx, ctx, latest)).map((row) => row.tableId));
}

/**
 * The live tables in sort order, each free, open or flagged, with its open
 * session's item counts, and each free one saying whether its last session can
 * still be reopened (#102). Flagged (spec 06) is an open session idle long enough
 * for idle expiry that the job can't close, because a line is still placed,
 * cooking or done: staff need to deliver, void or force-close it.
 */
export function getFloor(ctx: Tenant) {
  return withTenant(ctx, async (tx) => {
    const [{ timezone }] = await tx
      .select({ timezone: restaurants.timezone })
      .from(restaurants)
      .where(eq(restaurants.id, ctx.restaurantId));
    const tables = await floorTables(tx, ctx);
    const sessionIds = tables.flatMap((table) => (table.sessionId ? [table.sessionId] : []));
    // One grouped read of the open sessions' lines (spec 06: counts by status).
    const grouped = sessionIds.length === 0 ? [] : await floorCounts(tx, ctx, sessionIds);
    const freeIds = tables.flatMap((table) => (table.sessionId ? [] : [table.id]));
    const reopenable = await reopenableTables(tx, ctx, freeIds);

    return {
      timezone,
      tables: tables.map(({ sessionId, openedAt, waiterRequestedAt, idle, ...table }) => {
        const counts = noCounts();
        for (const row of grouped) {
          if (row.sessionId === sessionId) counts[row.status as keyof ItemCounts] = row.lines;
        }
        const inPlay = counts.placed + counts.cooking + counts.done > 0;
        return {
          ...table,
          status: !sessionId
            ? ("free" as const)
            : idle && inPlay
              ? ("flagged" as const)
              : ("open" as const),
          openedAt: openedAt ?? null,
          /** A free table whose last session closed within the reopen window and can be reopened (#76). */
          reopenable: reopenable.has(table.id),
          /** Since when the open session has been calling a waiter (spec 06, proposed), if it is. */
          waiterRequestedAt: waiterRequestedAt ?? null,
          counts,
        };
      }),
    };
  });
}

/**
 * The floor's poll (#86): the tables calling a waiter, and a version that
 * changes when anything the page shows does, so the page reloads itself then
 * and not otherwise. It is the page's own reads (the grid's, or one table's
 * detail: indexed, none of the restaurant's history), hashed. The minute is in
 * it, so "35 min open" stays right. `tableId` is the detail page's table; one
 * that is gone (archived, or not this restaurant's) answers the version "gone",
 * which makes the page reload into its 404.
 */
export type FloorLive = { version: string; now: string; calls: { tableId: string; since: string }[] };

const versionOf = (shown: unknown, now: Date) =>
  createHash("sha1")
    .update(JSON.stringify([Math.floor(now.getTime() / 60_000), shown]))
    .digest("hex");

export const floorLive = (floor: Awaited<ReturnType<typeof getFloor>>, now: Date): FloorLive => ({
  version: versionOf(floor, now),
  now: now.toISOString(),
  calls: floor.tables.flatMap((table) =>
    table.waiterRequestedAt ? [{ tableId: table.id, since: table.waiterRequestedAt.toISOString() }] : [],
  ),
});

export const tableLive = (detail: Awaited<ReturnType<typeof getTableDetail>>, now: Date): FloorLive =>
  detail === null
    ? { version: "gone", now: now.toISOString(), calls: [] }
    : {
        version: versionOf(detail, now),
        now: now.toISOString(),
        calls: detail.session?.waiterRequestedAt
          ? [{ tableId: detail.table.id, since: detail.session.waiterRequestedAt.toISOString() }]
          : [],
      };

export async function getFloorLive(ctx: Tenant, tableId?: string, now = new Date()) {
  return tableId === undefined ? floorLive(await getFloor(ctx), now) : tableLive(await getTableDetail(ctx, tableId), now);
}

type Amounts = { usd: string | null; zig: string | null };
type TableItem = {
  id: string;
  name: string;
  quantity: number;
  note: string | null;
  status: ItemStatus;
  /** Frozen unit price times quantity (S-21). */
  price: Amounts;
};

/**
 * What the table owes: the frozen prices of every line that isn't voided (a
 * voided line was never served or owed), per currency. A currency is null when
 * a counted line has no price in it, since a sum with a hole in it would be too
 * low. Exact arithmetic (src/lib/pricing.ts).
 */
export function billTotal(items: { status: ItemStatus; price: Amounts }[]): Amounts {
  const counted = items.filter((item) => item.status !== "voided");
  const sum = (currency: keyof Amounts) => {
    const amounts = counted.map((item) => item.price[currency]);
    return amounts.some((amount) => amount === null) ? null : sumAmounts(amounts as string[]);
  };
  return { usd: sum("usd"), zig: sum("zig") };
}

/**
 * One live table with every order and line of its open session, oldest first, or
 * null when there is no such live table here. A free table has no session and no
 * orders: a closed session's belong to a bill nobody is serving any more. It has
 * `reopenable`, its last session, when that closed within the reopen window and
 * no party has opened the table since (#76).
 */
export function getTableDetail(ctx: Tenant, tableId: string) {
  return withTenant(ctx, async (tx) => {
    const [{ timezone, currencyMode }] = await tx
      .select({ timezone: restaurants.timezone, currencyMode: restaurants.currencyMode })
      .from(restaurants)
      .where(eq(restaurants.id, ctx.restaurantId));
    const [table] = await tx
      .select({ id: diningTables.id, label: diningTables.label, capacity: diningTables.capacity })
      .from(diningTables)
      .where(
        and(
          eq(diningTables.restaurantId, ctx.restaurantId),
          eq(diningTables.id, tableId),
          isNull(diningTables.archivedAt),
        ),
      );
    if (!table) return null;

    const [session] = await tx
      .select({
        id: tableSessions.id,
        openedAt: tableSessions.openedAt,
        waiterRequestedAt: tableSessions.waiterRequestedAt,
        idle: sql<boolean>`${tableSessions.lastActivityAt} <= now() - make_interval(mins => ${IDLE_EXPIRY_MINUTES})`,
      })
      .from(tableSessions)
      .where(
        and(
          eq(tableSessions.restaurantId, ctx.restaurantId),
          eq(tableSessions.tableId, table.id),
          eq(tableSessions.status, "open"),
        ),
      );
    if (!session) {
      // A free table offers its last party's session back within the reopen window (#76).
      const [last] = await lastSessionOf(tx, ctx, table.id);
      const reopenable =
        last?.status === "closed" && last.inWindow && last.closedAt
          ? { id: last.id, closedAt: last.closedAt, closeReason: last.closeReason }
          : null;
      return { timezone, currencyMode, table, session: null, orders: [], reopenable, flagged: false, total: null };
    }

    const rows = await tx
      .select({
        orderId: orders.id,
        customerName: orders.customerName,
        placedAt: orders.placedAt,
        itemId: orderItems.id,
        name: orderItems.nameSnapshot,
        quantity: orderItems.quantity,
        note: orderItems.note,
        status: orderItems.status,
        unitPriceUsd: orderItems.unitPriceUsd,
        unitPriceZig: orderItems.unitPriceZig,
      })
      .from(orders)
      .innerJoin(
        orderItems,
        and(eq(orderItems.restaurantId, orders.restaurantId), eq(orderItems.orderId, orders.id)),
      )
      .where(and(eq(orders.restaurantId, ctx.restaurantId), eq(orders.sessionId, session.id)))
      .orderBy(asc(orders.placedAt), asc(orders.id), asc(orderItems.id));

    const byOrder = new Map<
      string,
      { id: string; customerName: string; placedAt: Date; items: TableItem[] }
    >();
    for (const row of rows) {
      const order =
        byOrder.get(row.orderId) ??
        { id: row.orderId, customerName: row.customerName, placedAt: row.placedAt, items: [] };
      order.items.push({
        id: row.itemId,
        name: row.name,
        quantity: row.quantity,
        note: row.note,
        status: row.status,
        // What the line cost when it was ordered, times its quantity; null for a currency that couldn't be worked out then.
        price: {
          usd: row.unitPriceUsd === null ? null : timesQuantity(row.unitPriceUsd, row.quantity),
          zig: row.unitPriceZig === null ? null : timesQuantity(row.unitPriceZig, row.quantity),
        },
      });
      byOrder.set(row.orderId, order);
    }
    const all = [...byOrder.values()];
    const items = all.flatMap((order) => order.items);
    return {
      timezone,
      currencyMode,
      table,
      session,
      orders: all,
      reopenable: null,
      // An open session idle long enough for idle expiry, with a line the job can't close over (spec 06).
      flagged: session.idle && items.some((item) => ["placed", "cooking", "done"].includes(item.status)),
      total: billTotal(items),
    };
  });
}

export type DeliverOutcome =
  | { outcome: "done" }
  | { outcome: "not_found" }
  /** Someone else got there first, or the line was never done. */
  | { outcome: "wrong_status"; status: ItemStatus };

export type DismissOutcome =
  | { outcome: "done" }
  /** No call was pending, or someone else dismissed it first. */
  | { outcome: "nothing_pending" }
  | { outcome: "not_found" };

/**
 * Staff answer a table's "Call a waiter" (spec 06, proposed: the spec doesn't say
 * how a call ends). Clears the flag on the table's open session, and audits who
 * did it, only when it was pending, so two staff dismissing at once leave one
 * entry. Not activity: only the customer's call keeps a session alive.
 */
export function dismissWaiter(actor: Actor, tableId: string): Promise<DismissOutcome> {
  return withTenant(actor, async (tx) => {
    const [table] = await tx
      .select({ id: diningTables.id })
      .from(diningTables)
      .where(
        and(
          eq(diningTables.restaurantId, actor.restaurantId),
          eq(diningTables.id, tableId),
          isNull(diningTables.archivedAt),
        ),
      );
    if (!table) return { outcome: "not_found" };
    const [cleared] = await tx
      .update(tableSessions)
      .set({ waiterRequestedAt: null })
      .where(
        and(
          eq(tableSessions.restaurantId, actor.restaurantId),
          eq(tableSessions.tableId, table.id),
          eq(tableSessions.status, "open"),
          isNotNull(tableSessions.waiterRequestedAt),
        ),
      )
      .returning({ id: tableSessions.id });
    if (!cleared) return { outcome: "nothing_pending" };
    await recordAudit(tx, actor, {
      action: "session.waiter_dismiss",
      entityType: "table_session",
      entityId: cleared.id,
    });
    return { outcome: "done" };
  });
}

/** The id in an order item route. A malformed one is a 404, like an unknown one. */
export async function orderItemIdFrom(params: Promise<{ itemId: string }>) {
  const parsed = z.uuid().safeParse((await params).itemId);
  if (!parsed.success) notFound();
  return parsed.data;
}

/**
 * Front-of-house hands a finished line over (spec 07: Delivered is set by them).
 * This is the kitchen board's own `done → delivered` move (moveItem), so the two
 * ways to deliver are one behaviour: `WHERE status = 'done'` gives two taps at
 * once one winner, the open session's last activity moves in the same
 * transaction, and the change is audited as `order_item.status` for owner and
 * staff alike. Delivering the last line leaves the session open: only clearing
 * the table closes it (spec 06, Sessions).
 */
export async function markItemDelivered(actor: Actor, itemId: string): Promise<DeliverOutcome> {
  const moved = await moveItem(actor, itemId, "done", "delivered");
  return moved.outcome === "done" ? { outcome: "done" } : moved;
}
