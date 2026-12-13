import "server-only";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { notFound } from "next/navigation";
import { z } from "zod";
import { bookings, diningTables, restaurants } from "@/db/schema";
import { dateLabel, localTime, localToday } from "@/lib/booking-engine";
import { revalidateMenu } from "@/lib/menu-cache";
import { mintQrToken } from "@/lib/qr-token";
import { onlineBookingOn } from "@/lib/restaurant-settings";
import { recordAdminAction, recordAudit } from "@/lib/tenant/audit";
import { type TenantContext, type TenantTransaction, withTenant } from "@/lib/tenant/scope";

/**
 * Tables and their QR codes (spec 03). Writes are owner only (S-26): callers
 * check requireOwner(ctx). Spec 01's audit list doesn't include adding a table,
 * so only a platform admin's are audited.
 */

type Tenant = Pick<TenantContext, "restaurantId">;
type Writer = Tenant & Pick<TenantContext, "platformAdminId">;

/** The partial unique index that refuses a label already on a live table. */
const LABEL_INDEX = "tables_restaurant_id_label_unique";

const messages = {
  label: "Enter the table's label, up to 50 characters.",
  capacity: "Enter how many people the table seats, from 1 to 100.",
  labelTaken: "Another table already has that label.",
  bookable: "Choose whether the table can be booked online.",
};

// Messages are fixed strings, so a refused value is never echoed back.
const newTable = z.object({
  label: z
    .string(messages.label)
    .trim()
    .min(1, messages.label)
    .max(50, messages.label),
  // Digits only: Number("1e1") and Number("0x10") would pass as numbers.
  capacity: z
    .string(messages.capacity)
    .trim()
    .regex(/^[0-9]{1,3}$/, messages.capacity)
    .transform(Number)
    .refine((n) => n >= 1 && n <= 100, messages.capacity),
});

export type NewTable = z.output<typeof newTable>;

export const parseNewTable = (form: FormData) => {
  const result = newTable.safeParse(Object.fromEntries(form));
  return result.success
    ? ({ success: true, data: result.data } as const)
    : ({ success: false, message: result.error.issues[0].message } as const);
};

export const labelTakenMessage = messages.labelTaken;

const tableEdit = newTable.extend({
  // The form sends "false" first and "true" after it when the box is ticked,
  // and the last of a repeated field wins.
  bookable: z.enum(["true", "false"], messages.bookable).transform((v) => v === "true"),
});

export type TableEdit = z.output<typeof tableEdit>;

export const parseTableEdit = (form: FormData) => {
  const result = tableEdit.safeParse(Object.fromEntries(form));
  return result.success
    ? ({ success: true, data: result.data } as const)
    : ({ success: false, message: result.error.issues[0].message } as const);
};

export const parseDirection = (form: FormData) =>
  z.enum(["up", "down"]).safeParse(form.get("direction"));

/** The id in a table route. A malformed one is a 404, like an unknown one. */
export async function tableIdFrom(params: Promise<{ tableId: string }>) {
  const parsed = z.uuid().safeParse((await params).tableId);
  if (!parsed.success) notFound();
  return parsed.data;
}

const constraintOf = (error: unknown) =>
  (error as { cause?: { constraint?: unknown } } | null)?.cause?.constraint;

/**
 * Adds a table at the end of the list, with the token that lets customers scan
 * to it. The partial unique index is what refuses a label already on a live
 * table, so two owners adding "7" together can't both win. Audited for a
 * platform admin. The CSV import (tables-import.ts) places tables the same
 * way, in one insert: keep the two alike.
 */
export async function addTable(
  ctx: Writer,
  table: NewTable,
): Promise<"saved" | "label_taken"> {
  try {
    await withTenant(ctx, (tx) => insertTable(tx, ctx, table));
  } catch (error) {
    if (isLabelTaken(error)) return "label_taken";
    throw error;
  }
  return "saved";
}

