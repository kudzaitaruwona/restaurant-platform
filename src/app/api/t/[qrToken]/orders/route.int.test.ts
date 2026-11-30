import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  diningTables,
  exchangeRates,
  menuItems,
  orders,
  restaurants,
  specials,
  tableSessions,
} from "@/db/schema";
import { mintQrToken } from "@/lib/qr-token";
import {
  openOwnerDatabase,
  testDatabaseSettings,
} from "../../../../../../test/integration/database";
import {
  linesOf,
  orderingRestaurant,
  sessionsOf,
} from "../../../../../../test/integration/ordering";
import { POST as joinSession } from "../session/route";
import { POST } from "./route";

/**
 * Placing an order from a table's page (spec 06), as its script posts it: the
 * item, a quantity, a note and the customer's name, plus the session the page
 * joined, and the price the guest saw (#96), which is only compared, never
 * charged. Against a real Postgres as app_tenant.
 */
const owner = openOwnerDatabase();

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", testDatabaseSettings().connectionString);
});
afterAll(async () => {
  await owner.pool.end();
  vi.unstubAllEnvs();
});

const join = async (qrToken: string) =>
  (
    await (
      await joinSession(new Request("http://localhost/x", { method: "POST" }), {
        params: Promise.resolve({ qrToken }),
      })
    ).json()
  ).session as string;

const post = (qrToken: string, fields: Record<string, string>) =>
  POST(
    new Request(`http://localhost/api/t/${qrToken}/orders`, {
      method: "POST",
      body: new URLSearchParams(fields),
    }),
    { params: Promise.resolve({ qrToken }) },
  );

/** What the fixture's $8 stew shows at 26.2 under `both`: every price the guest saw. */
const STEW = "$8.00 · ZiG 210";

/** A restaurant with a joined session, and a way to order from it. */
async function seated(options?: Parameters<typeof orderingRestaurant>[1]) {
  const restaurant = await orderingRestaurant(owner.db, options);
  const session = await join(restaurant.qrToken);
  const order = (fields: Record<string, string> = {}) =>
    post(restaurant.qrToken, {
      item: restaurant.itemId,
      quantity: "2",
      seen: STEW,
      name: "Tariro",
      session,
      ...fields,
    });
  return { ...restaurant, session, order };
}

/** A submission's id, as the page makes one. */
const request = () => crypto.randomUUID();
const ordersOf = (restaurantId: string) =>
  owner.db.select().from(orders).where(eq(orders.restaurantId, restaurantId));
const close = (session: string) =>
  owner.db
    .update(tableSessions)
    .set({ status: "closed", closedAt: new Date(), closeReason: "staff_clear" })
    .where(eq(tableSessions.id, session));
/** Clears a table, its food delivered first. */
const deliverAndClose = async (session: string) => {
  await owner.db.execute(sql`
    update order_items set status = 'delivered'
    where order_id in (select id from orders where session_id = ${session})`);
  await close(session);
};
const PLACED = { placed: { lines: [{ name: "Beef stew", quantity: 2 }] } };

