import { and, eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as menuPage } from "@/app/m/[menuToken]/route";
import {
  adminAuthEntry,
  auditLog,
  bookings,
  bookingSettings,
  categories,
  diningTables,
  exchangeRates,
  menuItems,
  notifications,
  restaurants,
  servicePeriods,
} from "@/db/schema";
import { addDays, localToday } from "@/lib/booking-engine";
import { mintQrToken } from "@/lib/qr-token";
import { devIdentities, devPlatformAdmin } from "@/lib/tenant/dev-identities";
import { openOwnerDatabase, testDatabaseSettings } from "../../../../test/integration/database";
import { installFakeServices } from "../../../../test/integration/fake-services";
import { statusOf } from "../../../../test/integration/http";
import { POST as book } from "../r/[slug]/book/route";
import { POST } from "./restaurants/[restaurantId]/sample-data/route";

const session = vi.hoisted(() => ({ identity: "" }));

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => ({ name, value: session.identity }) }),
}));
vi.mock("next/cache", () => ({ cacheTag: () => {}, cacheLife: () => {}, revalidateTag: () => {} }));
vi.mock("@/lib/storage", () => ({ getUrl: (key: string) => `https://cdn.example.test/${key}` }));

/**
 * The platform admin's sample data (S-51), then what it is for: the public menu
 * and an online booking. Against a real Postgres, as app_tenant and app_admin.
 */
