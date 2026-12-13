import { renderToStaticMarkup } from "react-dom/server";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { diningTables, orderItems, orders, restaurants, tableSessions } from "@/db/schema";
import type { TenantContext } from "@/lib/tenant";
import { openOwnerDatabase, testDatabaseSettings } from "../../../../test/integration/database";
import { orderingRestaurant } from "../../../../test/integration/ordering";
import { localTime } from "@/lib/booking-engine";
import { FloorScreen } from "./floor-screen";
import { TableDetailScreen } from "./table-detail-screen";

/** The floor as markup, on a restaurant of its own. Who's asking is faked: access.int.test.ts has the real seam. */
const session = vi.hoisted(() => ({ tenant: undefined as unknown }));
vi.mock("@/lib/tenant", async (original) => ({
  ...(await original<typeof import("@/lib/tenant")>()),
  getTenantContext: async () => session.tenant as TenantContext,
}));

vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh() {} }),
}));

const owner = openOwnerDatabase();
beforeAll(() => {
  vi.stubEnv("DATABASE_URL", testDatabaseSettings().connectionString);
});
afterAll(async () => {
  await owner.pool.end();
  vi.unstubAllEnvs();
});

type Restaurant = Awaited<ReturnType<typeof orderingRestaurant>>;
const as = (r: Restaurant, role: "owner" | "staff" = "staff") => {
  session.tenant = { restaurantId: r.restaurantId, staffId: r.staffId, role };
};

async function openTable(
  r: Restaurant,
  lines: (Partial<typeof orderItems.$inferInsert>)[],
  { openedAt = new Date(), customerName = "Tariro" } = {},
) {
  const [{ id: sessionId }] = await owner.db
    .insert(tableSessions)
    .values({ restaurantId: r.restaurantId, tableId: r.tableId, openedAt })
    .returning({ id: tableSessions.id });
  const [{ id: orderId }] = await owner.db
    .insert(orders)
    .values({ restaurantId: r.restaurantId, sessionId, customerName })
    .returning({ id: orders.id });
  for (const line of lines) {
    await owner.db.insert(orderItems).values({
      restaurantId: r.restaurantId,
      orderId,
      menuItemId: r.itemId,
      nameSnapshot: "Beef stew",
      quantity: 2,
      unitPriceUsd: "8",
      ...line,
    });
  }
}

describe("the floor screen", () => {
  it.each(["owner", "staff"] as const)("shows a free table with a link to its detail, for %s", async (role) => {
    const r = await orderingRestaurant(owner.db);
    as(r, role);

    const html = renderToStaticMarkup(await FloorScreen());

    expect(html).toContain("Table 7");
    expect(html).toContain("Free");
    expect(html).toContain(`href="/dashboard/floor/${r.tableId}"`);
  });

  it("never breaks its Free or Open pill, however long the label beside it (#94)", async () => {
    const r = await orderingRestaurant(owner.db);
    await owner.db.update(diningTables).set({ label: "W".repeat(50) }).where(eq(diningTables.id, r.tableId));
    as(r);
    const pillClass = async (word: string) =>
      new RegExp(`class="([^"]*)"[^>]*>${word}</span>`).exec(renderToStaticMarkup(await FloorScreen()))![1].split(" ");
    expect(await pillClass("Free")).toEqual(expect.arrayContaining(["shrink-0", "whitespace-nowrap"]));
    await openTable(r, [{ status: "placed" }]);
    expect(await pillClass("Open")).toEqual(expect.arrayContaining(["shrink-0", "whitespace-nowrap"]));
  });

  it("names a table labelled only a number as a table, on the grid and in detail (#99)", async () => {
    const r = await orderingRestaurant(owner.db);
    await owner.db.update(diningTables).set({ label: "12" }).where(eq(diningTables.id, r.tableId));
    as(r);
    expect(renderToStaticMarkup(await FloorScreen())).toContain(">Table 12<");
    expect(renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId }))).toContain("Table 12<");
  });

  it("shows an open table with its time open on the restaurant's clock and its item counts", async () => {
    const r = await orderingRestaurant(owner.db);
    as(r);
    await owner.db.update(restaurants).set({ timezone: "Pacific/Auckland" }).where(eq(restaurants.id, r.restaurantId));
    // 10:00 UTC is 23:00 in Auckland in January (UTC+13), and 35 minutes before "now".
    await openTable(r, [{ status: "placed" }, { status: "cooking" }, { status: "done" }, { status: "done" }], {
      openedAt: new Date("2031-01-01T10:00:00Z"),
    });

    const html = renderToStaticMarkup(await FloorScreen({ now: new Date("2031-01-01T10:35:00Z") }));

    expect(html).toContain("Open");
    expect(html).toContain("since 23:00");
    expect(html).toContain("35 min");
    expect(html).toMatch(/Placed[^0-9]*1/);
    expect(html).toMatch(/Cooking[^0-9]*1/);
    expect(html).toMatch(/Done[^0-9]*2/);
    expect(html).toMatch(/Delivered[^0-9]*0/);
  });

  it("says so when the restaurant has no tables", async () => {
    const r = await orderingRestaurant(owner.db);
    await owner.db.update(diningTables).set({ archivedAt: new Date() }).where(eq(diningTables.id, r.tableId));
    as(r, "owner");

    expect(renderToStaticMarkup(await FloorScreen())).toContain("No tables yet");
  });

  it("shows only its own restaurant's tables", async () => {
    const mine = await orderingRestaurant(owner.db);
    const theirs = await orderingRestaurant(owner.db, { name: "Theirs" });
    await owner.db.update(diningTables).set({ label: "Secret table" }).where(eq(diningTables.id, theirs.tableId));
    as(mine);

    expect(renderToStaticMarkup(await FloorScreen())).not.toContain("Secret table");
  });
});