describe("a submission sent again (#84)", () => {
  it("answers a retry after a lost response with the order it placed, and places it once", async () => {
    const { order, restaurantId } = await seated();
    const id = request();
    await order({ request: id }); // committed; its answer never reached the phone

    const retry = await order({ request: id });

    expect(retry.status).toBe(201);
    expect(await retry.json()).toEqual(PLACED);
    expect(await ordersOf(restaurantId)).toMatchObject([{ requestId: id }]);
    expect(await linesOf(owner.db, restaurantId)).toHaveLength(1);
  });

  it("places one order when the same submission arrives several times at once", async () => {
    const { order, restaurantId } = await seated();
    const id = request();

    const answers = await Promise.all(Array.from({ length: 6 }, () => order({ request: id })));

    expect(answers.map((answer) => answer.status)).toEqual(Array(6).fill(201));
    for (const answer of answers) expect(await answer.json()).toEqual(PLACED);
    expect(await linesOf(owner.db, restaurantId)).toHaveLength(1);
  });

  it("takes the same order again as a submission of its own", async () => {
    const { order, restaurantId } = await seated();

    expect((await order({ request: request() })).status).toBe(201);
    expect((await order({ request: request() })).status).toBe(201);

    expect(await ordersOf(restaurantId)).toHaveLength(2);
  });

  it("still takes an order with no id, from a page loaded before there was one", async () => {
    const { order, restaurantId } = await seated();

    expect((await order()).status).toBe(201);
    expect((await order()).status).toBe(201);

    expect(await ordersOf(restaurantId)).toHaveLength(2);
  });

  it.each([
    ["sold out", { available: false }],
    ["archived", { archivedAt: new Date() }],
    ["renamed and repriced", { name: "Goat stew", priceUsd: "12" }],
  ])("returns the original when the item has been %s since", async (_what, change) => {
    const { order, restaurantId, itemId } = await seated();
    const id = request();
    await order({ request: id });
    await owner.db.update(menuItems).set(change).where(eq(menuItems.id, itemId));

    const retry = await order({ request: id });

    expect(retry.status).toBe(201);
    expect(await retry.json()).toEqual(PLACED);
    const lines = await linesOf(owner.db, restaurantId);
    expect(lines).toHaveLength(1);
    expect(lines[0].line.unitPriceUsd).toBe("8");
  });

  it("returns the original once its session has ended, leaving a new party's session alone", async () => {
    const { order, restaurantId, session, qrToken } = await seated();
    const id = request();
    await order({ request: id });
    await deliverAndClose(session);

    const ended = await order({ request: id });
    expect(ended.status).toBe(201);
    expect(await ended.json()).toEqual(PLACED);

    const fresh = await join(qrToken);
    await owner.db
      .update(tableSessions)
      .set({ lastActivityAt: sql`now() - interval '30 minutes'` })
      .where(eq(tableSessions.id, fresh));
    expect((await order({ request: id })).status).toBe(201);

    expect(await ordersOf(restaurantId)).toMatchObject([{ sessionId: session }]);
    const [current] = await owner.db.select().from(tableSessions).where(eq(tableSessions.id, fresh));
    expect(Date.now() - current.lastActivityAt.getTime()).toBeGreaterThan(60_000);
  });

  it("places nothing in an ended session when the first try never arrived", async () => {
    const { order, restaurantId, session } = await seated();
    await close(session);

    const response = await order({ request: request() });

    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("session_changed");
    expect(await ordersOf(restaurantId)).toEqual([]);
  });

  it("returns the original past the order rate limit", async () => {
    const { order, restaurantId } = await seated();
    const id = request();
    await order({ request: id });
    for (let n = 0; n < 9; n++) await order();
    expect((await order({ request: request() })).status).toBe(429);

    expect((await order({ request: id })).status).toBe(201);
    expect(await ordersOf(restaurantId)).toHaveLength(10);
  });

  it("can be placed after a refusal: a refusal uses nothing up", async () => {
    const { order, itemId, restaurantId } = await seated();
    const id = request();
    await owner.db.update(menuItems).set({ available: false }).where(eq(menuItems.id, itemId));
    expect((await order({ request: id })).status).toBe(409);
    await owner.db.update(menuItems).set({ available: true }).where(eq(menuItems.id, itemId));

    expect((await order({ request: id })).status).toBe(201);
    expect(await ordersOf(restaurantId)).toHaveLength(1);
  });

  it.each([
    ["quantity", { quantity: "3" }],
    ["note", { note: "no onions" }],
  ])("refuses the id with a different %s, naming the original, and writes nothing", async (_what, change) => {
    const { order, restaurantId } = await seated();
    const id = request();
    await order({ request: id });

    const response = await order({ request: id, ...change });

    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.code).toBe("already_placed");
    expect(body.error).toContain("2 × Beef stew");
    const lines = await linesOf(owner.db, restaurantId);
    expect(lines).toHaveLength(1);
    expect(lines[0].line).toMatchObject({ quantity: 2, note: null });
  });

  it("refuses the id with a line more, or fewer", async () => {
    const { qrToken, itemId, session, restaurantId } = await seated();
    const send = (id: string, lines: number) => {
      const body = new URLSearchParams([["name", "T"], ["session", session], ["request", id]]);
      for (let n = 0; n < lines; n++) {
        body.append("item", itemId);
        body.append("quantity", "1");
        body.append("seen", STEW);
      }
      return POST(new Request(`http://localhost/api/t/${qrToken}/orders`, { method: "POST", body }), {
        params: Promise.resolve({ qrToken }),
      });
    };
    const id = request();
    expect((await send(id, 2)).status).toBe(201);
    expect((await send(id, 2)).status).toBe(201);

    for (const lines of [1, 3]) {
      const response = await send(id, lines);
      expect((await response.json()).code).toBe("already_placed");
    }
    expect(await linesOf(owner.db, restaurantId)).toHaveLength(2);
  });

  it("takes a retry with the name changed as the same order, under its first name", async () => {
    const { order, restaurantId } = await seated();
    const id = request();
    await order({ request: id });

    expect((await order({ request: id, name: "Tari" })).status).toBe(201);
    expect(await ordersOf(restaurantId)).toMatchObject([{ customerName: "Tariro" }]);
  });

  it("never finds another table's or restaurant's order by its id and session", async () => {
    const mine = await seated();
    const id = request();
    await mine.order({ request: id });
    const theirs = await seated();
    const qrToken = mintQrToken();
    await owner.db
      .insert(diningTables)
      .values({ restaurantId: mine.restaurantId, label: "Table 8", capacity: 2, qrToken });
    await join(qrToken);

    for (const response of [
      await theirs.order({ request: id, session: mine.session }),
      await post(qrToken, { item: mine.itemId, quantity: "2", seen: STEW, name: "T", session: mine.session, request: id }),
    ]) {
      expect(response.status).toBe(409);
      expect((await response.json()).code).toBe("session_changed");
    }
    // The same id in a session of its own is its own order.
    expect((await theirs.order({ request: id })).status).toBe(201);
    expect(await ordersOf(theirs.restaurantId)).toHaveLength(1);
  });

  it("is a 400 for an id that isn't one", async () => {
    const { order, restaurantId } = await seated();
    expect((await order({ request: "again" })).status).toBe(400);
    expect(await ordersOf(restaurantId)).toEqual([]);
  });
});