const owner = openOwnerDatabase();

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", testDatabaseSettings().connectionString);
  vi.stubEnv("DEV_AUTH_BYPASS", "1");
  installFakeServices();
});
beforeEach(() => {
  session.identity = devPlatformAdmin.key;
});
afterAll(async () => {
  await owner.pool.end();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function emptyRestaurant(fields: Partial<typeof restaurants.$inferInsert> = {}) {
  const id = crypto.randomUUID();
  const slug = `sample-test-${id}`;
  await owner.db
    .insert(restaurants)
    .values({ id, name: "Sample test", slug, menuToken: `menu-${id}`, currencyMode: "usd_primary", ...fields });
  return { id, slug, menuToken: `menu-${id}` };
}

const form = (fields: Record<string, string>) => {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  return body;
};

const add = (restaurantId: string, fields: Record<string, string> = { contactPhone: "0771234567" }) =>
  POST(
    new NextRequest(new URL(`http://localhost:3000/api/admin/restaurants/${restaurantId}/sample-data`), {
      method: "POST",
      body: form(fields),
    }),
    { params: Promise.resolve({ restaurantId }) },
  );

/** Everything the action could write for a restaurant. */
async function contents(restaurantId: string) {
  const of = <T extends typeof categories | typeof menuItems | typeof diningTables | typeof servicePeriods | typeof exchangeRates | typeof bookings | typeof notifications>(table: T) =>
    owner.db.select().from(table as typeof categories).where(eq((table as typeof categories).restaurantId, restaurantId)) as Promise<T["$inferSelect"][]>;
  const [restaurant] = await owner.db.select().from(restaurants).where(eq(restaurants.id, restaurantId));
  const [settings] = await owner.db
    .select()
    .from(bookingSettings)
    .where(eq(bookingSettings.restaurantId, restaurantId));
  return {
    categories: await of(categories),
    items: await of(menuItems),
    tables: await of(diningTables),
    periods: await of(servicePeriods),
    rates: await of(exchangeRates),
    bookings: await of(bookings),
    notifications: await of(notifications),
    phone: restaurant.contactPhone,
    bookingOn: settings.enabled,
  };
}

const nothing = {
  categories: [],
  items: [],
  tables: [],
  periods: [],
  rates: [],
  bookings: [],
  notifications: [],
  phone: null,
  bookingOn: false,
};

describe("adding sample data", () => {
  it("fills an empty restaurant, audited as the admin, and leaves them where they were", async () => {
    const restaurant = await emptyRestaurant();
    const response = await add(restaurant.id);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ bookings: 2 });

    const made = await contents(restaurant.id);
    expect(made.categories.map((c) => c.name).sort()).toEqual(["Drinks", "Mains", "Starters"]);
    expect(made.items).toHaveLength(10);
    expect(made.items.every((item) => item.priceUsd !== null)).toBe(true);
    expect(made.items.filter((item) => !item.available)).toHaveLength(1);
    expect(made.tables).toHaveLength(6);
    expect(new Set(made.tables.map((t) => t.qrToken)).size).toBe(6);
    expect(made.tables.every((t) => t.qrToken.length >= 16 && t.bookable)).toBe(true);
    expect([...new Set(made.periods.map((p) => p.weekday))].sort()).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(made.periods).toHaveLength(14);
    expect(made.rates).toHaveLength(1);
    expect(made.phone).toBe("+263771234567");
    expect(made.bookingOn).toBe(true);
    expect(made.bookings).toHaveLength(2);
    expect(made.bookings.every((b) => b.guestPhone === null && !b.whatsappOptIn)).toBe(true);
    expect(made.notifications).toEqual([]);

    const [entry] = await owner.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.restaurantId, restaurant.id), eq(auditLog.action, "sample_data.add")));
    expect(entry).toMatchObject({ actorType: "platform_admin", actorId: devPlatformAdmin.platformAdminId });

    const inside = await owner.db
      .select()
      .from(adminAuthEntry)
      .where(eq(adminAuthEntry.enteredRestaurantId, restaurant.id));
    expect(inside).toEqual([]);
  });

  it("leaves a working public menu and online booking", async () => {
    const restaurant = await emptyRestaurant();
    await add(restaurant.id);

    const page = await menuPage(new Request(`http://localhost:3000/m/${restaurant.menuToken}`), {
      params: Promise.resolve({ menuToken: restaurant.menuToken }),
    });
    expect(page.status).toBe(200);
    const html = await page.text();
    for (const words of ["Starters", "Mains", "Drinks", "Sadza with beef stew", "$6.50", "ZiG", "Oxtail pot", "Sold out"]) {
      expect(html).toContain(words);
    }

    const answer = await book(
      new Request(`http://localhost:3000/api/r/${restaurant.slug}/book`, {
        method: "POST",
        body: form({
          party: "2",
          date: addDays(localToday(new Date(), "Africa/Harare"), 1),
          time: "19:00",
          name: "Test guest",
          phone: "0771234567",
          consent: "on",
        }),
      }),
      { params: Promise.resolve({ slug: restaurant.slug }) },
    );
    expect(answer.status).toBeLessThan(300);
    expect((await contents(restaurant.id)).bookings).toHaveLength(3);
  });

  it("keeps a contact phone already there, and adds no rate to a USD only restaurant", async () => {
    const restaurant = await emptyRestaurant({ contactPhone: "+263712000000", currencyMode: "usd_only" });
    expect((await add(restaurant.id, { contactPhone: "0771234567" })).status).toBe(201);
    const made = await contents(restaurant.id);
    expect(made.phone).toBe("+263712000000");
    expect(made.rates).toEqual([]);
  });

  it.each([
    ["no number", ""],
    ["something that isn't a number", "call us"],
  ])("writes nothing for a restaurant with no contact phone given %s", async (_what, contactPhone) => {
    const restaurant = await emptyRestaurant();
    const response = await add(restaurant.id, { contactPhone });
    expect(response.status).toBe(400);
    expect((await response.json()).field).toBe("contactPhone");
    expect(await contents(restaurant.id)).toEqual(nothing);
  });

  it("refuses a restaurant with just a category, or just a table, and writes nothing", async () => {
    const withCategory = await emptyRestaurant();
    await owner.db.insert(categories).values({ restaurantId: withCategory.id, name: "Theirs" });
    const withTable = await emptyRestaurant();
    await owner.db
      .insert(diningTables)
      .values({ restaurantId: withTable.id, label: "1", capacity: 2, qrToken: mintQrToken() });

    for (const restaurant of [withCategory, withTable]) {
      const before = await contents(restaurant.id);
      expect((await add(restaurant.id)).status).toBe(409);
      expect(await contents(restaurant.id)).toEqual(before);
    }
  });

  it("adds once when pressed twice at the same time", async () => {
    const restaurant = await emptyRestaurant();
    const statuses = (await Promise.all([add(restaurant.id), add(restaurant.id)])).map((r) => r.status);
    expect(statuses.sort()).toEqual([201, 409]);
    const made = await contents(restaurant.id);
    expect(made.items).toHaveLength(10);
    expect(made.tables).toHaveLength(6);
  });

  const refused: [string, number][] = [...devIdentities.map((i): [string, number] => [i.key, 403]), ["nobody", 401]];

  it.each(refused)(
    "refuses %s with a %i and writes nothing",
    async (key, status) => {
      const restaurant = await emptyRestaurant();
      session.identity = key;
      expect(await statusOf(() => add(restaurant.id))).toBe(status);
      expect(await contents(restaurant.id)).toEqual(nothing);
    },
  );

  it("is a 404 for a restaurant that doesn't exist", async () => {
    expect(await statusOf(() => add(crypto.randomUUID()))).toBe(404);
  });
});