describe("a flagged table", () => {
  it("is marked on the grid as idle with items not delivered", async () => {
    const r = await orderingRestaurant(owner.db);
    as(r);
    await openTable(r, [{ status: "cooking" }]);
    await owner.db
      .update(tableSessions)
      .set({ lastActivityAt: new Date(Date.now() - 100 * 60_000) })
      .where(eq(tableSessions.tableId, r.tableId));

    const html = renderToStaticMarkup(await FloorScreen());

    expect(html).toContain("Flagged");
    expect(html).toContain("No activity for 90 minutes, and items not delivered");
  });

  it("isn't marked on a table with recent activity", async () => {
    const r = await orderingRestaurant(owner.db);
    as(r);
    await openTable(r, [{ status: "cooking" }]);

    expect(renderToStaticMarkup(await FloorScreen())).not.toContain("Flagged");
  });
});

describe("a reopenable table on the grid (#102)", () => {
  it("is marked on a free table whose last session can still be reopened", async () => {
    const r = await orderingRestaurant(owner.db);
    as(r);
    expect(renderToStaticMarkup(await FloorScreen())).not.toContain("can be reopened");

    await owner.db.execute(sql`
      insert into table_sessions (restaurant_id, table_id, status, opened_at, closed_at, close_reason)
      values (${r.restaurantId}, ${r.tableId}, 'closed', now() - interval '1 hour', now() - interval '3 minutes', 'staff_clear')`);
    expect(renderToStaticMarkup(await FloorScreen())).toContain("Last session can be reopened");
  });
});

describe("a table calling a waiter", () => {
  const calling = async (r: Restaurant) => {
    await openTable(r, [{ status: "placed" }]);
    await owner.db
      .update(tableSessions)
      .set({ waiterRequestedAt: new Date("2031-01-01T10:05:00Z") })
      .where(eq(tableSessions.tableId, r.tableId));
  };

  it("is marked on the grid with its time on the restaurant's clock, and can be dismissed from there", async () => {
    const r = await orderingRestaurant(owner.db);
    as(r);
    await owner.db.update(restaurants).set({ timezone: "Pacific/Auckland" }).where(eq(restaurants.id, r.restaurantId));
    await calling(r);

    const html = renderToStaticMarkup(await FloorScreen());

    expect(html).toContain("Calling since 23:05");
    expect(html).toContain(`action="/api/floor/${r.tableId}/dismiss-waiter"`);
  });

  it("is marked on the table's detail too, with the same dismiss", async () => {
    const r = await orderingRestaurant(owner.db);
    as(r);
    await calling(r);

    const html = renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId }));

    expect(html).toContain("Calling a waiter since");
    expect(html).toContain(`action="/api/floor/${r.tableId}/dismiss-waiter"`);
  });

  it("shows nothing, and no dismiss, on a table that isn't calling", async () => {
    const r = await orderingRestaurant(owner.db);
    as(r);
    await openTable(r, [{ status: "placed" }]);

    const grid = renderToStaticMarkup(await FloorScreen());
    const detail = renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId }));

    for (const html of [grid, detail]) {
      expect(html).not.toContain("Calling");
      expect(html).not.toContain("dismiss-waiter");
    }
  });
});

