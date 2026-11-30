import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as menuPage } from "@/app/m/[menuToken]/route";
import {
  auditLog,
  bookingSettings,
  categories,
  diningTables,
  exchangeRates,
  menuItems,
  restaurants,
  servicePeriods,
  specials,
  staff,
  tableSessions,
} from "@/db/schema";
import { BUILD_SAMPLE_TOKEN } from "@/lib/public-menu";
import { mintQrToken } from "@/lib/qr-token";
import {
  openOwnerDatabase,
  testDatabaseSettings,
} from "../../../../test/integration/database";
import { GET, generateStaticParams } from "./route";

vi.mock("next/cache", () => ({
  cacheTag: vi.fn(),
  cacheLife: vi.fn(),
  revalidateTag: vi.fn(),
}));

// Photo addresses come from the storage interface; nothing here reaches R2.
vi.mock("@/lib/storage", () => ({
  getUrl: (key: string) => `https://cdn.example.test/${key}`,
}));

/**
 * A table's QR code, against a real Postgres as app_tenant. It shows the same
 * menu as the generic code (spec 03), plus what ordering adds (spec 06): an Add
 * button on each item that can be ordered, the order form, and the one script
 * that drives them. `use cache` is inert here: test/production/public-pages.test.ts
 * runs the real cache.
 */
const owner = openOwnerDatabase();
const created: string[] = [];

async function newRestaurant(name: string, dish: string) {
  const id = crypto.randomUUID();
  await owner.db.insert(restaurants).values({
    id,
    name,
    slug: `table-qr-${id}`,
    menuToken: `menu-${id}`,
    currencyMode: "usd_only",
    wifiPassword: "kept-off-the-page",
  });
  created.push(id);
  const [{ id: categoryId }] = await owner.db
    .insert(categories)
    .values({ restaurantId: id, name: "Mains" })
    .returning({ id: categories.id });
  await owner.db
    .insert(menuItems)
    .values({ restaurantId: id, categoryId, name: dish, priceUsd: "8" });
  const qrToken = mintQrToken();
  await owner.db
    .insert(diningTables)
    .values({ restaurantId: id, label: "Table Seven", capacity: 4, qrToken });
  return { id, menuToken: `menu-${id}`, qrToken, categoryId };
}

/** Everything the gate asks for, and booking switched on, as the owner would. */
async function turnBookingOn(restaurantId: string) {
  await owner.db
    .update(restaurants)
    .set({ contactPhone: "+263771234567" })
    .where(eq(restaurants.id, restaurantId));
  await owner.db.insert(servicePeriods).values({
    restaurantId,
    name: "Lunch",
    weekday: 1,
    opensAt: "12:00",
    lastBookingAt: "14:00",
    closesAt: "15:00",
  });
  await owner.db
    .update(bookingSettings)
    .set({ enabled: true })
    .where(eq(bookingSettings.restaurantId, restaurantId));
}

/** The exact line the page shows for "Book again", with its newline. */
const bookAgainLine = (slug: string) =>
  `<p class="book-again"><a href="/r/${slug}/book">Book again</a></p>\n`;

const scan = (qrToken: string) =>
  GET(new Request(`http://localhost:3000/t/${qrToken}`), {
    params: Promise.resolve({ qrToken }),
  });

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", testDatabaseSettings().connectionString);
});

afterAll(async () => {
  await owner.db.delete(servicePeriods).where(inArray(servicePeriods.restaurantId, created));
  await owner.db.delete(specials).where(inArray(specials.restaurantId, created));
  await owner.db.delete(exchangeRates).where(inArray(exchangeRates.restaurantId, created));
  await owner.db.delete(staff).where(inArray(staff.restaurantId, created));
  await owner.db.delete(menuItems).where(inArray(menuItems.restaurantId, created));
  await owner.db.delete(categories).where(inArray(categories.restaurantId, created));
  await owner.db.delete(tableSessions).where(inArray(tableSessions.restaurantId, created));
  await owner.db.delete(diningTables).where(inArray(diningTables.restaurantId, created));
  await owner.db.delete(restaurants).where(inArray(restaurants.id, created));
  await owner.pool.end();
  vi.unstubAllEnvs();
});