describe("a price that changed since the guest saw it (#96)", () => {
  const changed = async (response: Response) => {
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.code).toBe("price_changed");
    return body;
  };
  const nothingWritten = async (restaurantId: string) => {
    expect(await ordersOf(restaurantId)).toEqual([]);
    expect(await linesOf(owner.db, restaurantId)).toEqual([]);
  };

  it("refuses the order, writing nothing, and says what the price is now", async () => {
    const { order, restaurantId, itemId } = await seated();
    await owner.db.update(menuItems).set({ priceUsd: "12" }).where(eq(menuItems.id, itemId));

    const body = await changed(await order());

    expect(body.lines).toEqual([{ item: itemId, price: "$12.00 · ZiG 320", seen: "$12.00 · ZiG 320" }]);
    expect(body.error).toBe(
      "The price of Beef stew has changed to $12.00 · ZiG 320. Check your order, then place it again.",
    );
    await nothingWritten(restaurantId);
  });

  it("places it, at that price, once the guest has been shown the price now", async () => {
    const { order, restaurantId, itemId } = await seated();
    await owner.db.update(menuItems).set({ priceUsd: "12" }).where(eq(menuItems.id, itemId));
    await order();

    expect((await order({ seen: "$12.00 · ZiG 320" })).status).toBe(201);
    expect((await linesOf(owner.db, restaurantId))[0].line).toMatchObject({
      unitPriceUsd: "12",
      unitPriceZig: "320",
    });
  });

  it.each([
    ["both", STEW, true],
    ["usd_primary", STEW, true],
    ["zig_primary", STEW, true],
    ["zig_only", "ZiG 210", true],
    ["usd_only", "$8.00", false],
  ] as const)(
    "under %s, counts a calculated price moved by a new rate only where the menu shows it",
    async (mode, seen, refused) => {
      const { order, restaurantId, staffId } = await seated();
      await owner.db.update(restaurants).set({ currencyMode: mode }).where(eq(restaurants.id, restaurantId));
      expect((await order({ seen, request: request() })).status).toBe(201);
      await owner.db.insert(exchangeRates).values({ restaurantId, setBy: staffId, usdToZig: "40" });

      const response = await order({ seen });

      if (refused) {
        await changed(response);
        expect(await linesOf(owner.db, restaurantId)).toHaveLength(1);
      } else {
        // The guest was shown dollars only, and pays what they saw; the ZiG is frozen at today's rate.
        expect(response.status).toBe(201);
        const lines = (await linesOf(owner.db, restaurantId)).map(({ line }) => line.unitPriceZig).sort();
        expect(lines).toEqual(["210", "320"]);
      }
    },
  );

  it("names the layout the guest saw, not the menu's, as the same price", async () => {
    const { order, restaurantId } = await seated();
    await owner.db.update(restaurants).set({ currencyMode: "zig_primary" }).where(eq(restaurants.id, restaurantId));

    // "ZiG 210" above "$8.00" is the same two prices: dollars first in what the page sends.
    expect((await order({ seen: STEW })).status).toBe(201);
  });

  it("refuses an order once the currencies shown have changed", async () => {
    const { order, restaurantId } = await seated();
    await owner.db.update(restaurants).set({ currencyMode: "usd_only" }).where(eq(restaurants.id, restaurantId));
    expect((await changed(await order())).lines[0].seen).toBe("$8.00");

    await owner.db.update(restaurants).set({ currencyMode: "both" }).where(eq(restaurants.id, restaurantId));
    expect((await changed(await order({ seen: "$8.00" }))).lines[0].seen).toBe(STEW);
    await nothingWritten(restaurantId);
  });

  it("refuses an order when a special has started, or ended, since", async () => {
    const { order, restaurantId, itemId } = await seated();
    const [{ id: specialId }] = await owner.db
      .insert(specials)
      .values({ restaurantId, menuItemId: itemId, title: "Stew day", specialPriceUsd: "6" })
      .returning({ id: specials.id });
    expect((await changed(await order())).lines[0]).toMatchObject({ seen: "$6.00 · ZiG 160" });

    expect((await order({ seen: "$6.00 · ZiG 160" })).status).toBe(201);
    await owner.db.update(specials).set({ active: false }).where(eq(specials.id, specialId));
    expect((await changed(await order({ seen: "$6.00 · ZiG 160" }))).lines[0]).toMatchObject({ seen: STEW });
    expect(await linesOf(owner.db, restaurantId)).toHaveLength(1);
  });

  it("shows the cart's own price in `price`: the menu's first line, under a primary mode", async () => {
    const { order, restaurantId, itemId } = await seated();
    await owner.db.update(restaurants).set({ currencyMode: "usd_primary" }).where(eq(restaurants.id, restaurantId));
    await owner.db.update(menuItems).set({ priceUsd: "12" }).where(eq(menuItems.id, itemId));

    expect((await changed(await order())).lines).toEqual([
      { item: itemId, price: "$12.00", seen: "$12.00 · ZiG 320" },
    ]);
  });

  it("refuses the whole order, naming every changed dish and only those", async () => {
    const { restaurantId, itemId, categoryId, qrToken, session } = await seated();
    const [{ id: rice }, { id: soup }] = await owner.db
      .insert(menuItems)
      .values([
        { restaurantId, categoryId, name: "Rice", priceUsd: "3" },
        { restaurantId, categoryId, name: "Soup", priceUsd: "4" },
      ])
      .returning({ id: menuItems.id });
    await owner.db.update(menuItems).set({ priceUsd: "12" }).where(eq(menuItems.id, itemId));
    await owner.db.update(menuItems).set({ priceUsd: "5" }).where(eq(menuItems.id, soup));
    const body = new URLSearchParams();
    for (const [item, seen] of [
      [itemId, STEW],
      [rice, "$3.00 · ZiG 80"],
      [soup, "$4.00 · ZiG 110"],
    ]) {
      body.append("item", item);
      body.append("quantity", "1");
      body.append("seen", seen);
    }
    body.set("name", "Tariro");
    body.set("session", session);

    const answer = await changed(
      await POST(new Request(`http://localhost/api/t/${qrToken}/orders`, { method: "POST", body }), {
        params: Promise.resolve({ qrToken }),
      }),
    );

    expect(answer.lines).toEqual([
      { item: itemId, price: "$12.00 · ZiG 320", seen: "$12.00 · ZiG 320" },
      { item: soup, price: "$5.00 · ZiG 140", seen: "$5.00 · ZiG 140" },
    ]);
    expect(answer.error).toBe(
      "Prices have changed: Beef stew is now $12.00 · ZiG 320, Soup is now $5.00 · ZiG 140. Check your order, then place it again.",
    );
    await nothingWritten(restaurantId);
  });

  it("refuses a new submission's id like any order: only a placed one is answered whatever the price", async () => {
    const { order, restaurantId, itemId } = await seated();
    const placed = request();
    await order({ request: placed });
    await owner.db.update(menuItems).set({ priceUsd: "12" }).where(eq(menuItems.id, itemId));

    expect((await order({ request: placed })).status).toBe(201);
    await changed(await order({ request: request() }));
    expect(await linesOf(owner.db, restaurantId)).toHaveLength(1);
  });

  it.each([
    ["no price seen", { seen: "" }],
    ["a price seen of 101 characters", { seen: "$".repeat(101) }],
  ])("is a 400 for %s, and writes nothing", async (_what, fields) => {
    const { order, restaurantId } = await seated();

    const response = await order(fields);

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("Reload the page, then place your order.");
    await nothingWritten(restaurantId);
  });

  it("is a 400 for a page that sends no prices: one opened before they were sent", async () => {
    const { qrToken, itemId, session, restaurantId } = await seated();
    const response = await post(qrToken, { item: itemId, quantity: "1", name: "T", session });

    expect(response.status).toBe(400);
    await nothingWritten(restaurantId);
  });

  describe("compares with the very prices it freezes", () => {
    it("refuses an order that waited behind a price change on the session", async () => {
      const { order, restaurantId, itemId, session } = await seated();

      let answer: Promise<Response> | undefined;
      await owner.db.transaction(async (tx) => {
        await tx.execute(sql`select 1 from table_sessions where id = ${session} for update`);
        const [{ pid }] = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows;
        answer = order();
        await vi.waitFor(
          async () => {
            const { rows } = await owner.db.execute(sql`
              select 1 from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`);
            expect(rows).toHaveLength(1);
          },
          { timeout: 5_000, interval: 20 },
        );
        await tx.update(menuItems).set({ priceUsd: "12" }).where(eq(menuItems.id, itemId));
      });

      await changed(await answer!);
      await nothingWritten(restaurantId);
    });

    it("freezes the price the guest saw while a change is still uncommitted, and keeps it after", async () => {
      const { order, restaurantId, itemId } = await seated();

      await owner.db.transaction(async (tx) => {
        await tx.update(menuItems).set({ priceUsd: "12" }).where(eq(menuItems.id, itemId));
        expect((await order()).status).toBe(201);
      });

      expect((await linesOf(owner.db, restaurantId))[0].line.unitPriceUsd).toBe("8");
    });

    it("never freezes a price other than the one sent, with the price moving under the orders", async () => {
      const { order, restaurantId, itemId } = await seated();
      const flips = (async () => {
        for (let n = 0; n < 8; n++) {
          await owner.db
            .update(menuItems)
            .set({ priceUsd: n % 2 === 0 ? "12" : "8" })
            .where(eq(menuItems.id, itemId));
        }
      })();

      const answers = await Promise.all(Array.from({ length: 8 }, () => order()));
      await flips;

      for (const answer of answers) expect([201, 409]).toContain(answer.status);
      for (const { line } of await linesOf(owner.db, restaurantId)) {
        expect(line).toMatchObject({ unitPriceUsd: "8", unitPriceZig: "210" });
      }
    });
  });
});