describe("the table detail screen", () => {
  it("lists orders and items with customer name, note and status, escaping what a customer typed", async () => {
    const r = await orderingRestaurant(owner.db);
    as(r);
    await openTable(r, [{ note: "No <b>onions</b>", status: "cooking" }], { customerName: "<i>Tariro</i>" });

    const html = renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId }));

    expect(html).toContain("Table 7");
    expect(html).toContain("&lt;i&gt;Tariro&lt;/i&gt;");
    expect(html).toMatch(/>2 ×<\/span>.*>Beef stew</);
    expect(html).toContain("No &lt;b&gt;onions&lt;/b&gt;");
    expect(html).toContain("Cooking");
  });

  it("offers Mark delivered on done items only, posting to the deliver endpoint", async () => {
    const r = await orderingRestaurant(owner.db);
    as(r);
    await openTable(r, [{ status: "placed" }, { status: "done" }, { status: "delivered" }]);
    const [done] = await owner.db.select().from(orderItems)
      .where(and(eq(orderItems.status, "done"), eq(orderItems.restaurantId, r.restaurantId)));

    const html = renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId }));

    expect(html.match(/Mark delivered/g)).toHaveLength(1);
    expect(html).toContain(`action="/api/order-items/${done.id}/deliver"`);
  });

  it("offers Void, with a required reason in its dialog, on items not yet delivered or voided (#73)", async () => {
    const r = await orderingRestaurant(owner.db);
    as(r);
    await openTable(r, [
      { status: "placed" },
      { status: "done" },
      { status: "delivered" },
      { status: "voided", voidReason: "Mistake", voidedBy: r.staffId },
    ]);
    const lines = await owner.db.select().from(orderItems).where(eq(orderItems.restaurantId, r.restaurantId));
    const id = (status: string) => lines.find((line) => line.status === status)!.id;

    const html = renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId }));

    expect(html).toContain(`action="/api/order-items/${id("placed")}/void"`);
    expect(html).toContain(`action="/api/order-items/${id("done")}/void"`);
    expect(html).not.toContain(`/api/order-items/${id("delivered")}/void`);
    expect(html).not.toContain(`/api/order-items/${id("voided")}/void`);
    // The reason is typed in the confirmation dialog inside each form; the dialog checks it's there (confirm-dialog.test.tsx) and the route refuses a blank one.
    for (const status of ["placed", "done"]) {
      const form = html.match(new RegExp(`<form[^>]*action="/api/order-items/${id(status)}/void"[^>]*>.*?</form>`))?.[0] ?? "";
      expect(form).toMatch(/<textarea[^>]*name="reason"[^>]*maxLength="200"/i);
    }
    expect(html).toContain("Required. Recorded with the void.");
    expect(html).toContain("Voided");
  });

  it("offers Reject order on an order with an item still to void, and not on one that's all delivered or voided (#73)", async () => {
    const r = await orderingRestaurant(owner.db);
    as(r);
    await openTable(r, [{ status: "delivered" }, { status: "cooking" }]);
    const [live] = await owner.db.select().from(orders).where(eq(orders.restaurantId, r.restaurantId));
    const [{ id: sessionId }] = await owner.db.select().from(tableSessions)
      .where(eq(tableSessions.restaurantId, r.restaurantId));
    const [{ id: finished }] = await owner.db
      .insert(orders)
      .values({ restaurantId: r.restaurantId, sessionId, customerName: "Farai" })
      .returning({ id: orders.id });
    await owner.db.insert(orderItems).values({
      restaurantId: r.restaurantId,
      orderId: finished,
      menuItemId: r.itemId,
      nameSnapshot: "Rice",
      quantity: 1,
      status: "delivered",
    });

    const html = renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId }));

    expect(html).toContain(`action="/api/orders/${live.id}/reject"`);
    expect(html).not.toContain(`/api/orders/${finished}/reject`);
  });

  it("offers Clear table and Force-close, with a required reason, each naming the session it shows (#74)", async () => {
    const r = await orderingRestaurant(owner.db);
    as(r);
    await openTable(r, [{ status: "cooking" }, { status: "delivered" }]);
    const [{ id: lineId }] = await owner.db.select().from(orderItems)
      .where(and(eq(orderItems.restaurantId, r.restaurantId), eq(orderItems.status, "cooking")));
    const [{ id: sessionId }] = await owner.db.select().from(tableSessions)
      .where(eq(tableSessions.restaurantId, r.restaurantId));

    const html = renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId }));

    const formOf = (action: string) =>
      html.match(new RegExp(`<form[^>]*action="${action}"[^>]*>.*?</form>`))?.[0] ?? "";
    const clear = formOf(`/api/floor/${r.tableId}/clear`);
    const force = formOf(`/api/floor/${r.tableId}/force-close`);
    expect(clear).toContain("Clear table");
    expect(clear).toContain(`name="session" value="${sessionId}"`);
    expect(force).toContain("Force-close");
    expect(force).toContain(`name="session" value="${sessionId}"`);
    expect(force).toMatch(/<textarea[^>]*name="reason"[^>]*maxLength="200"/i);
    expect(force).toContain("Void 1 and close");
    // The outstanding lines it lists, and no others, as the close's precondition (#95).
    expect([...force.matchAll(/name="item" value="([^"]*)"/g)].map((match) => match[1])).toEqual([lineId]);
  });

  describe("settling the bill (#102)", () => {
    const priced = [
      { name: "Stew", quantity: 2, unitPriceUsd: "8", unitPriceZig: "210", zigSource: "calculated" as const, status: "delivered" as const },
      { name: "Sadza", quantity: 1, unitPriceUsd: "1.5", unitPriceZig: "40", zigSource: "fixed" as const, status: "cooking" as const },
      { name: "Oops", quantity: 4, unitPriceUsd: "100", unitPriceZig: "2600", zigSource: "fixed" as const, status: "voided" as const },
    ];

    it("shows each line's frozen price and the total without the voided line, in both currencies", async () => {
      const r = await orderingRestaurant(owner.db);
      as(r);
      await openTable(r, priced.map((line) => ({ ...line, voidReason: line.status === "voided" ? "x" : null, voidedBy: line.status === "voided" ? r.staffId : null })));

      const html = renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId }));

      expect(html).toContain("$16.00 · ZiG 420");
      expect(html).toContain("$1.50 · ZiG 40");
      expect(html).toContain("$400.00 · ZiG 10,400"); // shown, struck through, not counted
      expect(html).toMatch(/Total.*\$17\.50 · ZiG 460</);
      expect(html).not.toContain("$417.50");
    });

    it("follows the restaurant's currency mode", async () => {
      const r = await orderingRestaurant(owner.db);
      as(r);
      await owner.db.update(restaurants).set({ currencyMode: "zig_only" }).where(eq(restaurants.id, r.restaurantId));
      await openTable(r, priced.slice(0, 2));

      const html = renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId }));

      expect(html).toMatch(/Total.*ZiG 460</);
      expect(html).not.toContain("$17.50");
    });

    it("says no price for a line that has none in any currency, rather than $0", async () => {
      const r = await orderingRestaurant(owner.db);
      as(r);
      await openTable(r, [{ unitPriceUsd: null, unitPriceZig: null, status: "cooking" }]);

      const html = renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId }));

      expect(html).toContain("No price");
      expect(html).not.toContain("$0.00");
    });

    it("shows the flag on a flagged table, and not on one that isn't", async () => {
      const r = await orderingRestaurant(owner.db);
      as(r);
      await openTable(r, [{ status: "cooking" }]);
      expect(renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId }))).not.toContain("Flagged.");

      await owner.db
        .update(tableSessions)
        .set({ lastActivityAt: new Date(Date.now() - 100 * 60_000) })
        .where(eq(tableSessions.tableId, r.tableId));
      expect(renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId }))).toContain("Flagged.");
    });
  });

  describe("the pinned action bar (#102)", () => {
    it("disables Clear table while an item is outstanding, and enables it once none is", async () => {
      const r = await orderingRestaurant(owner.db);
      as(r);
      await openTable(r, [{ status: "cooking" }, { status: "delivered" }]);
      const clearOf = (html: string) =>
        html.match(new RegExp(`<form[^>]*action="/api/floor/${r.tableId}/clear"[^>]*>.*?</form>`))?.[0] ?? "";

      expect(clearOf(renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId })))).toMatch(/<button[^>]*\sdisabled=""/);

      await owner.db.update(orderItems).set({ status: "delivered" }).where(eq(orderItems.restaurantId, r.restaurantId));
      expect(clearOf(renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId })))).not.toMatch(/<button[^>]*\sdisabled=""/);
    });

    it("words a force-close with nothing outstanding without claiming voided items", async () => {
      const r = await orderingRestaurant(owner.db);
      as(r);
      await openTable(r, [{ status: "delivered" }]);
      const html = renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId }));
      expect(html).toContain("Recorded with the close.");
      expect(html).not.toContain("Recorded on each voided item");
    });

    it("keeps the voided-items wording when something is outstanding", async () => {
      const r = await orderingRestaurant(owner.db);
      as(r);
      await openTable(r, [{ status: "cooking" }]);
      const html = renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId }));
      expect(html).toContain("Recorded on each voided item");
    });
  });

  it("says so for a free table, with nothing to clear or force-close", async () => {
    const r = await orderingRestaurant(owner.db);
    as(r);

    const html = renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId }));
    expect(html).toContain(">Free</span></p>");
    expect(html).not.toContain("/clear");
    expect(html).not.toContain("/force-close");
  });

  describe("a session closed within the last 15 minutes (#76)", () => {
    /** A session on the table closed by idle expiry `closed` minutes ago, on Postgres's clock. */
    async function closedAgo(r: Restaurant, closed: number) {
      const { rows } = await owner.db.execute<{ id: string; ms: number }>(sql`
        insert into table_sessions (restaurant_id, table_id, status, opened_at, closed_at, close_reason, closed_by)
        values (${r.restaurantId}, ${r.tableId}, 'closed', now() - interval '2 hours',
          now() - make_interval(mins => ${closed}), 'idle_expiry', null)
        returning id, extract(epoch from closed_at)::float8 * 1000 as ms`);
      return { id: rows[0].id, closedAt: new Date(Number(rows[0].ms)) };
    }

    it("is offered back on a free table, naming the session, with when it closed and until when, on the restaurant's clock", async () => {
      const r = await orderingRestaurant(owner.db);
      as(r);
      await owner.db.update(restaurants).set({ timezone: "Pacific/Auckland" }).where(eq(restaurants.id, r.restaurantId));
      const { id, closedAt } = await closedAgo(r, 5);
      const clock = (at: Date) => localTime(at, "Pacific/Auckland");

      const html = renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId }));

      const reopen = html.match(new RegExp(`<form[^>]*action="/api/floor/${r.tableId}/reopen"[^>]*>.*?</form>`))?.[0] ?? "";
      expect(reopen).toContain(`name="session" value="${id}"`);
      expect(reopen).toContain("Reopen");
      expect(html).toContain(">Free</span></p>");
      expect(html).toMatch(new RegExp(`Closed</dt><dd[^>]*>${clock(closedAt)}, closed as idle<`));
      expect(html).toMatch(new RegExp(`Reopen until</dt><dd[^>]*>${clock(new Date(closedAt.getTime() + 15 * 60_000))}<`));
    });

    it("isn't offered once the 15 minutes have passed", async () => {
      const r = await orderingRestaurant(owner.db);
      as(r);
      await closedAgo(r, 16);

      const html = renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId }));
      expect(html).toContain(">Free</span></p>");
      expect(html).not.toContain("/reopen");
    });

    it("isn't offered while a new party has the table", async () => {
      const r = await orderingRestaurant(owner.db);
      as(r);
      await closedAgo(r, 5);
      await openTable(r, [{ status: "placed" }]);

      const html = renderToStaticMarkup(await TableDetailScreen({ tableId: r.tableId }));
      expect(html).toContain("/clear");
      expect(html).not.toContain("/reopen");
    });
  });

  it("is a 404 for another restaurant's table", async () => {
    const mine = await orderingRestaurant(owner.db);
    const theirs = await orderingRestaurant(owner.db);
    as(mine);

    await expect(TableDetailScreen({ tableId: theirs.tableId })).rejects.toMatchObject({
      digest: expect.stringContaining("404"),
    });
  });
});