/** addTable inside a transaction the caller holds; a taken label throws. */
export async function insertTable(tx: TenantTransaction, ctx: Writer, table: NewTable) {
  const { restaurantId } = ctx;
  const [added] = await tx
    .insert(diningTables)
    .values({
      ...table,
      restaurantId,
      qrToken: mintQrToken(),
      sortOrder: sql`(
        select coalesce(max(${diningTables.sortOrder}), -1) + 1 from ${diningTables}
        where ${eq(diningTables.restaurantId, restaurantId)}
      )`,
    })
    .returning({ id: diningTables.id });
  await recordAdminAction(tx, ctx, {
    action: "table.create",
    entityType: "table",
    entityId: added.id,
  });
}

/** Whether the database refused a label already on a live table. */
export const isLabelTaken = (error: unknown) => constraintOf(error) === LABEL_INDEX;

export type TableChange = "saved" | "not_found";

/** One live table of the restaurant: an archived one is as good as gone. */
const live = (restaurantId: string, tableId: string) =>
  and(
    eq(diningTables.restaurantId, restaurantId),
    eq(diningTables.id, tableId),
    isNull(diningTables.archivedAt),
  );

/** What a save of a table did, beyond saving it. */
export type TableSaved = { capacityChanged: boolean; bookingSwitchedOff: boolean };

/** Said only as far as it is true; undefined when there is nothing more than "Saved." */
export const tableSavedMessage = ({ capacityChanged, bookingSwitchedOff }: TableSaved) =>
  capacityChanged || bookingSwitchedOff
    ? "Saved." +
      (capacityChanged ? " The new number of seats applies to bookings made from now on." : "") +
      (bookingSwitchedOff ? " No table can be booked now, so online booking has switched off." : "")
    : undefined;

/**
 * Edits a table's label, capacity and bookable flag. A capacity change reaches
 * bookings made from now on only: a booking keeps the table it has. Making the
 * last bookable table walk-ins only switches online booking off in Postgres.
 */
export async function updateTable(
  ctx: Writer,
  tableId: string,
  edit: TableEdit,
): Promise<TableSaved | "not_found" | "label_taken"> {
  try {
    return await withTenant(ctx, async (tx) => {
      const [before] = await tx
        .select({ capacity: diningTables.capacity })
        .from(diningTables)
        .where(live(ctx.restaurantId, tableId));
      const wasOn = !edit.bookable && (await onlineBookingOn(tx, ctx.restaurantId));
      const updated = await tx
        .update(diningTables)
        .set(edit)
        .where(live(ctx.restaurantId, tableId))
        .returning({ id: diningTables.id });
      if (updated.length === 0) return "not_found";
      await recordAdminAction(tx, ctx, {
        action: "table.update",
        entityType: "table",
        entityId: tableId,
      });
      return {
        capacityChanged: before.capacity !== edit.capacity,
        bookingSwitchedOff: wasOn && !(await onlineBookingOn(tx, ctx.restaurantId)),
      };
    });
  } catch (error) {
    if (constraintOf(error) === LABEL_INDEX) return "label_taken";
    throw error;
  }
}

/**
 * Moves a table one place up or down the list. The live tables are numbered
 * afresh from 0 first, so ties and the gaps archiving leaves can't make a move
 * do nothing.
 *
 * Two moves at once run one after the other, and the second starts from what the
 * first saved, so neither is lost. That takes two reads: a locking select sorts
 * before it locks, so a move that waited would keep the order from before the
 * wait. The order is read once the locks are held. The locks go on in id order,
 * which never changes, so two moves can't deadlock, and they're the weak kind
 * that lets a foreign key check on a table through. A table added meanwhile isn't
 * locked: it can tie for last place, which the next move renumbers.
 */
