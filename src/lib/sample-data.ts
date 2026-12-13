import "server-only";
import { eq, sql } from "drizzle-orm";
import { bookingSettings, categories, diningTables, menuItems, restaurants, servicePeriods } from "@/db/schema";
import { addDays, localToday } from "@/lib/booking-engine";
import { addStaffBooking, parseStaffRequest } from "@/lib/booking-staff";
import { insertServicePeriod, parseNewPeriod, weekdayOrder, writeBookingEnabled } from "@/lib/booking-settings";
import { insertExchangeRate, latestRate, parseNewExchangeRate } from "@/lib/exchange-rate";
import { insertCategory, insertMenuItem, parseNewCategory, parseNewMenuItem } from "@/lib/menu";
import { revalidateMenu } from "@/lib/menu-cache";
import { contactPhoneField } from "@/lib/restaurant-settings";
import { insertTable, parseNewTable } from "@/lib/tables";
import { recordAudit } from "@/lib/tenant/audit";
import { actingIn, type PlatformAdminContext } from "@/lib/tenant/platform-admin";
import { type TenantContext, type TenantTransaction, withTenant } from "@/lib/tenant/scope";

/**
 * Sample data for a restaurant that has nothing yet, added by the platform admin
 * from /admin (S-51). Every row goes through the same parsers and inserts as
 * adding it by hand, in one transaction, so it is all there or none of it is.
 */

/** A made-up figure for trying things out: the owner sets the real one. */
export const SAMPLE_RATE = "26.5";

const menu = [
  {
    category: "Starters",
    items: [
      { name: "Roasted peanuts with chilli salt", price: "2.00", description: "A small bowl, roasted in house." },
      { name: "Butternut and ginger soup", price: "3.50", description: "With a slice of bread." },
    ],
  },
  {
    category: "Mains",
    items: [
      { name: "Sadza with beef stew", price: "6.50", description: "Served with covo." },
      { name: "Road runner in peanut butter sauce", price: "9.00", description: "Free range chicken with rice or sadza." },
      { name: "Kariba bream with sadza", price: "10.00", description: "Whole fried bream with tomato relish." },
      { name: "Muriwo unedovi", price: "5.00", description: "Greens in peanut butter, with brown rice." },
      { name: "Oxtail pot", price: "11.00", description: "Slow cooked, with samp.", soldOut: true },
    ],
  },
  {
    category: "Drinks",
    items: [
      { name: "Maheu", price: "1.50", description: "Chilled." },
      { name: "Mazoe orange", price: "1.50", description: "By the glass." },
      { name: "Rooibos tea", price: "1.50", description: "A pot for one." },
    ],
  },
];

const tables = [
  { label: "1", capacity: "2" },
  { label: "2", capacity: "2" },
  { label: "3", capacity: "4" },
  { label: "4", capacity: "4" },
  { label: "5", capacity: "6" },
  { label: "6", capacity: "8" },
];

/** The same hours every day of the week. */
const periods = [
  { name: "Lunch", opensAt: "12:00", lastBookingAt: "14:30", closesAt: "16:00" },
  { name: "Dinner", opensAt: "18:00", lastBookingAt: "21:00", closesAt: "22:30" },
];

/** For tomorrow and the day after. No phone, so nothing is ever messaged. */
const bookings = [
  { name: "Sample booking: Tariro", party: "2", inDays: 1, time: "19:00" },
  { name: "Sample booking: Farai", party: "4", inDays: 2, time: "13:00" },
];

const formOf = (fields: Record<string, string>) => {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return form;
};

/** The sample values are fixed, so one its own parser refuses is a bug. */
function sample<T>(parsed: { success: true; data: T } | { success: false; message: string }): T {
  if (!parsed.success) throw new Error(`sample data was refused: ${parsed.message}`);
  return parsed.data;
}

type Refusal =
  | { outcome: "not_empty" }
  | { outcome: "phone_required" }
  | { outcome: "phone_invalid"; message: string };