describe("POST /api/t/[qrToken]/orders", () => {
  it("places one item into the table's session, with its prices worked out on the server", async () => {
    const { order, restaurantId, itemId, session } = await seated();

    const response = await order({ note: "  no onions  ", name: "  Tariro  " });

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ placed: { lines: [{ name: "Beef stew", quantity: 2 }] } });
    const [{ line, order: placed }] = await linesOf(owner.db, restaurantId);
    expect(placed).toMatchObject({ sessionId: session, customerName: "Tariro", rateUsed: "26.2" });
    expect(line).toMatchObject({
      menuItemId: itemId,
      specialId: null,
      nameSnapshot: "Beef stew",
      quantity: 2,
      unitPriceUsd: "8",
      unitPriceZig: "210",
      zigSource: "calculated",
      note: "no onions",
      status: "placed",
    });
  });

  it("places several items as one order, each line with its own quantity, note and frozen price", async () => {
    const { restaurantId, itemId, categoryId, qrToken, session } = await seated();
    const [{ id: rice }] = await owner.db
      .insert(menuItems)
      .values({ restaurantId, categoryId, name: "Rice", priceUsd: "3" })
      .returning({ id: menuItems.id });

    const body = new URLSearchParams();
    for (const [item, quantity, note, seen] of [
      [itemId, "2", "no onions", STEW],
      [rice, "1", "", "$3.00 · ZiG 80"],
      [itemId, "1", "extra gravy", STEW],
    ]) {
      body.append("item", item);
      body.append("quantity", quantity);
      body.append("note", note);
      body.append("seen", seen);
    }
    body.set("name", "Tariro");
    body.set("session", session);
    const response = await POST(
      new Request(`http://localhost/api/t/${qrToken}/orders`, { method: "POST", body }),
      { params: Promise.resolve({ qrToken }) },
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      placed: {
        lines: [
          { name: "Beef stew", quantity: 2 },
          { name: "Rice", quantity: 1 },
          { name: "Beef stew", quantity: 1 },
        ],
      },
    });
    const lines = await linesOf(owner.db, restaurantId);
    expect(new Set(lines.map(({ order }) => order.id)).size).toBe(1);
    expect(lines[0].order).toMatchObject({ sessionId: session, customerName: "Tariro", rateUsed: "26.2" });
    expect(
      lines
        .map(({ line }) => [line.nameSnapshot, line.quantity, line.note, line.unitPriceUsd, line.unitPriceZig])
        .sort(),
    ).toEqual(
      [
        ["Beef stew", 2, "no onions", "8", "210"],
        ["Rice", 1, null, "3", "80"],
        ["Beef stew", 1, "extra gravy", "8", "210"],
      ].sort(),
    );
  });

  it("refuses the whole order, writing nothing, when one line can't be ordered", async () => {
    const { restaurantId, itemId, categoryId, qrToken, session } = await seated();
    const [{ id: gone }] = await owner.db
      .insert(menuItems)
      .values({ restaurantId, categoryId, name: "Gone", priceUsd: "3", available: false })
      .returning({ id: menuItems.id });
    const body = new URLSearchParams([
      ["item", itemId],
      ["quantity", "1"],
      ["seen", STEW],
      ["item", gone],
      ["quantity", "1"],
      ["seen", "$3.00 · ZiG 80"],
      ["name", "Tariro"],
      ["session", session],
    ]);

    const response = await POST(
      new Request(`http://localhost/api/t/${qrToken}/orders`, { method: "POST", body }),
      { params: Promise.resolve({ qrToken }) },
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "unavailable", item: gone });
    expect(await linesOf(owner.db, restaurantId)).toEqual([]);
    expect(await owner.db.select().from(orders).where(eq(orders.restaurantId, restaurantId))).toEqual([]);
  });

  it.each([
    ["no lines", 0, 0],
    ["21 lines", 21, 21],
    ["a quantity missing for a line", 1, 0],
  ])("is a 400 for %s", async (_what, items, quantities) => {
    const { restaurantId, itemId, qrToken, session } = await seated();
    const body = new URLSearchParams([["name", "Tariro"], ["session", session]]);
    for (let n = 0; n < items; n++) body.append("item", itemId);
    for (let n = 0; n < quantities; n++) body.append("quantity", "1");

    const response = await POST(
      new Request(`http://localhost/api/t/${qrToken}/orders`, { method: "POST", body }),
      { params: Promise.resolve({ qrToken }) },
    );

    expect(response.status).toBe(400);
    expect(await linesOf(owner.db, restaurantId)).toEqual([]);
  });

  it("takes an order of 20 lines with long notes: the body limit allows it", async () => {
    const { restaurantId, itemId, qrToken, session } = await seated();
    const body = new URLSearchParams([["name", "Tariro"], ["session", session]]);
    for (let n = 0; n < 20; n++) {
      body.append("item", itemId);
      body.append("quantity", "1");
      body.append("note", "é".repeat(200));
      body.append("seen", STEW);
    }

    const response = await POST(
      new Request(`http://localhost/api/t/${qrToken}/orders`, { method: "POST", body }),
      { params: Promise.resolve({ qrToken }) },
    );

    expect(response.status).toBe(201);
    expect(await linesOf(owner.db, restaurantId)).toHaveLength(20);
  });

  it("bumps the session's last activity", async () => {
    const { order, session, tableId } = await seated();
    await owner.db
      .update(tableSessions)
      .set({ lastActivityAt: sql`now() - interval '30 minutes'` })
      .where(eq(tableSessions.id, session));

    expect((await order()).status).toBe(201);

    const [current] = await sessionsOf(owner.db, tableId);
    expect(Date.now() - current.lastActivityAt.getTime()).toBeLessThan(60_000);
  });

  it("stores no note for a blank one", async () => {
    const { order, restaurantId } = await seated();

    expect((await order({ note: "   " })).status).toBe(201);

    expect((await linesOf(owner.db, restaurantId))[0].line.note).toBeNull();
  });

  it("freezes the item's own fixed ZiG price as fixed", async () => {
    const { order, restaurantId, itemId } = await seated();
    await owner.db.update(menuItems).set({ priceZig: "199" }).where(eq(menuItems.id, itemId));

    await order({ seen: "$8.00 · ZiG 199" });

    expect((await linesOf(owner.db, restaurantId))[0].line).toMatchObject({
      unitPriceUsd: "8",
      unitPriceZig: "199",
      zigSource: "fixed",
    });
  });

  it("freezes a live special's price, and records the special", async () => {
    const { order, restaurantId, itemId } = await seated();
    const [{ id: specialId }] = await owner.db
      .insert(specials)
      .values({ restaurantId, menuItemId: itemId, title: "Stew day", specialPriceUsd: "6" })
      .returning({ id: specials.id });

    await order({ seen: "$6.00 · ZiG 160" });

    expect((await linesOf(owner.db, restaurantId))[0].line).toMatchObject({
      specialId,
      unitPriceUsd: "6",
      unitPriceZig: "160",
      zigSource: "calculated",
    });
  });

  it("ignores a special that is off, or outside its window", async () => {
    const { order, restaurantId, itemId } = await seated();
    await owner.db.insert(specials).values([
      { restaurantId, menuItemId: itemId, title: "Off", specialPriceUsd: "1", active: false },
      {
        restaurantId,
        menuItemId: itemId,
        title: "Over",
        specialPriceUsd: "2",
        startsAt: new Date("2020-01-01T00:00:00Z"),
        endsAt: new Date("2020-01-02T00:00:00Z"),
      },
    ]);

    await order();

    expect((await linesOf(owner.db, restaurantId))[0].line).toMatchObject({
      specialId: null,
      unitPriceUsd: "8",
    });
  });

  it("stores a currency it can't work out yet as null, as the menu shows it", async () => {
    const { order, restaurantId } = await seated({ rate: null });

    expect((await order({ seen: "$8.00" })).status).toBe(201);

    const [{ line, order: placed }] = await linesOf(owner.db, restaurantId);
    expect(placed.rateUsed).toBeNull();
    expect(line).toMatchObject({ unitPriceUsd: "8", unitPriceZig: null, zigSource: null });
  });

  it("keeps the order's lines as they were when the price, the rate or the special changes", async () => {
    const { order, restaurantId, itemId, staffId } = await seated();
    const [{ id: specialId }] = await owner.db
      .insert(specials)
      .values({ restaurantId, menuItemId: itemId, title: "Stew day", specialPriceUsd: "6" })
      .returning({ id: specials.id });
    await order({ seen: "$6.00 · ZiG 160" });
    const [before] = await linesOf(owner.db, restaurantId);

    await owner.db.update(menuItems).set({ priceUsd: "12" }).where(eq(menuItems.id, itemId));
    await owner.db.insert(exchangeRates).values({ restaurantId, setBy: staffId, usdToZig: "40" });
    await owner.db.update(specials).set({ active: false }).where(eq(specials.id, specialId));

    expect(await linesOf(owner.db, restaurantId)).toEqual([before]);
  });

  it("takes no price, rate, restaurant, table or session to write to from the request", async () => {
    const mine = await seated();
    const theirs = await seated();

    const response = await mine.order({
      price: "0",
      priceUsd: "0",
      unitPriceUsd: "0",
      unit_price_usd: "0",
      rate: "1",
      rateUsed: "1",
      restaurantId: theirs.restaurantId,
      restaurant_id: theirs.restaurantId,
      tableId: theirs.tableId,
      table_id: theirs.tableId,
      sessionId: theirs.session,
    });

    expect(response.status).toBe(201);
    const [{ line, order }] = await linesOf(owner.db, mine.restaurantId);
    expect(order).toMatchObject({ sessionId: mine.session, rateUsed: "26.2" });
    expect(line.unitPriceUsd).toBe("8");
    expect(await linesOf(owner.db, theirs.restaurantId)).toEqual([]);
  });

  it.each([
    ["archived", { archivedAt: new Date() }],
    ["sold out", { available: false }],
  ])("refuses an item that is %s with a 409, and writes nothing", async (_what, change) => {
    const { order, restaurantId, itemId } = await seated();
    await owner.db.update(menuItems).set(change).where(eq(menuItems.id, itemId));

    const response = await order();

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/isn't available/);
    expect(await linesOf(owner.db, restaurantId)).toEqual([]);
    expect(await owner.db.select().from(orders).where(eq(orders.restaurantId, restaurantId))).toEqual([]);
  });

  it("refuses a bundle outside its special's window, and takes it inside one", async () => {
    const { order, restaurantId, categoryId } = await seated();
    const [{ id: bundle }] = await owner.db
      .insert(menuItems)
      .values({ restaurantId, categoryId, name: "Lunch combo", priceUsd: "12", visibility: "special_only" })
      .returning({ id: menuItems.id });
    const [{ id: specialId }] = await owner.db
      .insert(specials)
      .values({
        restaurantId,
        menuItemId: bundle,
        title: "Lunch deal",
        startsAt: new Date(Date.now() + 3_600_000),
      })
      .returning({ id: specials.id });

    expect((await order({ item: bundle })).status).toBe(409);
    expect(await linesOf(owner.db, restaurantId)).toEqual([]);

    await owner.db.update(specials).set({ startsAt: null }).where(eq(specials.id, specialId));
    expect((await order({ item: bundle, seen: "$12.00 · ZiG 320" })).status).toBe(201);
    expect((await linesOf(owner.db, restaurantId))[0].line).toMatchObject({
      specialId,
      unitPriceUsd: "12",
    });
  });

  it("refuses another restaurant's item as unavailable: nothing crosses", async () => {
    const mine = await seated();
    const theirs = await orderingRestaurant(owner.db);

    expect((await mine.order({ item: theirs.itemId })).status).toBe(409);
    expect(await linesOf(owner.db, mine.restaurantId)).toEqual([]);
    expect(await linesOf(owner.db, theirs.restaurantId)).toEqual([]);
  });

  it.each([
    ["a blank name", { name: "   " }],
    ["a name of 101 characters", { name: "x".repeat(101) }],
    ["no name", { name: "" }],
    ["a quantity of 0", { quantity: "0" }],
    ["a quantity of 21", { quantity: "21" }],
    ["a quantity that isn't a whole number", { quantity: "1.5" }],
    ["a note of 201 characters", { note: "x".repeat(201) }],
    ["an item that isn't an id", { item: "not-a-uuid" }],
    ["a session that isn't an id", { session: "nope" }],
  ])("is a 400 for %s, and writes nothing", async (_what, fields) => {
    const { order, restaurantId } = await seated();

    const response = await order(fields);

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBeTypeOf("string");
    expect(await linesOf(owner.db, restaurantId)).toEqual([]);
  });

  it("refuses a stale tab with a 409 once its session is no longer the table's open one", async () => {
    const { order, restaurantId, session, qrToken } = await seated();
    await owner.db
      .update(tableSessions)
      .set({ status: "closed", closedAt: new Date(), closeReason: "staff_clear" })
      .where(eq(tableSessions.id, session));

    // No session open at all.
    const closed = await order();
    expect(closed.status).toBe(409);
    expect((await closed.json()).code).toBe("session_changed");

    // A new party has opened the table since.
    const fresh = await join(qrToken);
    const stale = await order();
    expect(stale.status).toBe(409);
    expect((await stale.json()).code).toBe("session_changed");
    expect(await linesOf(owner.db, restaurantId)).toEqual([]);

    // The page rejoins, and its order then goes into the new party's session.
    expect((await order({ session: fresh })).status).toBe(201);
    expect((await linesOf(owner.db, restaurantId))[0].order.sessionId).toBe(fresh);
  });

  it("can't order into another table's session by naming it", async () => {
    const mine = await seated();
    const theirs = await seated();

    const response = await mine.order({ session: theirs.session });

    expect(response.status).toBe(409);
    expect(await linesOf(owner.db, theirs.restaurantId)).toEqual([]);
    expect(await linesOf(owner.db, mine.restaurantId)).toEqual([]);
  });

  it("is a 404 for an unknown token, and writes nothing", async () => {
    const { restaurantId, session, itemId } = await seated();
    for (const token of ["no-such-token", mintQrToken(), "\0"]) {
      const response = await post(token, { item: itemId, quantity: "1", seen: STEW, name: "T", session });
      expect(response.status).toBe(404);
    }
    expect(await linesOf(owner.db, restaurantId)).toEqual([]);
  });

  it.each([
    ["regenerated", () => ({ qrToken: mintQrToken() })],
    ["archived", () => ({ archivedAt: new Date() })],
  ])(
    "a tab that joined before its table's token was %s can't order into that session any more",
    async (_what, change) => {
      const { order, restaurantId, tableId } = await seated();
      await owner.db.update(diningTables).set(change()).where(eq(diningTables.id, tableId));

      const response = await order();

      expect(response.status).toBe(404);
      expect(await linesOf(owner.db, restaurantId)).toEqual([]);
    },
  );

  it("takes 10 orders from a session in 5 minutes, then answers 429 and writes nothing", async () => {
    const { order, restaurantId } = await seated();
    for (let n = 0; n < 10; n++) expect((await order()).status).toBe(201);

    const refused = await order();

    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(Number(refused.headers.get("retry-after"))).toBeLessThanOrEqual(300);
    expect(await linesOf(owner.db, restaurantId)).toHaveLength(10);
  });

  it("counts only the last 5 minutes towards the limit", async () => {
    const { order, restaurantId, session } = await seated();
    for (let n = 0; n < 10; n++) await order();
    await owner.db.execute(
      sql`update orders set placed_at = now() - interval '6 minutes' where session_id = ${session}`,
    );

    expect((await order()).status).toBe(201);
    expect(await linesOf(owner.db, restaurantId)).toHaveLength(11);
  });

  it("holds the limit when the orders arrive at once", async () => {
    const { order, restaurantId } = await seated();

    const statuses = await Promise.all(Array.from({ length: 14 }, () => order().then((r) => r.status)));

    expect(statuses.filter((status) => status === 201)).toHaveLength(10);
    expect(statuses.filter((status) => status === 429)).toHaveLength(4);
    expect(await linesOf(owner.db, restaurantId)).toHaveLength(10);
  });

  it("refuses a body over the size limit with a 413", async () => {
    const { order, restaurantId } = await seated();

    expect((await order({ note: "x".repeat(100_000) })).status).toBe(413);
    expect(await linesOf(owner.db, restaurantId)).toEqual([]);
  });

  it("is never stored by a cache", async () => {
    const { order } = await seated();
    expect((await order()).headers.get("cache-control")).toBe("no-store");
  });
});