/**
 * Each Add button, Call a waiter and the table's empty name (#99) in the header, the waiter's answer and the
 * tracker above the chips, and the order sheet, its styles and its script at the
 * end: all ordering adds.
 */
const plus = '<svg class="icon"><use href="#i-plus"/></svg>';
const addButton = /<button type="button" class="add" data-item="[^"]*" data-name="[^"]*" data-price="[^"]*"(?: data-seen="[^"]*")? hidden><svg class="icon"><use href="#i-plus"\/><\/svg>Add<span class="sr"> [^<]*<\/span><\/button>/g;
const waiterButton = /<button type="button" id="call-waiter"[^>]* hidden>[\s\S]*?<\/button>/;
const tableName = '<p id="table-name" class="table" hidden></p>';
const trackerBlock = /<p id="waiter-status"[^>]*><\/p>\n<section id="tracker"[^>]* hidden>[\s\S]*?<\/section>\n/;
const orderBlock = /\n<style>[^<]*<\/style>\n<svg hidden>[\s\S]*<\/script>\n/;
const withoutOrdering = (body: string) =>
  body.replace(addButton, "").replace(waiterButton, "").replace(tableName, "").replace(trackerBlock, "").replace(orderBlock, "");

const genericPage = (menuToken: string) =>
  menuPage(new Request(`http://localhost:3000/m/${menuToken}`), {
    params: Promise.resolve({ menuToken }),
  });