export function moveTable(
  ctx: Writer,
  tableId: string,
  direction: "up" | "down",
): Promise<TableChange> {
  return withTenant(ctx, async (tx) => {
    const liveTables = and(
      eq(diningTables.restaurantId, ctx.restaurantId),
      isNull(diningTables.archivedAt),
    );
    await tx
      .select({ id: diningTables.id })
      .from(diningTables)
      .where(liveTables)
      .orderBy(asc(diningTables.id))
      .for("no key update");
    const tables = await tx
      .select({ id: diningTables.id, sortOrder: diningTables.sortOrder })
      .from(diningTables)
      .where(liveTables)
      .orderBy(asc(diningTables.sortOrder), asc(diningTables.label));
    const from = tables.findIndex(({ id }) => id === tableId);
    if (from === -1) return "not_found";

    const to = from + (direction === "up" ? -1 : 1);
    const order = tables.map(({ id }) => id);
    if (to >= 0 && to < order.length) [order[from], order[to]] = [order[to], order[from]];

    for (const [position, id] of order.entries()) {
      const current = tables.find((table) => table.id === id)!.sortOrder;
      if (current === position) continue;
      await tx
        .update(diningTables)
        .set({ sortOrder: position })
        .where(and(eq(diningTables.restaurantId, ctx.restaurantId), eq(diningTables.id, id)));
    }
    await recordAdminAction(tx, ctx, {
      action: "table.reorder",
      entityType: "table",
      entityId: tableId,
      details: { direction },
    });
    return "saved";
  });
}

/** The most bookings the refusal lists: a table is rarely booked this far ahead. */
const BLOCKING_LIST_LIMIT = 100;

/** The guard trigger's constraint name (migration 0023). */
const ARCHIVE_GUARD = "tables_archive_guard";

export type BlockingBooking = {
  id: string;
  startsAt: string;
  status: "confirmed" | "seated";
  guestName: string;
  partySize: number;
  /** "Fri 6 Nov, 19:00 · Tendai · 4 guests", on the restaurant's clock. Never a phone. */
  summary: string;
};

/**
 * The bookings that stop a table being archived, soonest first: confirmed or
 * seated, hold not yet ended (the same booking_holds_table the trigger judges by,
 * so the list and the refusal can't disagree). Guest name and party only: no phone.
 */
async function blockingBookings(
  tx: TenantTransaction,
  restaurantId: string,
  tableId: string,
): Promise<BlockingBooking[]> {
  const [{ timezone }] = await tx
    .select({ timezone: restaurants.timezone })
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId));
  const rows = await tx
    .select({
      id: bookings.id,
      startsAt: bookings.startsAt,
      status: bookings.status,
      guestName: bookings.guestName,
      partySize: bookings.partySize,
    })
    .from(bookings)
    .where(
      and(
        eq(bookings.restaurantId, restaurantId),
        eq(bookings.tableId, tableId),
        // Keeps this off the table's whole history. Safe by bookings_hold_capped: no
        // hold outlasts its start by more, so nothing older can still hold the table.
        sql`${bookings.startsAt} > now() - interval '960 minutes'`,
        sql`public.booking_holds_table(${bookings.status}, ${bookings.holdEndsAt})`,
      ),
    )
    .orderBy(asc(bookings.startsAt), asc(bookings.id))
    .limit(BLOCKING_LIST_LIMIT);
  return rows.map((row) => ({
    id: row.id,
    startsAt: row.startsAt.toISOString(),
    status: row.status as "confirmed" | "seated",
    guestName: row.guestName,
    partySize: row.partySize,
    summary:
      `${dateLabel(localToday(row.startsAt, timezone))}, ${localTime(row.startsAt, timezone)}` +
      ` · ${row.guestName} · ${row.partySize} ${row.partySize === 1 ? "guest" : "guests"}` +
      (row.status === "seated" ? " (seated now)" : ""),
  }));
}

export type ArchiveOutcome =
  | TableChange
  | { blocked: { message: string; bookings: BlockingBooking[] } };

const blockedBy = (label: string, list: BlockingBooking[]) => ({
  blocked: {
    message: list.length
      ? `Table ${label} still has upcoming bookings. Move or cancel them, then archive it.`
      : `Table ${label} just got a booking. Try again.`,
    bookings: list,
  },
});

/**
 * Archives a table: off the list and the print sheet, and its printed code
 * stops working. The label is free to use again. A found /t/ page is cached, so
 * the menu's cache is refreshed once this has committed.
 *
 * A table with future bookings isn't archived (spec 03): they're listed instead.
 * The list read first is for the screen. What holds when a guest confirms at the
 * moment of the archive is the database's guard (migration 0023), whose refusal is
 * answered with the list as it stands then.
 */