async function write(
  tx: TenantTransaction,
  ctx: TenantContext,
  typedPhone: string,
): Promise<Refusal | { outcome: "added" }> {
  const { restaurantId } = ctx;
  // The row every category and table references: holding it makes anyone
  // adding one wait, so the emptiness read below stays true until commit.
  const [restaurant] = await tx
    .select({ currencyMode: restaurants.currencyMode, contactPhone: restaurants.contactPhone })
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId))
    .for("update");
  // Archived rows count too: they are the restaurant's own history.
  const { rows } = await tx.execute<{ used: boolean }>(sql`select
    exists (select 1 from ${categories} where ${eq(categories.restaurantId, restaurantId)})
    or exists (select 1 from ${menuItems} where ${eq(menuItems.restaurantId, restaurantId)})
    or exists (select 1 from ${diningTables} where ${eq(diningTables.restaurantId, restaurantId)}) as used`);
  if (rows[0].used) return { outcome: "not_empty" };

  // A number already there is kept. One is never made up.
  if (!restaurant.contactPhone) {
    if (typedPhone.trim() === "") return { outcome: "phone_required" };
    const phone = contactPhoneField.safeParse(typedPhone.trim());
    if (!phone.success) return { outcome: "phone_invalid", message: phone.error.issues[0].message };
    await tx.update(restaurants).set({ contactPhone: phone.data }).where(eq(restaurants.id, restaurantId));
  }

  let items = 0;
  for (const section of menu) {
    const category = await insertCategory(tx, ctx, sample(parseNewCategory(formOf({ name: section.category }))));
    for (const item of section.items) {
      const parsed = sample(
        parseNewMenuItem(
          formOf({
            categoryId: category.id,
            name: item.name,
            description: item.description,
            priceUsd: item.price,
          }),
        ),
      );
      await insertMenuItem(tx, ctx, { ...parsed, available: !("soldOut" in item) });
      items++;
    }
  }

  const needsRate = restaurant.currencyMode !== "usd_only" && !(await latestRate(tx, restaurantId));
  if (needsRate) {
    await insertExchangeRate(tx, ctx, sample(parseNewExchangeRate(formOf({ usdToZig: SAMPLE_RATE }))));
  }

  for (const table of tables) {
    await insertTable(tx, ctx, sample(parseNewTable(formOf(table))));
  }

  // Hours someone has already set are left as they are.
  const existing = await tx
    .select({ id: servicePeriods.id })
    .from(servicePeriods)
    .where(eq(servicePeriods.restaurantId, restaurantId))
    .limit(1);
  if (existing.length === 0) {
    for (const weekday of weekdayOrder) {
      for (const period of periods) {
        await insertServicePeriod(tx, ctx, sample(parseNewPeriod(formOf({ ...period, weekday: String(weekday) }))));
      }
    }
  }

  const [settings] = await tx
    .select({ enabled: bookingSettings.enabled })
    .from(bookingSettings)
    .where(eq(bookingSettings.restaurantId, restaurantId));
  if (!settings.enabled) await writeBookingEnabled(tx, ctx, true);

  await recordAudit(tx, ctx, {
    action: "sample_data.add",
    entityType: "restaurant",
    entityId: restaurantId,
    details: { categories: menu.length, items, tables: tables.length, exchangeRate: needsRate },
  });
  return { outcome: "added" };
}

/**
 * The example bookings go through staff booking once the rest is saved, so the
 * engine picks the tables. They are extras: one that doesn't fit the
 * restaurant's own rules, or fails, leaves the sample data as it is.
 */
async function addSampleBookings(ctx: TenantContext, now: Date) {
  const [{ timezone }] = await withTenant(ctx, (tx) =>
    tx.select({ timezone: restaurants.timezone }).from(restaurants).where(eq(restaurants.id, ctx.restaurantId)),
  );
  let added = 0;
  for (const { inDays, ...booking } of bookings) {
    const date = addDays(localToday(now, timezone), inDays);
    try {
      const request = sample(parseStaffRequest(formOf({ ...booking, date })));
      if ((await addStaffBooking(ctx, request, now)).outcome === "added") added++;
    } catch (error) {
      console.error("Couldn't add a sample booking (S-51):", error instanceof Error ? error.message : error);
    }
  }
  return added;
}

/** The restaurant id is the admin's choice of tenant, and goes through entering it (S-28). */
export function addSampleData(
  admin: PlatformAdminContext,
  restaurantId: string,
  { contactPhone }: { contactPhone: string },
  now = new Date(),
) {
  return actingIn(admin, restaurantId, async (ctx) => {
    const result = await withTenant(ctx, (tx) => write(tx, ctx, contactPhone));
    if (result.outcome !== "added") return result;
    revalidateMenu(ctx);
    return { outcome: "added" as const, bookings: await addSampleBookings(ctx, now) };
  });
}