describe("/t/{qr_token}", () => {
  it("renders the same menu as the restaurant's /m/{menu_token}, plus ordering, with booking off", async () => {
    const { menuToken, qrToken } = await newRestaurant("Mama's Kitchen", "Beef stew");

    const table = await scan(qrToken);
    const generic = await genericPage(menuToken);

    expect(table.status).toBe(200);
    expect(table.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const body = await table.text();
    expect(body).toContain("Mama&#39;s Kitchen");
    expect(body).toContain("Beef stew");
    expect(body).not.toContain("Book again");
    expect(body).not.toBe(await generic.clone().text());
    expect(withoutOrdering(body)).toBe(await generic.text());
  });

  it("offers Add on each item that can be ordered, hidden until the script has joined the session", async () => {
    const { id, qrToken, categoryId } = await newRestaurant("Ordering", "Beef stew");
    const [stew] = await owner.db.select().from(menuItems).where(eq(menuItems.categoryId, categoryId));
    const [soldOut] = await owner.db
      .insert(menuItems)
      .values({ restaurantId: id, categoryId, name: "Oxtail", priceUsd: "14", available: false })
      .returning({ id: menuItems.id });

    const body = await (await scan(qrToken)).text();

    expect(body).toContain(
      `<button type="button" class="add" data-item="${stew.id}" data-name="Beef stew" data-price="$8.00" hidden>${plus}Add<span class="sr"> Beef stew</span></button>`,
    );
    expect(body).not.toContain(soldOut.id);
    expect(body.match(addButton)).toHaveLength(1);
  });

  it("carries every price the menu shows for a dish, where the cart's own price is only the first (#96)", async () => {
    const { id, qrToken, categoryId } = await newRestaurant("Ordering", "Beef stew");
    const [stew] = await owner.db.select().from(menuItems).where(eq(menuItems.categoryId, categoryId));
    await owner.db.update(restaurants).set({ currencyMode: "zig_primary" }).where(eq(restaurants.id, id));
    const [{ id: setBy }] = await owner.db
      .insert(staff)
      .values({ restaurantId: id, email: `${id}@example.test`, displayName: "Rate setter" })
      .returning({ id: staff.id });
    await owner.db.insert(exchangeRates).values({ restaurantId: id, setBy, usdToZig: "26.2" });
    await owner.db.insert(specials).values({ restaurantId: id, menuItemId: stew.id, title: "Stew day", specialPriceUsd: "6" });

    const body = await (await scan(qrToken)).text();

    // The price now, special included, dollars first whatever the layout: what the order is compared with.
    expect(body).toContain(`data-item="${stew.id}" data-name="Beef stew" data-price="ZiG 160" data-seen="$6.00 · ZiG 160" hidden>`);
    // Under one line of prices the two are the same, and the page carries it once.
    await owner.db.update(restaurants).set({ currencyMode: "both" }).where(eq(restaurants.id, id));
    expect(await (await scan(qrToken)).text()).toContain('data-price="$6.00 · ZiG 160" hidden>');
  });

  it("has a cart, a name and a tracker, which work only with its script", async () => {
    const { qrToken } = await newRestaurant("Ordering", "Beef stew");

    const body = await (await scan(qrToken)).text();

    expect(body).toMatch(/<form id="order"[^>]* hidden>/);
    expect(body).toContain('id="cart"');
    expect(body).toContain('id="tracker"');
    // The table's orders sit above the category chips, where a guest finds them.
    expect(body.indexOf('id="tracker"')).toBeLessThan(body.indexOf("<nav"));
    expect(body).toContain('maxLength = 200');
    expect(body).toContain("Pay at the table with your waiter as usual.");
    expect(body).toContain('name="name" maxlength="100" required');
    expect(body).toContain("Place order");
    // One script, and it talks only to the ordering endpoints, never to the page.
    expect(body.match(/<script/g)).toHaveLength(1);
    expect(body).toContain('"/api/t/"');
  });

  it("keeps the waiter status in the accessibility tree while it is empty (#142)", async () => {
    const { qrToken } = await newRestaurant("Ordering", "Beef stew");

    const body = await (await scan(qrToken)).text();

    // Present before it is filled, so a screen reader that watches it announces the first message.
    expect(body).toMatch(/<p id="waiter-status" class="said" role="status"><\/p>/);
    // display:none would take it out of that tree; the empty one collapses instead.
    expect(body).not.toMatch(/\.said:empty[^{}]*[,{][^}]*display:none/);
    expect(body).toMatch(/\.said:empty\{[^}]*height:0/);
  });

  it("hides the cart bar while the cart is open, so it can't cover Keep browsing or Place order", async () => {
    const { qrToken } = await newRestaurant("Ordering", "Beef stew");

    const body = await (await scan(qrToken)).text();

    // Both sit fixed at the bottom of the screen, and the bar's dock draws on top.
    // The rule relies on the form coming before the dock, as siblings.
    expect(body).toContain(".order:not([hidden])~.dock{display:none}");
    expect(body).toMatch(
      /<form id="order"[^]*?<\/form>\n<div id="order-scrim" class="scrim"><\/div>\n<div class="dock"><button type="button" id="cart-open" class="bar"/,
    );
    // Keep browsing and Place order sit in the sheet's own footer, outside what scrolls.
    expect(body).toMatch(
      /<div class="sheet-foot">[^]*?id="order-cancel"[^]*?Keep browsing[^]*?name="place"[^]*?Place order<\/button><\/div><\/div>\n<\/form>/,
    );
  });

  it("makes the sheet something focus can start on, with no ring drawn round the whole sheet (#119)", async () => {
    const { qrToken } = await newRestaurant("Ordering", "Beef stew");

    const body = await (await scan(qrToken)).text();

    expect(body).toMatch(/<form id="order"[^>]* role="dialog" aria-modal="true"[^>]* tabindex="-1" hidden>/);
    expect(body).toContain(".order:focus{outline:none}");
  });

  it("has a Call a waiter button, hidden until the script has joined the session", async () => {
    const { qrToken } = await newRestaurant("Ordering", "Beef stew");

    const body = await (await scan(qrToken)).text();

    expect(body).toMatch(/<button type="button" id="call-waiter"[^>]* hidden>[^]*?Call a waiter[^]*?<\/button><\/div><\/header>/);
  });

  it("escapes an item's name in the Add button", async () => {
    const { qrToken } = await newRestaurant("Ordering", `Stew "<script>alert(1)</script>"`);

    const body = await (await scan(qrToken)).text();

    expect(body).toContain('data-name="Stew &quot;&lt;script&gt;alert(1)&lt;/script&gt;&quot;"');
    expect(body.match(/<script/g)).toHaveLength(1);
  });

  it("is the same page whoever scans it: nothing about a session is written into it", async () => {
    const { qrToken } = await newRestaurant("Cached", "Stew");
    const before = await (await scan(qrToken)).text();

    const { POST: joinSession } = await import("@/app/api/t/[qrToken]/session/route");
    await joinSession(new Request("http://localhost/x", { method: "POST" }), {
      params: Promise.resolve({ qrToken }),
    });

    expect(await (await scan(qrToken)).text()).toBe(before);
  });

  it("adds only a Book again link to the restaurant's booking page while online booking is on", async () => {
    const { id, menuToken, qrToken } = await newRestaurant("Mama's Kitchen", "Beef stew");
    await turnBookingOn(id);
    const slug = `table-qr-${id}`;

    const body = await (await scan(qrToken)).text();
    const generic = await (await genericPage(menuToken)).text();

    expect(body).toContain(bookAgainLine(slug));
    // The difference is that link and ordering, nothing else.
    expect(withoutOrdering(body.replace(bookAgainLine(slug), ""))).toBe(generic);
  });

  it("links Book again to its own restaurant's booking page, not another's", async () => {
    const [mine, theirs] = [
      await newRestaurant("Mine", "My stew"),
      await newRestaurant("Theirs", "Their stew"),
    ];
    await turnBookingOn(mine.id);
    await turnBookingOn(theirs.id);

    const body = await (await scan(mine.qrToken)).text();

    expect(body).toContain(`href="/r/table-qr-${mine.id}/book"`);
    expect(body).not.toContain(theirs.id);
  });

  it("shows no Book again while online booking is off, once it has been on", async () => {
    const { id, qrToken } = await newRestaurant("Mama's Kitchen", "Beef stew");
    await turnBookingOn(id);
    expect(await (await scan(qrToken)).text()).toContain("Book again");

    await owner.db
      .update(bookingSettings)
      .set({ enabled: false })
      .where(eq(bookingSettings.restaurantId, id));

    // The cache is inert under vitest, so this reads the database fresh; the
    // production suite checks the cached page is refreshed on a real build.
    expect(await (await scan(qrToken)).text()).not.toContain("Book again");
  });

  it("never shows Book again on the generic /m/ menu, even while booking is on", async () => {
    const { id, menuToken } = await newRestaurant("Mama's Kitchen", "Beef stew");
    await turnBookingOn(id);

    expect(await (await genericPage(menuToken)).text()).not.toContain("Book again");
  });

  it("renders everything the menu page does, byte for byte", async () => {
    const { id, menuToken, qrToken, categoryId } = await newRestaurant("Full menu", "Beef stew");
    await owner.db
      .update(restaurants)
      .set({ currencyMode: "usd_primary", wifiName: "Guest-Net" })
      .where(eq(restaurants.id, id));
    const [{ id: setBy }] = await owner.db
      .insert(staff)
      .values({ restaurantId: id, email: `${id}@example.test`, displayName: "Rate setter" })
      .returning({ id: staff.id });
    await owner.db.insert(exchangeRates).values({ restaurantId: id, setBy, usdToZig: "26.2" });
    const [promoted, bundle] = await owner.db
      .insert(menuItems)
      .values([
        { restaurantId: id, categoryId, name: "Grilled bream", priceUsd: "10", photoKey: `${id}/bream` },
        { restaurantId: id, categoryId, name: "Lunch combo", priceUsd: "12", visibility: "special_only" },
        { restaurantId: id, categoryId, name: "Oxtail", priceUsd: "14", available: false },
      ])
      .returning({ id: menuItems.id });
    await owner.db.insert(specials).values([
      { restaurantId: id, menuItemId: promoted.id, title: "Fish Friday", specialPriceUsd: "7" },
      { restaurantId: id, menuItemId: bundle.id, title: "Lunch deal" },
    ]);

    const body = await (await scan(qrToken)).text();
    const generic = await menuPage(new Request(`http://localhost:3000/m/${menuToken}`), {
      params: Promise.resolve({ menuToken }),
    });

    expect(withoutOrdering(body)).toBe(await generic.text());
    expect(body).toContain("Wi-Fi: Guest-Net");
    expect(body).not.toContain("kept-off-the-page");
    expect(body).toContain('<nav aria-label="Menu sections"><a href="#specials">Specials</a>');
    expect(body).toContain("Fish Friday");
    expect(body).toContain("Lunch combo");
    expect(body).toContain("<s>$10.00</s>");
    expect(body).toContain('class="sub"');
    expect(body).toContain("ZiG");
    expect(body).toContain(`https://cdn.example.test/${id}/bream`);
    expect(body).toContain("Sold out");

    // Book again is the one line a table's page adds to all of that.
    await turnBookingOn(id);
    const line = bookAgainLine(`table-qr-${id}`);
    const withLink = await (await scan(qrToken)).text();
    expect(withLink).toContain(line);
    expect(withLink.replace(line, "")).toBe(body);
    expect(await (await genericPage(menuToken)).text()).toBe(withoutOrdering(body));
  });

  it("shows its own restaurant's menu and nobody else's", async () => {
    const [mine, theirs] = [
      await newRestaurant("Mine", "My stew"),
      await newRestaurant("Theirs", "Their stew"),
    ];

    const body = await (await scan(mine.qrToken)).text();

    expect(body).toContain("My stew");
    expect(body).not.toContain("Their");
    expect(await (await scan(theirs.qrToken)).text()).toContain("Their stew");
  });

  it("puts no label, restaurant, category or table id, or Wi-Fi password on the page", async () => {
    const { id, categoryId, qrToken } = await newRestaurant("Private", "Stew");
    const [{ id: tableId }] = await owner.db
      .select({ id: diningTables.id })
      .from(diningTables)
      .where(eq(diningTables.qrToken, qrToken));

    const body = await (await scan(qrToken)).text();

    expect(body).not.toContain("Table Seven");
    expect(body).not.toContain(id);
    expect(body).not.toContain(categoryId);
    expect(body).not.toContain(tableId);
    expect(body).not.toContain("kept-off-the-page");
  });

  it("has no JavaScript but ordering's one script: no handlers in the markup, no javascript: links", async () => {
    const { qrToken } = await newRestaurant("No scripts", "Stew");
    const body = await (await scan(qrToken)).text();
    const markup = body.replace(/<script>[\s\S]*<\/script>/, "");
    expect(markup).not.toMatch(/<script|\son\w+=|javascript:/i);
  });

  it("says the code is out of date for a token that was never a table's, as a real 404", async () => {
    for (const token of ["no-such-token", mintQrToken(), "%", "' or 1=1 --"]) {
      const response = await scan(token);

      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
      const body = await response.text();
      expect(body).toContain("This code is out of date");
      expect(body).toContain("Ask a member of staff");
    }
  });

  it("answers a NUL in the token with the out-of-date page, not a 500", async () => {
    // /t/%00 decodes to a NUL, which Postgres can't store in text.
    const response = await scan("\0");

    expect(response.status).toBe(404);
    expect(await response.text()).toContain("This code is out of date");
  });

  it("doesn't take a restaurant's menu token for a table's", async () => {
    const { menuToken } = await newRestaurant("Menu token", "Stew");
    expect((await scan(menuToken)).status).toBe(404);
  });

  it("is out of date once the table is archived", async () => {
    const { id, qrToken } = await newRestaurant("Archived", "Stew");
    expect((await scan(qrToken)).status).toBe(200);

    await owner.db
      .update(diningTables)
      .set({ archivedAt: new Date() })
      .where(inArray(diningTables.restaurantId, [id]));

    expect((await scan(qrToken)).status).toBe(404);
  });

  it("logs nothing about the scan, and writes nothing", async () => {
    const { id, qrToken } = await newRestaurant("Unlogged", "Stew");
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );

    try {
      await scan(qrToken);
      await scan("no-such-token");
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(
      await owner.db.select().from(auditLog).where(inArray(auditLog.restaurantId, [id])),
    ).toEqual([]);
  });
});

describe("the build", () => {
  it("offers one sample token, because Cache Components won't take none", async () => {
    expect(await generateStaticParams()).toEqual([{ qrToken: BUILD_SAMPLE_TOKEN }]);
  });

  it("answers the sample without a restaurant: the build has no database", async () => {
    expect((await scan(BUILD_SAMPLE_TOKEN)).status).toBe(404);
  });
  it("serves a 200-character unbroken dish name whole, under rules that wrap it and the tracker's text column (#94)", async () => {
    const { qrToken } = await newRestaurant("Ordering", "W".repeat(200));
    const body = await (await scan(qrToken)).text();
    // The tracker's rows are drawn by the script: public-menu-script.test.ts puts such a name and note in .tw.
    expect(body).toMatch(/body\{[^}]*overflow-wrap:anywhere/);
    expect(body).toMatch(/\.tw\{[^}]*min-width:0;overflow-wrap:anywhere/);
    expect(body).toContain("W".repeat(200));
  });
});