export async function archiveTable(ctx: Writer, tableId: string): Promise<ArchiveOutcome> {
  const { restaurantId } = ctx;
  let outcome: ArchiveOutcome;
  try {
    outcome = await withTenant(ctx, async (tx): Promise<ArchiveOutcome> => {
      const [table] = await tx
        .select({ label: diningTables.label })
        .from(diningTables)
        .where(live(restaurantId, tableId));
      if (!table) return "not_found";
      const blocking = await blockingBookings(tx, restaurantId, tableId);
      if (blocking.length > 0) return blockedBy(table.label, blocking);

      const archived = await tx
        .update(diningTables)
        .set({ archivedAt: sql`now()` })
        .where(live(restaurantId, tableId))
        .returning({ id: diningTables.id });
      if (archived.length === 0) return "not_found";
      await recordAdminAction(tx, ctx, {
        action: "table.archive",
        entityType: "table",
        entityId: tableId,
      });
      return "saved";
    });
  } catch (error) {
    if (constraintOf(error) !== ARCHIVE_GUARD) throw error;
    // Lost a race with a confirm: the guard refused, so the table is still live.
    return withTenant(ctx, async (tx) => {
      const [table] = await tx
        .select({ label: diningTables.label })
        .from(diningTables)
        .where(live(restaurantId, tableId));
      return table
        ? blockedBy(table.label, await blockingBookings(tx, restaurantId, tableId))
        : "not_found";
    });
  }
  if (outcome === "saved") revalidateMenu(ctx);
  return outcome;
}

/**
 * Gives a live table a new token, so the printed code stops working at once
 * (spec 03). The old token is not kept anywhere: it resolves to nothing, so its
 * scan gets the out-of-date page, which is also why that page has no menu link.
 * On spec 01's audit list, so an owner's is audited too. Neither token is ever
 * logged or put in the entry. The page is cached under the restaurant's tag with
 * the old token as its key, so that tag is expired once this has committed.
 */
export async function regenerateQrToken(
  ctx: Tenant & Pick<TenantContext, "staffId" | "platformAdminId">,
  tableId: string,
): Promise<"done" | "not_found"> {
  const outcome = await withTenant(ctx, async (tx) => {
    const [table] = await tx
      .update(diningTables)
      .set({ qrToken: mintQrToken(), tokenRotatedAt: sql`now()` })
      .where(
        and(
          eq(diningTables.restaurantId, ctx.restaurantId),
          eq(diningTables.id, tableId),
          isNull(diningTables.archivedAt),
        ),
      )
      .returning({ id: diningTables.id, label: diningTables.label });
    if (!table) return "not_found" as const;
    await recordAudit(tx, ctx, {
      action: "table.regenerate_qr",
      entityType: "table",
      entityId: table.id,
      details: { label: table.label },
    });
    return "done" as const;
  });
  if (outcome === "done") revalidateMenu(ctx);
  return outcome;
}

/** A restaurant's live tables, in the order staff set. */
export function listTables(ctx: Tenant) {
  const { restaurantId } = ctx;
  return withTenant(ctx, (tx) =>
    tx
      .select({
        id: diningTables.id,
        label: diningTables.label,
        capacity: diningTables.capacity,
        bookable: diningTables.bookable,
        qrToken: diningTables.qrToken,
      })
      .from(diningTables)
      .where(
        and(
          eq(diningTables.restaurantId, restaurantId),
          isNull(diningTables.archivedAt),
        ),
      )
      .orderBy(asc(diningTables.sortOrder), asc(diningTables.label)),
  );
}

/** What a printed card says besides the table: whose it is, the Wi-Fi, and the menu link for the generic card. */
export function getPrintHeader(ctx: Tenant) {
  const { restaurantId } = ctx;
  return withTenant(ctx, async (tx) => {
    const [restaurant] = await tx
      .select({
        name: restaurants.name,
        wifiName: restaurants.wifiName,
        wifiPassword: restaurants.wifiPassword,
        menuToken: restaurants.menuToken,
      })
      .from(restaurants)
      .where(eq(restaurants.id, restaurantId));
    return restaurant;
  });
}
