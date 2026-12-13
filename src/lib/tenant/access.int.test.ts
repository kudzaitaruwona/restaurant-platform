import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { and, eq, inArray, like, or, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { renderToStaticMarkup } from "react-dom/server";
import sharp from "sharp";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  adminAuthUser,
  auditLog,
  bookings,
  bookingSettings,
  categories,
  closures,
  diningTables,
  exchangeRates,
  menuItems,
  onboardingChecklist,
  orderItems,
  orders,
  restaurants,
  servicePeriods,
  specials,
  staff,
  staffAuthUser,
  staffInvites,
  tableSessions,
} from "@/db/schema";
import { addDays, localToday, weekdayOf } from "@/lib/booking-engine";
import { signIn } from "../../../test/integration/auth";
import {
  aBooking,
  asTenant,
  bookableRestaurant,
  bookingsOf,
} from "../../../test/integration/bookings";
import {
  openOwnerDatabase,
  openTestDatabase,
  testDatabaseSettings,
} from "../../../test/integration/database";
import { installFakeServices } from "../../../test/integration/fake-services";
import { linesOf, orderingRestaurant } from "../../../test/integration/ordering";
import { statusOf } from "../../../test/integration/http";
import {
  devIdentities,
  devPlatformAdmin,
  findDevIdentity,
} from "./dev-identities";

/**
 * The cross-tenant and role harness (spec 01 › Tenant isolation). Each route
 * goes in `routes` below. The tests then hold it to the rules: restaurant A's
 * context gets a 404 or 403 on restaurant B's resources, and a staff context
 * gets a 403 on anything owner-only. A route handler that isn't listed fails
 * the coverage test, so a new one can't skip the harness. Platform-admin routes
 * go in `adminRoutes`: no restaurant identity gets past them, on anyone's IDs.
 * Every tenant route also runs as a platform admin who has entered restaurant A:
 * the same walls apply, and every write has to reach audit_log as that admin.
 *
 * Handlers run for real against Postgres, as the RLS-bound role, and every
 * identity below is a real session: signed in through the real endpoints with
 * the dev bypass off. `next/headers` is faked only to hand a handler the request
 * that identity's browser would send.
 */
const session = vi.hoisted(() => ({
  identity: "",
  signedIn: new Map<string, string>(),
}));

vi.mock("next/headers", () => ({
  headers: async () =>
    new Headers({ cookie: session.signedIn.get(session.identity) ?? "" }),
}));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: Promise<unknown>) => task,
  // Only a real request has a connection to wait for.
  connection: async () => {},
}));

// The day view's forms ask the App Router for a router the harness doesn't mount.
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh() {} }),
}));

// Photos are stored through the app's storage interface, which is faked here so
// nothing reaches R2. `calls` counts what a route asked it to store or delete.
const storage = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@/lib/storage", () => ({
  uploadImage: async (key: string) => {
    storage.calls++;
    return { key, url: `https://cdn.example.test/${key}` };
  },
  deleteImage: async () => {
    storage.calls++;
  },
  getUrl: (key: string) => `https://cdn.example.test/${key}`,
}));

// Only a real request has a cache to revalidate.
vi.mock("next/cache", () => ({
  cacheLife: () => {},
  cacheTag: () => {},
  revalidateTag: () => {},
}));

/** What a route acts on: an existing resource in some restaurant. */
type Target = {
  staffId: string;
  categoryId: string;
  tableId: string;
  periodId: string;
  /** A second live category: where archiving a category moves its items. */
  spareCategoryId: string;
  itemId: string;
  /** A promotion on `itemId`, active, in a window long past. */
  specialId: string;
  restaurantId: string;
};

type TenantRoute = {
  name: string;
  ownerOnly: boolean;
  call: (target: Target) => Promise<Response>;
};

const harnessItem = "Harness item";
/** Every fixture item starts with this photo, so removing it is a real change. */
const fixturePhoto = "restaurants/harness/fixture-photo";
const harnessCategory = "Harness category";
const harnessRate = "31.5";
const renamedByHarness = "Renamed by the harness";
const harnessSpecial = "Harness special";
const harnessBundle = "Harness bundle";
const harnessTablePrefix = "Harness table ";
/** Tables the archive route is aimed at: not the ones a new-table test counts. */
const plantedPrefix = "Harness planted ";
/** Not under the prefix above, which counts the tables the add route made. */
const regeneratedLabel = "Harness regenerated";
/** A table's QR token, one for each restaurant's table the harness plants. */
const fixtureTableToken = (restaurant: "a" | "b") =>
  `Harness${restaurant.toUpperCase()}`.padEnd(22, "0");

/** A guest's manage token: one booking of each restaurant's, planted far ahead. */
const fixtureManageToken = (restaurant: "a" | "b") =>
  `HarnessManage${restaurant.toUpperCase()}`.padEnd(22, "0");

const regeneratedToken = (restaurant: "a" | "b") =>
  `Regen${restaurant.toUpperCase()}`.padEnd(22, "0");

const staffRoute = () => import("@/app/api/staff/[staffId]/route");
const staffParams = ({ staffId }: Target) => ({
  params: Promise.resolve({ staffId }),
});
const tableParams = (tableId: string) => ({ params: Promise.resolve({ tableId }) });
/** The regenerate fixture of the restaurant whose fixture table this is; any other id as it is. */
const regenerationTarget = (tableId: string) =>
  tableId === fixtures.a.tableId
    ? fixtures.a.regeneratedTableId
    : tableId === fixtures.b.tableId
      ? fixtures.b.regeneratedTableId
      : tableId;
/** The tables the archive route was aimed at, by restaurant. */
const planted: { id: string; restaurantId: string }[] = [];
const plantTable = async (restaurantId: string) => {
  const id = crypto.randomUUID();
  await owner.db.insert(diningTables).values({
    id,
    restaurantId,
    label: `${plantedPrefix}${id}`,
    capacity: 2,
    qrToken: id.replaceAll("-", "").padEnd(22, "0"),
  });
  planted.push({ id, restaurantId });
  return id;
};
/** Service periods the delete route is aimed at: not the fixture period, which the edit route needs. */
const plantedPeriodPrefix = "Harness planted period ";
const plantedPeriods: { id: string; restaurantId: string }[] = [];
/** Periods are one minute wide and two apart, so any number of them never overlap. */
let periodSlot = 0;
const slotTimes = (slot: number) => {
  const clock = (minutes: number) =>
    `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  return { opensAt: clock(slot * 2), closesAt: clock(slot * 2 + 1) };
};
const plantPeriod = async (restaurantId: string) => {
  const id = crypto.randomUUID();
  const { opensAt, closesAt } = slotTimes(periodSlot++);
  await owner.db.insert(servicePeriods).values({
    id,
    restaurantId,
    name: `${plantedPeriodPrefix}${id.slice(0, 8)}`,
    weekday: 2,
    opensAt,
    lastBookingAt: opensAt,
    closesAt,
  });
  plantedPeriods.push({ id, restaurantId });
  return id;
};
const periodParams = (periodId: string) => ({ params: Promise.resolve({ periodId }) });
/**
 * Closures the delete route is aimed at, and the ones the add route makes: all far
 * ahead (about 600 days, inside the two years a closure may be saved for, and
 * before any booking another file makes) and at 03:00, so no closure here is ever
 * over another file's booking or in the way of one. They are removed at the end.
 */
const plantedClosureReason = "Harness planted closure";
const addedClosureReason = "Harness added closure";
const farDate = (extraDays: number) =>
  addDays(localToday(new Date(), "Africa/Harare"), 600 + extraDays);
let addedClosures = 0;
const plantedClosures: { id: string; restaurantId: string }[] = [];
const plantClosure = async (restaurantId: string) => {
  const id = crypto.randomUUID();
  const day = farDate(1);
  await owner.db.insert(closures).values({
    id,
    restaurantId,
    // 03:00 to 03:30 in Harare, which is UTC+2, a second later for each one planted:
    // the same window can't be saved twice in a restaurant (#108).
    startsAt: new Date(Date.parse(`${day}T01:00:00Z`) + plantedClosures.length * 1000),
    endsAt: new Date(Date.parse(`${day}T01:30:00Z`) + plantedClosures.length * 1000),
    reason: plantedClosureReason,
  });
  plantedClosures.push({ id, restaurantId });
  return id;
};
const closureParams = (closureId: string) => ({ params: Promise.resolve({ closureId }) });
const closuresIn = (restaurantId: string, reason: string) =>
  owner.db
    .select({ id: closures.id })
    .from(closures)
    .where(and(eq(closures.restaurantId, restaurantId), eq(closures.reason, reason)));
/** Whether the closures planted since `mark` in a restaurant are all still there. */
const closuresUnremoved = async (restaurantId: string, mark: number) =>
  (
    await Promise.all(
      plantedClosures
        .slice(mark)
        .filter((closure) => closure.restaurantId === restaurantId)
        .map(async ({ id }) => (await owner.db.select().from(closures).where(eq(closures.id, id))).length),
    )
  ).every((found) => found === 1);
/**
 * Bookings the day view actions are aimed at. Each call plants one of its own, in
 * the target's restaurant and on its fixture table: an action can be taken once,
 * so it can't be run again on the same booking. Slots are a day apart from 2021,
 * so no two holds overlap on the table, and nothing is near a real day list. They
 * are in the past so that Seat and No-show are open for them (#106), and a day
 * apart because Finishing one that old stretches its hold to the 960-minute cap.
 */
const plantedBookingPrefix = "Harness booking ";
type BookingStatus = typeof bookings.$inferSelect.status;
const plantedBookings: { id: string; restaurantId: string; status: BookingStatus }[] = [];
let bookingSlot = 0;
const plantBooking = async (target: Target, status: BookingStatus) => {
  const id = crypto.randomUUID();
  const starts = Date.UTC(2021, 0, 1) + bookingSlot++ * 24 * 3_600_000;
  await owner.db.insert(bookings).values({
    ...aBooking(
      target.restaurantId,
      target.tableId,
      new Date(starts).toISOString(),
      new Date(starts + 2 * 3_600_000).toISOString(),
    ),
    id,
    guestName: `${plantedBookingPrefix}${id}`,
    status,
  });
  plantedBookings.push({ id, restaurantId: target.restaurantId, status });
  return id;
};
const bookingParams = (bookingId: string) => ({ params: Promise.resolve({ bookingId }) });
const bookingRoutes = {
  seat: () => import("@/app/api/bookings/[bookingId]/seat/route"),
  finish: () => import("@/app/api/bookings/[bookingId]/finish/route"),
  "no-show": () => import("@/app/api/bookings/[bookingId]/no-show/route"),
  cancel: () => import("@/app/api/bookings/[bookingId]/cancel/route"),
};
/** An action on a booking planted for it: the one status it can act on. */
const bookingAction = (
  action: keyof typeof bookingRoutes,
  from: BookingStatus,
): TenantRoute => ({
  name: `POST /api/bookings/[bookingId]/${action}`,
  ownerOnly: false,
  call: async (target) => {
    // A made-up id, like the malformed ones tried above, is aimed at as it is.
    const bookingId = [fixtures.a.tableId, fixtures.b.tableId].includes(target.tableId)
      ? await plantBooking(target, from)
      : target.tableId;
    return postBookingAction(action, bookingId);
  },
});
const postBookingAction = async (action: keyof typeof bookingRoutes, bookingId: string, query = "") =>
  (await bookingRoutes[action]()).POST(
    request(`/api/bookings/${bookingId}/${action}${query}`, { method: "POST" }),
    bookingParams(bookingId),
  );
/** The first Sunday after today, where the fixture period (12:00 to 12:30) is, on Harare's calendar. */
const nextSunday = () => {
  let day = addDays(localToday(new Date(), "Africa/Harare"), 1);
  while (weekdayOf(day) !== 0) day = addDays(day, 1);
  return day;
};
const staffBookingForm = (fields: Record<string, string> = {}) =>
  form({
    party: "2",
    date: nextSunday(),
    time: "12:00",
    name: `${plantedBookingPrefix}${crypto.randomUUID()}`,
    ...fields,
  });
const postStaffBooking = async (fields: Record<string, string> = {}, init?: { path?: string; headers?: Record<string, string> }) =>
  (await import("@/app/api/bookings/route")).POST(
    request(init?.path ?? "/api/bookings", { method: "POST", headers: init?.headers, body: staffBookingForm(fields) }),
  );
const postMove = async (bookingId: string, tableId: string, init?: { path?: string; headers?: Record<string, string> }) =>
  (await import("@/app/api/bookings/[bookingId]/move/route")).POST(
    request(init?.path ?? `/api/bookings/${bookingId}/move`, {
      method: "POST",
      headers: init?.headers,
      body: form({ tableId }),
    }),
    bookingParams(bookingId),
  );
/**
 * Kitchen lines the status route is aimed at (#71). Each call plants a placed line
 * of its own on the target's fixture table, in the open session there or a new
 * one: a move can be made once, so it can't be run again on the same line.
 */
const plantedKitchenItems: { id: string; orderId: string; restaurantId: string }[] = [];
const plantKitchenItem = async (target: Target) => {
  const [open] = await owner.db
    .select({ id: tableSessions.id })
    .from(tableSessions)
    .where(and(eq(tableSessions.tableId, target.tableId), eq(tableSessions.status, "open")));
  const sessionId =
    open?.id ??
    (
      await owner.db
        .insert(tableSessions)
        .values({ restaurantId: target.restaurantId, tableId: target.tableId })
        .returning({ id: tableSessions.id })
    )[0].id;
  const [{ id: orderId }] = await owner.db
    .insert(orders)
    .values({ restaurantId: target.restaurantId, sessionId, customerName: "Harness kitchen" })
    .returning({ id: orders.id });
  const [{ id }] = await owner.db
    .insert(orderItems)
    .values({
      restaurantId: target.restaurantId,
      orderId,
      menuItemId: target.itemId,
      nameSnapshot: harnessItem,
      quantity: 1,
      unitPriceUsd: "8.50",
    })
    .returning({ id: orderItems.id });
  plantedKitchenItems.push({ id, orderId, restaurantId: target.restaurantId });
  return id;
};
/** The order of a kitchen line planted for the call, for the reject route (#73). */
const plantKitchenOrder = async (target: Target) => {
  await plantKitchenItem(target);
  return plantedKitchenItems.at(-1)!.orderId;
};
const postVoid = async (itemId: string, fields: Record<string, string> = { reason: "Harness void" }) =>
  (await import("@/app/api/order-items/[itemId]/void/route")).POST(
    request(`/api/order-items/${itemId}/void`, { method: "POST", body: form(fields) }),
    { params: Promise.resolve({ itemId }) },
  );
const postReject = async (orderId: string, fields: Record<string, string> = { reason: "Harness reject" }) =>
  (await import("@/app/api/orders/[orderId]/reject/route")).POST(
    request(`/api/orders/${orderId}/reject`, { method: "POST", body: form(fields) }),
    { params: Promise.resolve({ orderId }) },
  );
/**
 * A table planted in the target's restaurant with an open session, and on it,
 * when `outstanding`, a placed line, for the close routes (#74): a session closes
 * once, so each call plants its own, and a fixture table's session is the other
 * routes' to use.
 */
const plantedSessions: { id: string; restaurantId: string }[] = [];
const plantOpenTable = async (target: Target, outstanding: boolean) => {
  const tableId = await plantTable(target.restaurantId);
  const [{ id: sessionId }] = await owner.db
    .insert(tableSessions)
    .values({ restaurantId: target.restaurantId, tableId })
    .returning({ id: tableSessions.id });
  plantedSessions.push({ id: sessionId, restaurantId: target.restaurantId });
  if (outstanding) {
    const [{ id: orderId }] = await owner.db
      .insert(orders)
      .values({ restaurantId: target.restaurantId, sessionId, customerName: "Harness close" })
      .returning({ id: orders.id });
    const [{ id }] = await owner.db
      .insert(orderItems)
      .values({
        restaurantId: target.restaurantId,
        orderId,
        menuItemId: target.itemId,
        nameSnapshot: harnessItem,
        quantity: 1,
        unitPriceUsd: "8.50",
      })
      .returning({ id: orderItems.id });
    plantedKitchenItems.push({ id, orderId, restaurantId: target.restaurantId });
  }
  return { tableId, sessionId };
};
const postClear = async (tableId: string, fields: Record<string, string>) =>
  (await import("@/app/api/floor/[tableId]/clear/route")).POST(
    request(`/api/floor/${tableId}/clear`, { method: "POST", body: form(fields) }),
    { params: Promise.resolve({ tableId }) },
  );
const postForceClose = async (tableId: string, fields: Record<string, string>) =>
  (await import("@/app/api/floor/[tableId]/force-close/route")).POST(
    request(`/api/floor/${tableId}/force-close`, { method: "POST", body: form(fields) }),
    { params: Promise.resolve({ tableId }) },
  );
/**
 * A table planted in the target's restaurant with a session closed `closedMinutesAgo`
 * minutes ago, for the reopen route (#76): a session reopens once, so each call
 * plants its own.
 */
const plantedClosedSessions: { id: string; restaurantId: string }[] = [];
const plantClosedTable = async (target: Target, closedMinutesAgo = 1) => {
  const tableId = await plantTable(target.restaurantId);
  const { rows } = await owner.db.execute<{ id: string }>(sql`
    insert into table_sessions (restaurant_id, table_id, status, opened_at, closed_at, close_reason, closed_by)
    values (${target.restaurantId}, ${tableId}, 'closed', now() - interval '1 hour',
      now() - make_interval(mins => ${closedMinutesAgo}), 'staff_clear', ${target.staffId})
    returning id`);
  plantedClosedSessions.push({ id: rows[0].id, restaurantId: target.restaurantId });
  return { tableId, sessionId: rows[0].id };
};
const postReopen = async (tableId: string, fields: Record<string, string>) =>
  (await import("@/app/api/floor/[tableId]/reopen/route")).POST(
    request(`/api/floor/${tableId}/reopen`, { method: "POST", body: form(fields) }),
    { params: Promise.resolve({ tableId }) },
  );
/** Whether the closed sessions planted since `mark` in a restaurant are all still closed. */
const sessionsStillClosed = async (restaurantId: string, mark: number) => {
  const ids = plantedClosedSessions
    .slice(mark)
    .filter((planted) => planted.restaurantId === restaurantId)
    .map(({ id }) => id);
  if (ids.length === 0) return true;
  const rows = await owner.db
    .select({ status: tableSessions.status })
    .from(tableSessions)
    .where(inArray(tableSessions.id, ids));
  return rows.length === ids.length && rows.every((row) => row.status === "closed");
};
/** Whether the sessions planted since `mark` in a restaurant are all still open. */
const sessionsStillOpen = async (restaurantId: string, mark: number) => {
  const ids = plantedSessions
    .slice(mark)
    .filter((planted) => planted.restaurantId === restaurantId)
    .map(({ id }) => id);
  if (ids.length === 0) return true;
  const rows = await owner.db
    .select({ status: tableSessions.status })
    .from(tableSessions)
    .where(inArray(tableSessions.id, ids));
  return rows.length === ids.length && rows.every((row) => row.status === "open");
};
/** Whether the kitchen lines planted since `mark` in a restaurant are all still placed. */
const kitchenItemsAsPlanted = async (restaurantId: string, mark: number) => {
  const ids = plantedKitchenItems
    .slice(mark)
    .filter((planted) => planted.restaurantId === restaurantId)
    .map(({ id }) => id);
  if (ids.length === 0) return true;
  const rows = await owner.db
    .select({ status: orderItems.status })
    .from(orderItems)
    .where(inArray(orderItems.id, ids));
  return rows.length === ids.length && rows.every((row) => row.status === "placed");
};
const postKitchenMove = async (itemId: string, fields: Record<string, string>, query = "") =>
  (await import("@/app/api/kitchen/items/[itemId]/status/route")).POST(
    request(`/api/kitchen/items/${itemId}/status${query}`, { method: "POST", body: form(fields) }),
    { params: Promise.resolve({ itemId }) },
  );
const getKitchenChanges = async (query = "", init?: { headers?: Record<string, string> }) =>
  (await import("@/app/api/kitchen/changes/route")).GET(
    request(`/api/kitchen/changes${query}`, { headers: init?.headers }),
  );
const getFloorPoll = async (query = "") =>
  (await import("@/app/api/floor/live/route")).GET(request(`/api/floor/live${query}`));
const form = (fields: Record<string, string>) => {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  return body;
};
const photoForm = async () => {
  const jpeg = await sharp({
    create: { width: 64, height: 48, channels: 3, background: "#c33" },
  })
    .jpeg()
    .toBuffer();
  const body = new FormData();
  body.set("photo", new File([new Uint8Array(jpeg)], "dish.jpg", { type: "image/jpeg" }));
  return body;
};
/** A pending "Call a waiter" on the target's fixture table, in its open session or one opened for it. */
const plantWaiterCall = async (target: Target) => {
  const [open] = await owner.db
    .select({ id: tableSessions.id })
    .from(tableSessions)
    .where(and(eq(tableSessions.tableId, target.tableId), eq(tableSessions.status, "open")));
  if (open) {
    await owner.db
      .update(tableSessions)
      .set({ waiterRequestedAt: new Date() })
      .where(eq(tableSessions.id, open.id));
  } else {
    await owner.db
      .insert(tableSessions)
      .values({ restaurantId: target.restaurantId, tableId: target.tableId, waiterRequestedAt: new Date() });
  }
};

const itemParams = ({ itemId }: Target) => ({ params: Promise.resolve({ itemId }) });
const request = (path: string, init?: ConstructorParameters<typeof NextRequest>[1]) =>
  new NextRequest(new URL(path, "http://localhost:3000"), init);

/**
 * A done line in the target's restaurant, on its fixture table (in the open
 * session, or one opened for it), for the deliver route: a line can be delivered
 * once, so each call plants its own.
 */
const plantDoneItem = async (target: Target) => {
  const [open] = await owner.db
    .select({ id: tableSessions.id })
    .from(tableSessions)
    .where(and(eq(tableSessions.tableId, target.tableId), eq(tableSessions.status, "open")));
  const sessionId =
    open?.id ??
    (
      await owner.db
        .insert(tableSessions)
        .values({ restaurantId: target.restaurantId, tableId: target.tableId })
        .returning({ id: tableSessions.id })
    )[0].id;
  const [{ id: orderId }] = await owner.db
    .insert(orders)
    // An hour old, so these don't count toward the session's order rate limit.
    .values({
      restaurantId: target.restaurantId,
      sessionId,
      customerName: "Harness diner",
      placedAt: new Date(Date.now() - 3_600_000),
    })
    .returning({ id: orders.id });
  const [{ id }] = await owner.db
    .insert(orderItems)
    .values({
      restaurantId: target.restaurantId,
      orderId,
      menuItemId: target.itemId,
      nameSnapshot: "Harness dish",
      quantity: 1,
      unitPriceUsd: "1",
      status: "done",
    })
    .returning({ id: orderItems.id });
  return id;
};

/** Colleagues the reactivate and email routes are aimed at, so the fixture's standing holds. */
const plantedColleaguePrefix = "harness-planted-";
const plantedColleagues: { id: string; restaurantId: string; email: string; active: boolean }[] = [];
const plantColleague = async (target: Target, { active }: { active: boolean }) => {
  // A made-up id or a shadow row, as tried below, is aimed at as it is.
  if (![fixtures.a.staffId, fixtures.b.staffId].includes(target.staffId)) return target.staffId;
  const id = crypto.randomUUID();
  const email = `${plantedColleaguePrefix}${id}@example.test`;
  await owner.db
    .insert(staff)
    .values({ id, restaurantId: target.restaurantId, email, displayName: fixtureName, active });
  plantedColleagues.push({ id, restaurantId: target.restaurantId, email, active });
  return id;
};
/** Whether the colleagues planted since `mark` in a restaurant are as they were planted. */
const colleaguesAsPlanted = async (restaurantId: string, mark: number) => {
  const rows = await Promise.all(
    plantedColleagues
      .slice(mark)
      .filter((colleague) => colleague.restaurantId === restaurantId)
      .map(async ({ id, email, active }) => {
        const [row] = await owner.db
          .select({ active: staff.active, email: staff.email })
          .from(staff)
          .where(eq(staff.id, id));
        return row.email === email && row.active === active;
      }),
  );
  return rows.every(Boolean);
};

const routes: TenantRoute[] = [
  {
    name: "GET /api/staff/[staffId]",
    ownerOnly: false,
    call: async (target) =>
      (await staffRoute()).GET(
        request(`/api/staff/${target.staffId}`),
        staffParams(target),
      ),
  },
  {
    name: "POST /api/staff/[staffId]",
    ownerOnly: true,
    call: async (target) =>
      (await staffRoute()).POST(
        request(`/api/staff/${target.staffId}`, {
          method: "POST",
          body: form({ displayName: "Renamed by the harness" }),
        }),
        staffParams(target),
      ),
  },
  {
    // Before deactivate: the harness runs them in this order, and it needs them active.
    name: "POST /api/staff/[staffId]/invite",
    ownerOnly: true,
    call: async (target) =>
      (await import("@/app/api/staff/[staffId]/invite/route")).POST(
        request(`/api/staff/${target.staffId}/invite`, { method: "POST" }),
        staffParams(target),
      ),
  },
  {
    name: "POST /api/staff/[staffId]/deactivate",
    ownerOnly: true,
    call: async (target) =>
      (await import("@/app/api/staff/[staffId]/deactivate/route")).POST(
        request(`/api/staff/${target.staffId}/deactivate`, { method: "POST" }),
        staffParams(target),
      ),
  },
  {
    // On a deactivated colleague planted for each call (#90): the fixture stays active.
    name: "POST /api/staff/[staffId]/reactivate",
    ownerOnly: true,
    call: async (target) => {
      const staffId = await plantColleague(target, { active: false });
      return (await import("@/app/api/staff/[staffId]/reactivate/route")).POST(
        request(`/api/staff/${staffId}/reactivate`, { method: "POST" }),
        staffParams({ ...target, staffId }),
      );
    },
  },
  {
    // On a colleague planted for each call (#90), who has never signed in.
    name: "POST /api/staff/[staffId]/email",
    ownerOnly: true,
    call: async (target) => {
      const staffId = await plantColleague(target, { active: true });
      return (await import("@/app/api/staff/[staffId]/email/route")).POST(
        request(`/api/staff/${staffId}/email`, {
          method: "POST",
          body: form({ email: `${plantedColleaguePrefix}${crypto.randomUUID()}@example.test` }),
        }),
        staffParams({ ...target, staffId }),
      );
    },
  },
  {
    name: "POST /api/staff/[staffId]/role",
    ownerOnly: true,
    call: async (target) =>
      (await import("@/app/api/staff/[staffId]/role/route")).POST(
        request(`/api/staff/${target.staffId}/role`, {
          method: "POST",
          body: form({ role: "owner" }),
        }),
        staffParams(target),
      ),
  },
  {
    // Owners and staff alike (S-26): the one item edit a staff context may make.
    name: "POST /api/menu/items/[itemId]/availability",
    ownerOnly: false,
    call: async (target) =>
      (await import("@/app/api/menu/items/[itemId]/availability/route")).POST(
        request(`/api/menu/items/${target.itemId}/availability`, {
          method: "POST",
          body: form({ available: "false" }),
        }),
        { params: Promise.resolve({ itemId: target.itemId }) },
      ),
  },
  {
    // The id is in the form rather than the URL, because the form chooses it.
    name: "POST /api/menu/items",
    ownerOnly: true,
    call: async (target) =>
      (await import("@/app/api/menu/items/route")).POST(
        request("/api/menu/items", {
          method: "POST",
          body: form({
            name: harnessItem,
            description: "",
            priceUsd: "8.50",
            categoryId: target.categoryId,
            // The harness adds this name over and over: that's not what is tested here.
            confirmed: "1",
          }),
        }),
      ),
  },
  {
    name: "POST /api/menu/categories/[categoryId]",
    ownerOnly: true,
    call: async (target) =>
      (await import("@/app/api/menu/categories/[categoryId]/route")).POST(
        request(`/api/menu/categories/${target.categoryId}`, {
          method: "POST",
          body: form({ name: renamedByHarness }),
        }),
        { params: Promise.resolve({ categoryId: target.categoryId }) },
      ),
  },
  {
    name: "POST /api/menu/categories/[categoryId]/archive",
    ownerOnly: true,
    call: async (target) =>
      (await import("@/app/api/menu/categories/[categoryId]/archive/route")).POST(
        request(`/api/menu/categories/${target.categoryId}/archive`, {
          method: "POST",
          body: form({ moveItemsTo: target.spareCategoryId, confirmed: "1" }),
        }),
        { params: Promise.resolve({ categoryId: target.categoryId }) },
      ),
  },
  {
    // The ids are in the form, like the item's category.
    name: "POST /api/menu/categories/order",
    ownerOnly: true,
    call: async (target) => {
      const body = new FormData();
      body.append("ids", target.categoryId);
      body.append("ids", target.spareCategoryId);
      return (await import("@/app/api/menu/categories/order/route")).POST(
        request("/api/menu/categories/order", { method: "POST", body }),
      );
    },
  },
  {
    // Idempotent, so it can run against the fixture table as often as asked.
    name: "POST /api/tables/[tableId]",
    ownerOnly: true,
    call: async (target) =>
      (await import("@/app/api/tables/[tableId]/route")).POST(
        request(`/api/tables/${target.tableId}`, {
          method: "POST",
          body: form({ label: fixtureName, capacity: "2", bookable: "true" }),
        }),
        tableParams(target.tableId),
      ),
  },
  {
    name: "POST /api/tables/[tableId]/move",
    ownerOnly: true,
    call: async (target) =>
      (await import("@/app/api/tables/[tableId]/move/route")).POST(
        request(`/api/tables/${target.tableId}/move`, {
          method: "POST",
          body: form({ direction: "down" }),
        }),
        tableParams(target.tableId),
      ),
  },
  {
    // Archiving can't be undone, so it takes a table planted in the target's
    // restaurant for the purpose: the fixture table stays live for the rest.
    name: "POST /api/tables/[tableId]/archive",
    ownerOnly: true,
    call: async (target) => {
      // A made-up id, like the malformed ones tried below, is aimed at as it is.
      const tableId = [fixtures.a.tableId, fixtures.b.tableId].includes(target.tableId)
        ? await plantTable(target.restaurantId)
        : target.tableId;
      return (await import("@/app/api/tables/[tableId]/archive/route")).POST(
        request(`/api/tables/${tableId}/archive`, { method: "POST" }),
        tableParams(tableId),
      );
    },
  },
  {
    name: "POST /api/menu/items/[itemId]",
    ownerOnly: true,
    call: async (target) =>
      (await import("@/app/api/menu/items/[itemId]/route")).POST(
        request(`/api/menu/items/${target.itemId}`, {
          method: "POST",
          body: form({
            name: renamedByHarness,
            description: "",
            priceUsd: "9.00",
            priceZig: "300",
            sortOrder: "0",
            categoryId: target.categoryId,
          }),
        }),
        { params: Promise.resolve({ itemId: target.itemId }) },
      ),
  },
  {
    name: "POST /api/menu/items/[itemId]/move",
    ownerOnly: true,
    call: async (target) =>
      (await import("@/app/api/menu/items/[itemId]/move/route")).POST(
        request(`/api/menu/items/${target.itemId}/move`, {
          method: "POST",
          body: form({ direction: "down" }),
        }),
        { params: Promise.resolve({ itemId: target.itemId }) },
      ),
  },
  {
    name: "POST /api/menu/items/[itemId]/archive",
    ownerOnly: true,
    call: async (target) =>
      (await import("@/app/api/menu/items/[itemId]/archive/route")).POST(
        request(`/api/menu/items/${target.itemId}/archive`, { method: "POST" }),
        { params: Promise.resolve({ itemId: target.itemId }) },
      ),
  },
  {
    // The item is in the form, like the item's category. The window is clear of
    // the fixture special's, so an owner's call is not an overlap.
    name: "POST /api/menu/specials",
    ownerOnly: true,
    call: async (target) =>
      (await import("@/app/api/menu/specials/route")).POST(
        request("/api/menu/specials", {
          method: "POST",
          body: form({
            menuItemId: target.itemId,
            title: harnessSpecial,
            priceUsd: "6",
            startDate: "2031-01-01",
            endDate: "2031-01-02",
          }),
        }),
      ),
  },
  {
    // The category is in the form, like an item's. The window is long past, so
    // the special never overlaps anything.
    name: "POST /api/menu/bundles",
    ownerOnly: true,
    call: async (target) =>
      (await import("@/app/api/menu/bundles/route")).POST(
        request("/api/menu/bundles", {
          method: "POST",
          body: form({
            name: harnessBundle,
            description: "What's included",
            priceUsd: "9",
            categoryId: target.categoryId,
            title: harnessSpecial,
            startDate: "2031-03-01",
            endDate: "2031-03-02",
          }),
        }),
      ),
  },
  {
    name: "POST /api/menu/specials/[specialId]/active",
    ownerOnly: true,
    call: async (target) =>
      (await import("@/app/api/menu/specials/[specialId]/active/route")).POST(
        request(`/api/menu/specials/${target.specialId}/active`, {
          method: "POST",
          body: form({ active: "false" }),
        }),
        { params: Promise.resolve({ specialId: target.specialId }) },
      ),
  },
  {
    name: "POST /api/menu/items/[itemId]/photo",
    ownerOnly: true,
    call: async (target) =>
      (await import("@/app/api/menu/items/[itemId]/photo/route")).POST(
        request(`/api/menu/items/${target.itemId}/photo`, {
          method: "POST",
          body: await photoForm(),
        }),
        itemParams(target),
      ),
  },
  {
    name: "POST /api/menu/items/[itemId]/photo/remove",
    ownerOnly: true,
    call: async (target) =>
      (await import("@/app/api/menu/items/[itemId]/photo/remove/route")).POST(
        request(`/api/menu/items/${target.itemId}/photo/remove`, { method: "POST" }),
        itemParams(target),
      ),
  },
  {
    name: "POST /api/tables/[tableId]/regenerate",
    ownerOnly: true,
    // Regenerating changes the token, so it takes tables of its own: the fixture
    // table's id maps to its restaurant's regenerate table, any other id is used as it is.
    call: async (target) => {
      const tableId = regenerationTarget(target.tableId);
      return (await import("@/app/api/tables/[tableId]/regenerate/route")).POST(
        request(`/api/tables/${tableId}/regenerate`, { method: "POST" }),
        tableParams(tableId),
      );
    },
  },
  {
    // Idempotent: it saves the fixture period's own values.
    name: "POST /api/bookings/periods/[periodId]",
    ownerOnly: true,
    call: async (target) =>
      (await import("@/app/api/bookings/periods/[periodId]/route")).POST(
        request(`/api/bookings/periods/${target.periodId}`, {
          method: "POST",
          body: form({
            name: fixtureName,
            opensAt: "12:00",
            lastBookingAt: "12:30",
            closesAt: "13:00",
          }),
        }),
        periodParams(target.periodId),
      ),
  },
  {
    // Copying adds periods, so it copies a period planted for the purpose; the
    // copies carry its name, and the harness's clean-up removes them with it.
    name: "POST /api/bookings/periods/[periodId]/copy",
    ownerOnly: true,
    call: async (target) => {
      const periodId = [fixtures.a.periodId, fixtures.b.periodId].includes(target.periodId)
        ? await plantPeriod(target.restaurantId)
        : target.periodId;
      return (await import("@/app/api/bookings/periods/[periodId]/copy/route")).POST(
        request(`/api/bookings/periods/${periodId}/copy`, {
          method: "POST",
          body: form({ weekdays: "4" }),
        }),
        periodParams(periodId),
      );
    },
  },
  {
    // Deleting can't be undone, so it takes a period planted in the target's
    // restaurant for the purpose: the fixture period stays for the rest.
    name: "POST /api/bookings/periods/[periodId]/delete",
    ownerOnly: true,
    call: async (target) => {
      const periodId = [fixtures.a.periodId, fixtures.b.periodId].includes(target.periodId)
        ? await plantPeriod(target.restaurantId)
        : target.periodId;
      return (await import("@/app/api/bookings/periods/[periodId]/delete/route")).POST(
        request(`/api/bookings/periods/${periodId}/delete`, { method: "POST" }),
        periodParams(periodId),
      );
    },
  },
  {
    // Removing can't be undone, so it takes a closure planted in the target's
    // restaurant for the purpose.
    name: "POST /api/bookings/closures/[closureId]/delete",
    ownerOnly: true,
    call: async (target) => {
      const closureId = [fixtures.a.periodId, fixtures.b.periodId].includes(target.periodId)
        ? await plantClosure(target.restaurantId)
        : target.periodId;
      return (await import("@/app/api/bookings/closures/[closureId]/delete/route")).POST(
        request(`/api/bookings/closures/${closureId}/delete`, { method: "POST" }),
        closureParams(closureId),
      );
    },
  },
  {
    name: "POST /api/order-items/[itemId]/deliver",
    ownerOnly: false,
    call: async (target) => {
      const itemId = [fixtures.a.tableId, fixtures.b.tableId].includes(target.tableId)
        ? await plantDoneItem(target)
        : target.tableId;
      return (await import("@/app/api/order-items/[itemId]/deliver/route")).POST(
        request(`/api/order-items/${itemId}/deliver`, { method: "POST" }),
        { params: Promise.resolve({ itemId }) },
      );
    },
  },
  {
    // Each call plants a pending call on a fixture table first, so there is one to dismiss and audit.
    name: "POST /api/floor/[tableId]/dismiss-waiter",
    ownerOnly: false,
    call: async (target) => {
      if ([fixtures.a.tableId, fixtures.b.tableId].includes(target.tableId)) {
        await plantWaiterCall(target);
      }
      return (await import("@/app/api/floor/[tableId]/dismiss-waiter/route")).POST(
        request(`/api/floor/${target.tableId}/dismiss-waiter`, { method: "POST" }),
        { params: Promise.resolve({ tableId: target.tableId }) },
      );
    },
  },
  {
    name: "PAGE /dashboard/floor/[tableId]",
    ownerOnly: false,
    call: async (target) => {
      const { TableDetailScreen } = await import("@/app/dashboard/floor/table-detail-screen");
      return new Response(renderToStaticMarkup(await TableDetailScreen({ tableId: target.tableId })));
    },
  },
  bookingAction("seat", "confirmed"),
  bookingAction("finish", "seated"),
  bookingAction("no-show", "confirmed"),
  bookingAction("cancel", "confirmed"),
  {
    // Each call books a table planted for it, so no call finds another's booking in its way.
    name: "POST /api/bookings",
    ownerOnly: false,
    call: async (target) => {
      const tableId = [fixtures.a.tableId, fixtures.b.tableId].includes(target.tableId)
        ? await plantTable(target.restaurantId)
        : target.tableId;
      return postStaffBooking({ tableId });
    },
  },
  {
    // Each call moves a booking planted for it to the restaurant's second fixture table.
    name: "POST /api/bookings/[bookingId]/move",
    ownerOnly: false,
    call: async (target) => {
      const bookingId = [fixtures.a.tableId, fixtures.b.tableId].includes(target.tableId)
        ? await plantBooking(target, "confirmed")
        : target.tableId;
      return postMove(bookingId, regenerationTarget(target.tableId));
    },
  },
  {
    // The table is in the form, because the form chooses it. Each call seats at a
    // table planted for it: a walk-in holds its table, so the fixture's can't be
    // used twice. Any other id, like the made-up ones tried below, is aimed at as it is.
    name: "POST /api/bookings/walk-in",
    ownerOnly: false,
    call: async (target) => {
      const tableId = [fixtures.a.tableId, fixtures.b.tableId].includes(target.tableId)
        ? await plantTable(target.restaurantId)
        : target.tableId;
      return (await import("@/app/api/bookings/walk-in/route")).POST(
        request("/api/bookings/walk-in", {
          method: "POST",
          body: form({ tableId, party: "2" }),
        }),
      );
    },
  },
  {
    // A kitchen move (#71), owners and staff alike (S-26). Each call moves a line
    // planted for it; a made-up id is aimed at as it is.
    name: "POST /api/kitchen/items/[itemId]/status",
    ownerOnly: false,
    call: async (target) => {
      const itemId = [fixtures.a.tableId, fixtures.b.tableId].includes(target.tableId)
        ? await plantKitchenItem(target)
        : target.tableId;
      return postKitchenMove(itemId, { from: "placed", to: "cooking" });
    },
  },
  {
    // Void (#73), from the kitchen card's menu and the floor's detail, owners and
    // staff alike (S-26). Each call voids a line planted for it.
    name: "POST /api/order-items/[itemId]/void",
    ownerOnly: false,
    call: async (target) => {
      const itemId = [fixtures.a.tableId, fixtures.b.tableId].includes(target.tableId)
        ? await plantKitchenItem(target)
        : target.tableId;
      return postVoid(itemId);
    },
  },
  {
    // Clear table (#74), owners and staff alike (S-26). Each call clears a table
    // planted with an empty open session; a made-up id is aimed at as it is.
    name: "POST /api/floor/[tableId]/clear",
    ownerOnly: false,
    call: async (target) => {
      const { tableId, sessionId } = [fixtures.a.tableId, fixtures.b.tableId].includes(target.tableId)
        ? await plantOpenTable(target, false)
        : { tableId: target.tableId, sessionId: crypto.randomUUID() };
      return postClear(tableId, { session: sessionId });
    },
  },
  {
    // Force-close (#74). Each call force-closes a table planted with a placed line.
    name: "POST /api/floor/[tableId]/force-close",
    ownerOnly: false,
    call: async (target) => {
      const { tableId, sessionId } = [fixtures.a.tableId, fixtures.b.tableId].includes(target.tableId)
        ? await plantOpenTable(target, true)
        : { tableId: target.tableId, sessionId: crypto.randomUUID() };
      return postForceClose(tableId, {
        session: sessionId,
        item: plantedKitchenItems.at(-1)?.id ?? "",
        reason: "Harness force-close",
      });
    },
  },
  {
    // Reopen (#76), owners and staff alike (S-26). Each call reopens a session
    // planted closed a minute ago on a table of its own.
    name: "POST /api/floor/[tableId]/reopen",
    ownerOnly: false,
    call: async (target) => {
      const { tableId, sessionId } = [fixtures.a.tableId, fixtures.b.tableId].includes(target.tableId)
        ? await plantClosedTable(target)
        : { tableId: target.tableId, sessionId: crypto.randomUUID() };
      return postReopen(tableId, { session: sessionId });
    },
  },
  {
    // Reject (#73, S-36). Each call rejects an order planted for it.
    name: "POST /api/orders/[orderId]/reject",
    ownerOnly: false,
    call: async (target) => {
      const orderId = [fixtures.a.tableId, fixtures.b.tableId].includes(target.tableId)
        ? await plantKitchenOrder(target)
        : target.tableId;
      return postReject(orderId);
    },
  },
];

/**
 * Routes with no id in them: they act on the session's own restaurant, so
 * there's no B resource to aim at. What's left to prove is in "routes that take
 * no id" below: the role check, and that smuggled ids change nothing.
 */
type SessionRoute = {
  name: string;
  call: (fields?: Record<string, string>, init?: { path?: string; headers?: Record<string, string> }) => Promise<Response>;
};

const addedEmailPrefix = "harness-added-";
/** Menu items the import route adds, under the harness's category. */
const importedItemPrefix = "Harness imported ";
const addedPeriodPrefix = "Harness added period ";

const sessionRoutes: SessionRoute[] = [
  {
    name: "POST /api/restaurant",
    call: async (fields, init) =>
      (await import("@/app/api/restaurant/route")).POST(
        request(init?.path ?? "/api/restaurant", {
          method: "POST",
          headers: init?.headers,
          // Restaurant A's seeded values: other test files read them.
          body: form({
            name: "Restaurant A",
            contactPhone: "",
            wifiName: "",
            wifiPassword: "",
            currencyMode: "usd_primary",
            timezone: "Africa/Harare",
            ...fields,
          }),
        }),
      ),
  },
  {
    name: "POST /api/staff",
    call: async (fields, init) =>
      (await import("@/app/api/staff/route")).POST(
        request(init?.path ?? "/api/staff", {
          method: "POST",
          headers: init?.headers,
          body: form({
            email: `${addedEmailPrefix}${crypto.randomUUID()}@example.test`,
            displayName: "Added by the harness",
            role: "staff",
            ...fields,
          }),
        }),
      ),
  },
  {
    name: "POST /api/menu/categories",
    call: async (fields, init) =>
      (await import("@/app/api/menu/categories/route")).POST(
        request(init?.path ?? "/api/menu/categories", {
          method: "POST",
          headers: init?.headers,
          body: form({ name: harnessCategory, confirmed: "1", ...fields }),
        }),
      ),
  },
  {
    // The restaurant is the session's: nothing in this request names one.
    name: "POST /api/menu/exchange-rate",
    call: async (fields, init) =>
      (await import("@/app/api/menu/exchange-rate/route")).POST(
        request(init?.path ?? "/api/menu/exchange-rate", {
          method: "POST",
          headers: init?.headers,
          body: form({ usdToZig: harnessRate, ...fields }),
        }),
      ),
  },
  {
    // Labels are unique, so each call is a new table.
    name: "POST /api/tables",
    call: async (fields, init) =>
      (await import("@/app/api/tables/route")).POST(
        request(init?.path ?? "/api/tables", {
          method: "POST",
          headers: init?.headers,
          body: form({
            label: `${harnessTablePrefix}${crypto.randomUUID()}`,
            capacity: "4",
            ...fields,
          }),
        }),
      ),
  },
  {
    name: "POST /api/bookings/settings",
    call: async (fields, init) =>
      (await import("@/app/api/bookings/settings/route")).POST(
        request(init?.path ?? "/api/bookings/settings", {
          method: "POST",
          headers: init?.headers,
          // spec 00's defaults: other test files read them.
          body: form({
            slotIntervalMinutes: "15",
            sittingMinutes: "90",
            largePartySize: "5",
            largePartySittingMinutes: "120",
            bufferMinutes: "15",
            minLeadMinutes: "60",
            maxDaysAhead: "30",
            maxOnlinePartySize: "8",
            guestCancelCutoffMinutes: "120",
            maxActiveBookingsPerPhone: "2",
            ...fields,
          }),
        }),
      ),
  },
  {
    // Switching off by default: it always works, where switching on has a gate.
    name: "POST /api/bookings/settings/enabled",
    call: async (fields, init) =>
      (await import("@/app/api/bookings/settings/enabled/route")).POST(
        request(init?.path ?? "/api/bookings/settings/enabled", {
          method: "POST",
          headers: init?.headers,
          body: form({ enabled: "false", ...fields }),
        }),
      ),
  },
  {
    // Each call adds a period of its own, in a slot no other has.
    name: "POST /api/bookings/periods",
    call: async (fields, init) => {
      const { opensAt, closesAt } = slotTimes(periodSlot++);
      return (await import("@/app/api/bookings/periods/route")).POST(
        request(init?.path ?? "/api/bookings/periods", {
          method: "POST",
          headers: init?.headers,
          body: form({
            name: `${addedPeriodPrefix}${crypto.randomUUID().slice(0, 8)}`,
            weekday: "4",
            opensAt,
            lastBookingAt: opensAt,
            closesAt,
            ...fields,
          }),
        }),
      );
    },
  },
  {
    // Each call adds a closure of its own, far ahead and from about 03:00 (see plantClosure).
    name: "POST /api/bookings/closures",
    call: async (fields, init) =>
      (await import("@/app/api/bookings/closures/route")).POST(
        request(init?.path ?? "/api/bookings/closures", {
          method: "POST",
          headers: init?.headers,
          body: form({
            startDate: farDate(2),
            // A minute later each call: the same window can't be saved twice (#108).
            startTime: `03:${String(addedClosures++ % 60).padStart(2, "0")}`,
            endTime: "04:30",
            reason: addedClosureReason,
            ...fields,
          }),
        }),
      ),
  },
  // The imports (S-43): one valid row each, confirmed, so each call adds something
  // and audits it. Each row is new, so a repeat call isn't a duplicate.
  {
    name: "POST /api/menu/import",
    call: async (fields, init) =>
      (await import("@/app/api/menu/import/route")).POST(
        request(init?.path ?? "/api/menu/import", {
          method: "POST",
          headers: init?.headers,
          body: form({
            intent: "confirm",
            csv: `category,name,price_usd\n${harnessCategory},${importedItemPrefix}${crypto.randomUUID()},5`,
            ...fields,
          }),
        }),
      ),
  },
  {
    name: "POST /api/tables/import",
    call: async (fields, init) =>
      (await import("@/app/api/tables/import/route")).POST(
        request(init?.path ?? "/api/tables/import", {
          method: "POST",
          headers: init?.headers,
          body: form({
            intent: "confirm",
            csv: `label,seats\n${harnessTablePrefix}${crypto.randomUUID()},4`,
            ...fields,
          }),
        }),
      ),
  },
  {
    name: "POST /api/staff/import",
    call: async (fields, init) =>
      (await import("@/app/api/staff/import/route")).POST(
        request(init?.path ?? "/api/staff/import", {
          method: "POST",
          headers: init?.headers,
          body: form({
            intent: "confirm",
            csv: `email,name,role\n${addedEmailPrefix}${crypto.randomUUID()}@example.test,Imported by the harness,staff`,
            ...fields,
          }),
        }),
      ),
  },
];

/**
 * Routes with no session at all, where the token is the only tenant input (spec
 * 01). There's no identity to refuse: what's left to prove is that nothing else
 * in the request can choose a tenant, in "public routes" below.
 */
type PublicRoute = {
  name: string;
  /** The token of restaurant A's or B's seeded page. */
  tokenOf: (restaurant: "a" | "b") => string;
  call: (
    token: string,
    init?: { query?: string; headers?: Record<string, string> },
  ) => Promise<Response>;
};

const publicRoutes: PublicRoute[] = [
  {
    name: "GET /m/[menuToken]",
    tokenOf: (restaurant) => `dev-menu-restaurant-${restaurant}`,
    call: async (menuToken, init) =>
      (await import("@/app/m/[menuToken]/route")).GET(
        request(`/m/${menuToken}${init?.query ?? ""}`, { headers: init?.headers }),
        { params: Promise.resolve({ menuToken }) },
      ),
  },
  {
    name: "GET /t/[qrToken]",
    tokenOf: fixtureTableToken,
    call: async (qrToken, init) =>
      (await import("@/app/t/[qrToken]/route")).GET(
        request(`/t/${qrToken}${init?.query ?? ""}`, { headers: init?.headers }),
        { params: Promise.resolve({ qrToken }) },
      ),
  },
  {
    name: "GET /b/[manageToken]",
    tokenOf: fixtureManageToken,
    call: async (manageToken, init) =>
      (await import("@/app/b/[manageToken]/route")).GET(
        request(`/b/${manageToken}${init?.query ?? ""}`, { headers: init?.headers }),
        { params: Promise.resolve({ manageToken }) },
      ),
  },
  {
    // A page, not a handler, so it goes through what the page renders.
    name: "PAGE /r/[slug]/book",
    tokenOf: (restaurant) => `restaurant-${restaurant}`,
    call: async (slug, init) => {
      const { default: Page } = await import("@/app/r/[slug]/book/page");
      const searchParams = Object.fromEntries(new URLSearchParams(init?.query));
      return new Response(
        renderToStaticMarkup(
          await Page({
            params: Promise.resolve({ slug }),
            searchParams: Promise.resolve(searchParams),
          }),
        ),
      );
    },
  },
];

/** The one public write. It takes its slug like the pages, and is tested below them. */
const guestConfirm = "POST /api/r/[slug]/book";

/** The other: a guest's cancel, by their manage token and nothing else. */
const guestCancel = "POST /b/[manageToken]";

/**
 * A table page's writes (spec 06): a scan and an order, by the table's QR token
 * and nothing else. Tested in "the table page's ordering" below.
 */
const tableScan = "POST /api/t/[qrToken]/session";
const tableOrder = "POST /api/t/[qrToken]/orders";
const tableTracker = "GET /api/t/[qrToken]/tracker";
const tableWaiter = "POST /api/t/[qrToken]/waiter";

const callWaiter = async (
  qrToken: string,
  init?: { query?: string; headers?: Record<string, string> },
) =>
  (await import("@/app/api/t/[qrToken]/waiter/route")).POST(
    request(`/api/t/${qrToken}/waiter${init?.query ?? ""}`, { method: "POST", headers: init?.headers }),
    { params: Promise.resolve({ qrToken }) },
  );

const getTracker = async (
  qrToken: string,
  init?: { query?: string; headers?: Record<string, string> },
) =>
  (await import("@/app/api/t/[qrToken]/tracker/route")).GET(
    request(`/api/t/${qrToken}/tracker${init?.query ?? ""}`, { headers: init?.headers }),
    { params: Promise.resolve({ qrToken }) },
  );

/**
 * The kitchen board's poll (#71): no id, owners and staff alike, so neither
 * `routes` nor the owner-only `sessionRoutes`. Tested in "the kitchen" below.
 */
const kitchenChanges = "GET /api/kitchen/changes";
/** The floor's poll (#86): no id, owners and staff alike. Tested in "the floor" below. */
const floorPoll = "GET /api/floor/live";

const postScan = async (
  qrToken: string,
  init?: { query?: string; headers?: Record<string, string>; body?: URLSearchParams },
) =>
  (await import("@/app/api/t/[qrToken]/session/route")).POST(
    request(`/api/t/${qrToken}/session${init?.query ?? ""}`, {
      method: "POST",
      headers: init?.headers,
      body: init?.body,
    }),
    { params: Promise.resolve({ qrToken }) },
  );

/**
 * An order of one dish, as the page sends it with the price it shows: an
 * `orderingRestaurant`'s stew. The fixtures' prices move with the routes tested
 * here, so a refusal for the price is answered as the guest would (#96): shown
 * the price now, they place it again.
 */
const postOrder = async (
  qrToken: string,
  fields: Record<string, string>,
  init?: { query?: string; headers?: Record<string, string> },
) => {
  const send = async (seen: string) =>
    (await import("@/app/api/t/[qrToken]/orders/route")).POST(
      request(`/api/t/${qrToken}/orders${init?.query ?? ""}`, {
        method: "POST",
        headers: init?.headers,
        body: new URLSearchParams({ seen, ...fields }),
      }),
      { params: Promise.resolve({ qrToken }) },
    );
  const first = await send("$8.00 · ZiG 210");
  const refused = first.status === 409 && (await first.clone().json());
  return refused && refused.code === "price_changed" ? send(refused.lines[0].seen) : first;
};

/**
 * Puts the fixture restaurants' orders an hour further back, so the tests that
 * order at a fixture table (the tracker's, the kitchen's and the floor's) don't
 * spend each other's order rate limit: 10 per session in any 5 minutes, and
 * they all share the fixture table's open session.
 */
const resetFixtureOrderRate = () =>
  owner.db
    .update(orders)
    .set({ placedAt: sql`${orders.placedAt} - interval '1 hour'` })
    .where(inArray(orders.restaurantId, [fixtures.a.restaurantId, fixtures.b.restaurantId]));

const scannedSession = async (qrToken: string) =>
  (await (await postScan(qrToken)).json()).session as string;

const postCancel = async (
  manageToken: string,
  init?: { query?: string; headers?: Record<string, string>; body?: FormData },
) =>
  (await import("@/app/b/[manageToken]/route")).POST(
    request(`/b/${manageToken}${init?.query ?? ""}`, {
      method: "POST",
      headers: init?.headers,
      body: init?.body,
    }),
    { params: Promise.resolve({ manageToken }) },
  );

/** What a guest's browser posts, for a time that's free tomorrow at any hour of today. */
const guestForm = (extra: Record<string, string> = {}) => {
  const body = new FormData();
  const fields = {
    party: "2",
    date: addDays(localToday(new Date(), "Africa/Harare"), 1),
    time: "19:00",
    name: "Harness guest",
    phone: "0771234567",
    consent: "on",
    ...extra,
  };
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  return body;
};

const postBooking = async (
  slug: string,
  init?: { query?: string; headers?: Record<string, string>; body?: FormData },
) =>
  (await import("@/app/api/r/[slug]/book/route")).POST(
    request(`/api/r/${slug}/book${init?.query ?? ""}`, {
      method: "POST",
      headers: init?.headers,
      body: init?.body ?? guestForm(),
    }),
    { params: Promise.resolve({ slug }) },
  );

type AdminRoute = {
  name: string;
  call: (restaurantId: string) => Promise<Response>;
  /** What the route needs in a restaurant before the admin can get through. */
  prepare?: (restaurantId: string) => Promise<void>;
};

/** The restaurant's owner, if it has one: who the owner card's invite is for. */
const ownerOf = async (restaurantId: string) => {
  const [row] = await owner.db
    .select({ id: staff.id })
    .from(staff)
    .where(and(eq(staff.restaurantId, restaurantId), eq(staff.kind, "staff"), eq(staff.role, "owner")))
    .limit(1);
  return row?.id ?? crypto.randomUUID();
};

const HARNESS_SLUG_PREFIX = "harness-";

const adminRoutes: AdminRoute[] = [
  {
    name: "POST /api/admin/restaurants",
    call: async () =>
      (await import("@/app/api/admin/restaurants/route")).POST(
        request("/api/admin/restaurants", {
          method: "POST",
          body: form({
            name: "Created by the harness",
            slug: `${HARNESS_SLUG_PREFIX}${crypto.randomUUID()}`,
            currencyMode: "usd_only",
          }),
        }),
      ),
  },
  {
    name: "POST /api/admin/restaurants/[restaurantId]/owner",
    call: async (restaurantId) =>
      (await import("@/app/api/admin/restaurants/[restaurantId]/owner/route")).POST(
        request(`/api/admin/restaurants/${restaurantId}/owner`, {
          method: "POST",
          body: form({
            email: `${crypto.randomUUID()}@example.test`,
            displayName: "Owner by the harness",
          }),
        }),
        { params: Promise.resolve({ restaurantId }) },
      ),
  },
  {
    name: "POST /api/admin/restaurants/[restaurantId]/invite",
    call: async (restaurantId) =>
      (await import("@/app/api/admin/restaurants/[restaurantId]/invite/route")).POST(
        request(`/api/admin/restaurants/${restaurantId}/invite`, {
          method: "POST",
          body: form({ staffId: await ownerOf(restaurantId) }),
        }),
        { params: Promise.resolve({ restaurantId }) },
      ),
    prepare: async (restaurantId) => {
      const id = crypto.randomUUID();
      await owner.db.insert(staff).values({
        id,
        restaurantId,
        email: `${id}@example.test`,
        displayName: "Owner by the harness",
        role: "owner",
      });
    },
  },
  {
    name: "POST /api/admin/restaurants/[restaurantId]/qr-codes-printed",
    call: async (restaurantId) =>
      (
        await import("@/app/api/admin/restaurants/[restaurantId]/qr-codes-printed/route")
      ).POST(
        request(`/api/admin/restaurants/${restaurantId}/qr-codes-printed`, {
          method: "POST",
          body: form({ printed: "true" }),
        }),
        { params: Promise.resolve({ restaurantId }) },
      ),
  },
  {
    // No restaurant id in it: the id the harness passes goes nowhere.
    name: "POST /api/admin/restaurants/import",
    call: async () =>
      (await import("@/app/api/admin/restaurants/import/route")).POST(
        request("/api/admin/restaurants/import", {
          method: "POST",
          body: form({
            intent: "confirm",
            csv:
              "restaurant_name,slug,owner_email,owner_name\n" +
              `Imported by the harness,${HARNESS_SLUG_PREFIX}${crypto.randomUUID()},${crypto.randomUUID()}@example.test,Owner by the harness`,
          }),
        }),
      ),
  },
  {
    name: "POST /api/admin/restaurants/[restaurantId]/sample-data",
    call: async (restaurantId) =>
      (await import("@/app/api/admin/restaurants/[restaurantId]/sample-data/route")).POST(
        request(`/api/admin/restaurants/${restaurantId}/sample-data`, {
          method: "POST",
          body: form({ contactPhone: "0771234567" }),
        }),
        { params: Promise.resolve({ restaurantId }) },
      ),
  },
  {
    name: "POST /api/admin/restaurants/[restaurantId]/enter",
    call: async (restaurantId) =>
      (await import("@/app/api/admin/restaurants/[restaurantId]/enter/route")).POST(
        request(`/api/admin/restaurants/${restaurantId}/enter`, { method: "POST" }),
        { params: Promise.resolve({ restaurantId }) },
      ),
  },
  {
    name: "POST /api/admin/leave",
    call: async () =>
      (await import("@/app/api/admin/leave/route")).POST(),
  },
];

const [enterRoute, leaveRoute] = adminRoutes.slice(-2);

/** Holds no tenant data: tested in src/app/api/dev/identity/route.int.test.ts. */
const outsideTheHarness = [
  "POST /api/dev/identity",
  // Sign-in itself, before any tenant: src/lib/auth/auth.int.test.ts.
  "GET /api/auth/[audience]/[...all]",
  "POST /api/auth/[audience]/[...all]",
  // The scheduled job (S-35): no session at all, only CRON_SECRET, and it takes
  // no input that could name a tenant: src/app/api/cron/tick/route.test.ts.
  "GET /api/cron/tick",
  // Meta's webhook (spec 05, #48): no session, only Meta's signature, and a
  // status names a message id, never a tenant: src/app/api/webhooks/whatsapp/route.test.ts
  // and src/lib/whatsapp/delivery-status.int.test.ts.
  "GET /api/webhooks/whatsapp",
  "POST /api/webhooks/whatsapp",
  // An import's template (S-43): the same fixed text for everyone, no session and
  // no tenant: src/app/api/csv-templates/[kind]/route.test.ts.
  "GET /api/csv-templates/[kind]",
  // The staff 404 (#116): reads no param, shows nothing: src/lib/auth/auth.int.test.ts.
  "PAGE /dashboard/[...unknown]",
];

const [aOwner, aStaff, bOwner, bStaff] = devIdentities;
const restaurantAIdentities = [aOwner, aStaff];

const owner = openOwnerDatabase();

// The harness writes, so it writes to rows of its own and leaves the seed alone.
const fixtures = {
  a: {
    staffId: crypto.randomUUID(),
    categoryId: crypto.randomUUID(),
    spareCategoryId: crypto.randomUUID(),
    itemId: crypto.randomUUID(),
    specialId: crypto.randomUUID(),
    tableId: crypto.randomUUID(),
    regeneratedTableId: crypto.randomUUID(),
    periodId: crypto.randomUUID(),
    restaurantId: aOwner.restaurantId,
  },
  b: {
    staffId: crypto.randomUUID(),
    categoryId: crypto.randomUUID(),
    spareCategoryId: crypto.randomUUID(),
    itemId: crypto.randomUUID(),
    specialId: crypto.randomUUID(),
    tableId: crypto.randomUUID(),
    regeneratedTableId: crypto.randomUUID(),
    periodId: crypto.randomUUID(),
    restaurantId: bOwner.restaurantId,
  },
};
const fixtureName = "Harness fixture";
/** The menu fixtures before any route touched them. */
const pristine = {} as Record<"a" | "b", Awaited<ReturnType<typeof menuFixtureState>>>;
const emailOf = (key: string) => `${key}@dev.example.test`;

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", testDatabaseSettings().connectionString);
  vi.stubEnv("DEV_AUTH_BYPASS", "");
  const services = installFakeServices();
  for (const { key } of devIdentities) {
    session.signedIn.set(key, await signIn(services, "staff", emailOf(key)));
  }
  session.signedIn.set(
    devPlatformAdmin.key,
    await signIn(services, "admin", devPlatformAdmin.email),
  );
  await owner.db.insert(staff).values(
    Object.values(fixtures).map(({ staffId, restaurantId }) => ({
      id: staffId,
      restaurantId,
      email: `${staffId}@example.test`,
      displayName: fixtureName,
    })),
  );
  await owner.db.insert(categories).values(
    Object.values(fixtures).flatMap(({ categoryId, spareCategoryId, restaurantId }) =>
      [categoryId, spareCategoryId].map((id) => ({
        id,
        restaurantId,
        name: fixtureName,
      })),
    ),
  );
  await owner.db.insert(menuItems).values(
    Object.values(fixtures).map(({ itemId, categoryId, restaurantId }) => ({
      id: itemId,
      restaurantId,
      categoryId,
      name: fixtureName,
      priceUsd: "8.50",
      photoKey: fixturePhoto,
    })),
  );
  await owner.db.insert(specials).values(
    Object.values(fixtures).map(({ specialId, itemId, restaurantId }) => ({
      id: specialId,
      restaurantId,
      menuItemId: itemId,
      title: fixtureName,
      specialPriceUsd: "6",
      startsAt: new Date("2020-01-01T00:00:00Z"),
      endsAt: new Date("2020-01-02T00:00:00Z"),
    })),
  );
  pristine.a = await menuFixtureState(fixtures.a);
  pristine.b = await menuFixtureState(fixtures.b);
  await owner.db.insert(diningTables).values(
    (["a", "b"] as const).map((key) => ({
      id: fixtures[key].tableId,
      restaurantId: fixtures[key].restaurantId,
      label: fixtureName,
      capacity: 2,
      qrToken: fixtureTableToken(key),
    })),
  );
  // The edit route is aimed at a period of each restaurant's. Sunday, so none of the
  // others the harness adds (Tuesday, Thursday) can overlap it.
  await owner.db.insert(servicePeriods).values(
    (["a", "b"] as const).map((key) => ({
      id: fixtures[key].periodId,
      restaurantId: fixtures[key].restaurantId,
      name: fixtureName,
      weekday: 0,
      opensAt: "12:00",
      lastBookingAt: "12:30",
      closesAt: "13:00",
    })),
  );
  // The regenerate route changes its table's token, so it gets tables of its own.
  await owner.db.insert(diningTables).values(
    (["a", "b"] as const).map((key) => ({
      id: fixtures[key].regeneratedTableId,
      restaurantId: fixtures[key].restaurantId,
      label: regeneratedLabel,
      capacity: 2,
      qrToken: regeneratedToken(key),
    })),
  );
  // The manage page is aimed at a booking of each restaurant's, far ahead of the
  // day list's today and clear of any cutoff.
  await owner.db.insert(bookings).values(
    (["a", "b"] as const).map((key) => ({
      ...aBooking(
        fixtures[key].restaurantId,
        fixtures[key].tableId,
        "2031-03-04T10:00:00Z",
        "2031-03-04T11:00:00Z",
      ),
      manageToken: fixtureManageToken(key),
    })),
  );
});

afterEach(async () => {
  await owner.db
    .update(staff)
    .set({ displayName: fixtureName, role: "staff", active: true })
    .where(eq(staff.id, fixtures.a.staffId));
  // "Send invite again" is limited per hour, and the harness calls it often.
  await owner.db.delete(staffInvites).where(eq(staffInvites.staffId, fixtures.a.staffId));
  await resetMenuFixtures();
});

afterAll(async () => {
  // Sessions and orders on the harness's own tables, and on the tables it
  // planted (the close routes open sessions there), before those and the staff
  // who closed them go.
  const harnessTables = [fixtures.a.tableId, fixtures.b.tableId, ...planted.map(({ id }) => id)];
  const harnessSessions = owner.db
    .select({ id: tableSessions.id })
    .from(tableSessions)
    .where(inArray(tableSessions.tableId, harnessTables));
  const harnessOrders = owner.db
    .select({ id: orders.id })
    .from(orders)
    .where(inArray(orders.sessionId, harnessSessions));
  await owner.db.delete(orderItems).where(inArray(orderItems.orderId, harnessOrders));
  await owner.db.delete(orders).where(inArray(orders.sessionId, harnessSessions));
  await owner.db.delete(tableSessions).where(inArray(tableSessions.tableId, harnessTables));
  await owner.db
    .delete(bookings)
    .where(inArray(bookings.manageToken, [fixtureManageToken("a"), fixtureManageToken("b")]));
  for (const { staffId } of Object.values(fixtures)) {
    await owner.db.delete(staff).where(eq(staff.id, staffId));
  }
  await owner.db.delete(exchangeRates).where(eq(exchangeRates.usdToZig, harnessRate));
  await owner.db
    .delete(specials)
    .where(inArray(specials.title, [harnessSpecial, fixtureName]));
  await owner.db
    .delete(menuItems)
    .where(
      or(
        inArray(menuItems.name, [harnessItem, harnessBundle, fixtureName]),
        like(menuItems.name, `${importedItemPrefix}%`),
      ),
    );
  await owner.db.delete(bookings).where(like(bookings.guestName, `${plantedBookingPrefix}%`));
  // Walk-ins and bookings made on the tables the harness planted, before those go.
  if (planted.length > 0) {
    await owner.db.delete(bookings).where(inArray(bookings.tableId, planted.map(({ id }) => id)));
  }
  await owner.db
    .delete(diningTables)
    .where(
      or(
        eq(diningTables.label, fixtureName),
        eq(diningTables.label, regeneratedLabel),
        like(diningTables.label, `${harnessTablePrefix}%`),
        like(diningTables.label, `${plantedPrefix}%`),
      ),
    );
  await owner.db
    .delete(servicePeriods)
    .where(
      or(
        eq(servicePeriods.name, fixtureName),
        like(servicePeriods.name, `${plantedPeriodPrefix}%`),
        like(servicePeriods.name, `${addedPeriodPrefix}%`),
      ),
    );
  await owner.db
    .delete(closures)
    .where(inArray(closures.reason, [plantedClosureReason, addedClosureReason]));
  await owner.db
    .delete(categories)
    .where(inArray(categories.name, [fixtureName, harnessCategory]));
  // Restaurants created here stay behind: one with an owner can't lose it (S-26).
  await owner.db.delete(staff).where(like(staff.email, `${addedEmailPrefix}%`));
  await owner.db.delete(staff).where(like(staff.email, `${plantedColleaguePrefix}%`));
  await owner.db.delete(staffAuthUser).where(
    inArray(
      staffAuthUser.email,
      devIdentities.map(({ key }) => emailOf(key)),
    ),
  );
  await owner.db
    .delete(adminAuthUser)
    .where(eq(adminAuthUser.email, devPlatformAdmin.email));
  await owner.pool.end();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/**
 * Puts the menu fixtures back as they were: the routes rename, archive, reprice
 * and mark them sold out, change their photo, and add and switch promotions and bundles.
 */
async function resetMenuFixtures() {
  const all = Object.values(fixtures);
  await owner.db.delete(specials).where(eq(specials.title, harnessSpecial));
  await owner.db.delete(menuItems).where(eq(menuItems.name, harnessBundle));
  await owner.db
    .update(specials)
    .set({ active: true })
    .where(inArray(specials.id, all.map((f) => f.specialId)));
  await owner.db
    .update(categories)
    .set({ name: fixtureName, archivedAt: null, sortOrder: 0 })
    .where(inArray(categories.id, all.flatMap((f) => [f.categoryId, f.spareCategoryId])));
  await owner.db
    .update(menuItems)
    .set({
      name: fixtureName,
      archivedAt: null,
      priceUsd: "8.50",
      priceZig: null,
      available: true,
      photoKey: fixturePhoto,
    })
    .where(inArray(menuItems.id, all.map((f) => f.itemId)));
  for (const { itemId, categoryId } of all) {
    await owner.db.update(menuItems).set({ categoryId }).where(eq(menuItems.id, itemId));
  }
}

/** What the menu routes would change in a fixture's restaurant. */
const menuFixtureState = async ({ categoryId, spareCategoryId, itemId }: Target) => {
  const promotions = await owner.db
    .select({ id: specials.id, title: specials.title, active: specials.active })
    .from(specials)
    .where(eq(specials.menuItemId, itemId));
  const rows = await owner.db
    .select({ id: categories.id, name: categories.name, archivedAt: categories.archivedAt, sortOrder: categories.sortOrder })
    .from(categories)
    .where(inArray(categories.id, [categoryId, spareCategoryId]));
  const [item] = await owner.db
    .select({
      name: menuItems.name,
      categoryId: menuItems.categoryId,
      archivedAt: menuItems.archivedAt,
      priceUsd: menuItems.priceUsd,
      priceZig: menuItems.priceZig,
      available: menuItems.available,
      photoKey: menuItems.photoKey,
    })
    .from(menuItems)
    .where(eq(menuItems.id, itemId));
  // Bundles the bundle route would add to the fixture's categories.
  const bundles = await owner.db
    .select({ id: menuItems.id })
    .from(menuItems)
    .where(
      and(
        inArray(menuItems.categoryId, [categoryId, spareCategoryId]),
        eq(menuItems.visibility, "special_only"),
      ),
    );
  return {
    bundles,
    categories: rows.sort((x, y) => x.id.localeCompare(y.id)),
    item,
    specials: promotions.sort((x, y) => x.id.localeCompare(y.id)),
  };
};

const displayName = async (staffId: string) => {
  const [row] = await owner.db
    .select({ displayName: staff.displayName })
    .from(staff)
    .where(eq(staff.id, staffId));
  return row.displayName;
};

const harnessRestaurants = () =>
  owner.db
    .select({ id: restaurants.id })
    .from(restaurants)
    .where(like(restaurants.slug, `${HARNESS_SLUG_PREFIX}%`));

const staffCount = async (restaurantId: string) =>
  (
    await owner.db
      .select({ id: staff.id })
      .from(staff)
      .where(eq(staff.restaurantId, restaurantId))
  ).length;

/** A restaurant with nobody in it yet: the state the admin routes work on. */
const emptyRestaurant = async () => {
  const id = crypto.randomUUID();
  await owner.db.insert(restaurants).values({
    id,
    name: "Harness restaurant",
    slug: `${HARNESS_SLUG_PREFIX}${id}`,
    menuToken: `harness-${id}`,
    currencyMode: "usd_only",
  });
  return id;
};

/** What the staff management routes would change. */
const standing = async (staffId: string) => {
  const [row] = await owner.db
    .select({ role: staff.role, active: staff.active })
    .from(staff)
    .where(eq(staff.id, staffId));
  return row;
};
const untouched = { role: "staff", active: true };

const restaurantRow = async (restaurantId: string) => {
  const [row] = await owner.db
    .select()
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId));
  return row;
};

/** What the menu routes would change, in any restaurant. */
const harnessItems = (restaurantId: string) =>
  owner.db
    .select({ id: menuItems.id })
    .from(menuItems)
    .where(
      and(eq(menuItems.restaurantId, restaurantId), eq(menuItems.name, harnessItem)),
    );

const harnessCategories = (restaurantId: string) =>
  owner.db
    .select({ id: categories.id })
    .from(categories)
    .where(
      and(
        eq(categories.restaurantId, restaurantId),
        eq(categories.name, harnessCategory),
      ),
    );

/** The rates the exchange rate route would add, in any restaurant. */
const harnessRates = (restaurantId: string) =>
  owner.db
    .select({ id: exchangeRates.id })
    .from(exchangeRates)
    .where(
      and(
        eq(exchangeRates.restaurantId, restaurantId),
        eq(exchangeRates.usdToZig, harnessRate),
      ),
    );

const photoOf = async (itemId: string) =>
  (await owner.db.select().from(menuItems).where(eq(menuItems.id, itemId)))[0].photoKey;

/** What the table routes would change in a restaurant, apart from the table they're aimed at. */
const tableStanding = async (tableId: string) => {
  const [row] = await owner.db
    .select({
      label: diningTables.label,
      capacity: diningTables.capacity,
      bookable: diningTables.bookable,
      sortOrder: diningTables.sortOrder,
      archivedAt: diningTables.archivedAt,
    })
    .from(diningTables)
    .where(eq(diningTables.id, tableId));
  return row;
};
/** Whether the tables planted since `mark` in a restaurant are all still live. */
const unarchived = async (restaurantId: string, mark: number) =>
  (
    await Promise.all(
      planted
        .slice(mark)
        .filter((table) => table.restaurantId === restaurantId)
        .map(({ id }) => tableStanding(id)),
    )
  ).every((row) => row.archivedAt === null);

/** What the booking routes would change in a restaurant. */
const periodStanding = async (periodId: string) => {
  const [row] = await owner.db
    .select()
    .from(servicePeriods)
    .where(eq(servicePeriods.id, periodId));
  return row;
};
const bookingSettingsOf = async (restaurantId: string) => {
  const [row] = await owner.db
    .select()
    .from(bookingSettings)
    .where(eq(bookingSettings.restaurantId, restaurantId));
  return row;
};
const periodsNamed = (restaurantId: string, prefix: string) =>
  owner.db
    .select({ id: servicePeriods.id })
    .from(servicePeriods)
    .where(
      and(eq(servicePeriods.restaurantId, restaurantId), like(servicePeriods.name, `${prefix}%`)),
    );
/** Whether the periods planted since `mark` in a restaurant are all still there. */
const unremoved = async (restaurantId: string, mark: number) =>
  (
    await Promise.all(
      plantedPeriods
        .slice(mark)
        .filter((period) => period.restaurantId === restaurantId)
        .map(({ id }) => periodStanding(id)),
    )
  ).every((row) => row !== undefined);

/** Whether the bookings planted since `mark` in a restaurant are all as they were planted. */
const bookingsAsPlanted = async (restaurantId: string, mark: number) => {
  const rows = await Promise.all(
    plantedBookings
      .slice(mark)
      .filter((booking) => booking.restaurantId === restaurantId)
      .map(async ({ id, status }) => {
        const [row] = await owner.db.select().from(bookings).where(eq(bookings.id, id));
        return row.status === status && row.cancelledBy === null;
      }),
  );
  return rows.every(Boolean);
};

const harnessTables = (restaurantId: string) =>
  owner.db
    .select({ id: diningTables.id })
    .from(diningTables)
    .where(
      and(
        eq(diningTables.restaurantId, restaurantId),
        like(diningTables.label, `${harnessTablePrefix}%`),
      ),
    );

const addedStaff = () =>
  owner.db
    .select({ restaurantId: staff.restaurantId, displayName: staff.displayName })
    .from(staff)
    .where(like(staff.email, `${addedEmailPrefix}%`));

const each = (identities: typeof restaurantAIdentities) =>
  routes.flatMap((route) =>
    identities.map((identity) => [route.name, identity.key, route, identity] as const),
  );

describe("cross-tenant access", () => {
  it.each(each(restaurantAIdentities))(
    "%s: %s gets a 404 or 403 on restaurant B's resource and changes nothing",
    async (_name, key, route) => {
      session.identity = key;
      const itemsInA = (await harnessItems(fixtures.a.restaurantId)).length;
      const stored = storage.calls;
      const bTable = await tableStanding(fixtures.b.tableId);
      const bPeriod = await periodStanding(fixtures.b.periodId);
      const mark = planted.length;
      const periodMark = plantedPeriods.length;
      const bookingMark = plantedBookings.length;
      const closureMark = plantedClosures.length;
      const closuresInB = (await closuresIn(fixtures.b.restaurantId, addedClosureReason)).length;
      const kitchenMark = plantedKitchenItems.length;
      const sessionMark = plantedSessions.length;
      const closedSessionMark = plantedClosedSessions.length;
      const colleagueMark = plantedColleagues.length;

      const status = await statusOf(() => route.call(fixtures.b));

      expect([403, 404]).toContain(status);
      expect(storage.calls).toBe(stored);
      expect(await photoOf(fixtures.b.itemId)).toBe(fixturePhoto);
      expect(await displayName(fixtures.b.staffId)).toBe(fixtureName);
      expect(await standing(fixtures.b.staffId)).toEqual(untouched);
      expect(await harnessItems(fixtures.b.restaurantId)).toEqual([]);
      expect(await harnessItems(fixtures.a.restaurantId)).toHaveLength(itemsInA);
      expect(await menuFixtureState(fixtures.b)).toEqual(pristine.b);
      expect(await tableStanding(fixtures.b.tableId)).toEqual(bTable);
      expect(await unarchived(fixtures.b.restaurantId, mark)).toBe(true);
      expect(await periodStanding(fixtures.b.periodId)).toEqual(bPeriod);
      expect(await unremoved(fixtures.b.restaurantId, periodMark)).toBe(true);
      expect(await bookingsAsPlanted(fixtures.b.restaurantId, bookingMark)).toBe(true);
      expect(await closuresUnremoved(fixtures.b.restaurantId, closureMark)).toBe(true);
      expect(await closuresIn(fixtures.b.restaurantId, addedClosureReason)).toHaveLength(closuresInB);
      expect(await kitchenItemsAsPlanted(fixtures.b.restaurantId, kitchenMark)).toBe(true);
      expect(await sessionsStillOpen(fixtures.b.restaurantId, sessionMark)).toBe(true);
      expect(await sessionsStillClosed(fixtures.b.restaurantId, closedSessionMark)).toBe(true);
      expect(await colleaguesAsPlanted(fixtures.b.restaurantId, colleagueMark)).toBe(true);
    },
  );

  it.each(routes.map((route) => [route.name, route] as const))(
    "%s: the same call reaches restaurant A's resource, so the refusals above mean something",
    async (_name, route) => {
      session.identity = aOwner.key;
      expect(await statusOf(() => route.call(fixtures.a))).toBeLessThan(400);
    },
  );

  it("works both ways: B can't reach A", async () => {
    for (const identity of [bOwner, bStaff]) {
      session.identity = identity.key;
      for (const route of routes) {
        expect([403, 404]).toContain(
          await statusOf(() => route.call(fixtures.a)),
        );
      }
    }
  });
});

describe("regenerating a table's token", () => {
  const [regenerate] = routes.filter((route) => route.name.endsWith("/regenerate"));
  const tokenOf = async (tableId: string) => {
    const [row] = await owner.db
      .select({ qrToken: diningTables.qrToken, rotatedAt: diningTables.tokenRotatedAt })
      .from(diningTables)
      .where(eq(diningTables.id, tableId));
    return row;
  };

  it("leaves another restaurant's token alone, whoever asks", async () => {
    const theirs = await tokenOf(fixtures.b.regeneratedTableId);
    for (const identity of [aOwner, aStaff]) {
      session.identity = identity.key;
      await statusOf(() => regenerate.call(fixtures.b));
    }
    expect(await tokenOf(fixtures.b.regeneratedTableId)).toEqual(theirs);
    expect(theirs.qrToken).toBe(regeneratedToken("b"));
  });

  it("leaves the token alone for a staff context in its own restaurant", async () => {
    session.identity = aStaff.key;
    const before = await tokenOf(fixtures.a.regeneratedTableId);

    expect(await statusOf(() => regenerate.call(fixtures.a))).toBe(403);

    expect(await tokenOf(fixtures.a.regeneratedTableId)).toEqual(before);
  });

  it("an owner's regeneration is audited as that owner, without either token", async () => {
    session.identity = aOwner.key;
    const before = await tokenOf(fixtures.a.regeneratedTableId);
    const known = (
      await owner.db.select().from(auditLog).where(eq(auditLog.entityId, fixtures.a.regeneratedTableId))
    ).length;

    expect(await statusOf(() => regenerate.call(fixtures.a))).toBeLessThan(400);

    const entries = await owner.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.entityId, fixtures.a.regeneratedTableId));
    expect(entries).toHaveLength(known + 1);
    expect(entries).toContainEqual(
      expect.objectContaining({ action: "table.regenerate_qr", actorType: "staff" }),
    );
    const after = await tokenOf(fixtures.a.regeneratedTableId);
    expect(after.qrToken).not.toBe(before.qrToken);
    expect(JSON.stringify(entries)).not.toContain(before.qrToken);
    expect(JSON.stringify(entries)).not.toContain(after.qrToken);
  });
});

describe("no session", () => {
  it.each(routes.map((route) => [route.name, route] as const))(
    "%s: is a 401 and changes nothing",
    async (_name, route) => {
      session.identity = "";
      expect(await statusOf(() => route.call(fixtures.a))).toBe(401);
      expect(await displayName(fixtures.a.staffId)).toBe(fixtureName);
    },
  );
});

describe("request input can't choose the tenant", () => {
  it("a restaurant id in the query, headers or body changes nothing", async () => {
    session.identity = aOwner.key;
    const { GET, POST } = await staffRoute();
    const path = `/api/staff/${fixtures.b.staffId}?restaurantId=${fixtures.b.restaurantId}&restaurant_id=${fixtures.b.restaurantId}`;
    const headers = { "x-restaurant-id": fixtures.b.restaurantId };

    expect(
      await statusOf(() =>
        GET(request(path, { headers }), staffParams(fixtures.b)),
      ),
    ).toBe(404);
    expect(
      await statusOf(() =>
        POST(
          request(path, {
            method: "POST",
            headers,
            body: form({
              displayName: "Hijacked",
              restaurantId: fixtures.b.restaurantId,
            }),
          }),
          staffParams(fixtures.b),
        ),
      ),
    ).toBe(404);
    expect(await displayName(fixtures.b.staffId)).toBe(fixtureName);
  });
});

describe("owner-only routes", () => {
  const ownerOnly = routes.filter((route) => route.ownerOnly);

  it("exist, so this suite tests something", () => {
    expect(ownerOnly).not.toEqual([]);
  });

  it.each(ownerOnly.map((route) => [route.name, route] as const))(
    "%s: a staff context gets a 403 in its own restaurant and changes nothing",
    async (_name, route) => {
      session.identity = aStaff.key;
      const items = (await harnessItems(fixtures.a.restaurantId)).length;
      const stored = storage.calls;
      const aTable = await tableStanding(fixtures.a.tableId);
      const aPeriod = await periodStanding(fixtures.a.periodId);
      const mark = planted.length;
      const periodMark = plantedPeriods.length;
      const closureMark = plantedClosures.length;
      const colleagueMark = plantedColleagues.length;

      expect(await statusOf(() => route.call(fixtures.a))).toBe(403);
      expect(storage.calls).toBe(stored);
      expect(await photoOf(fixtures.a.itemId)).toBe(fixturePhoto);
      expect(await displayName(fixtures.a.staffId)).toBe(fixtureName);
      expect(await standing(fixtures.a.staffId)).toEqual(untouched);
      expect(await harnessItems(fixtures.a.restaurantId)).toHaveLength(items);
      expect(await menuFixtureState(fixtures.a)).toEqual(pristine.a);
      expect(await tableStanding(fixtures.a.tableId)).toEqual(aTable);
      expect(await unarchived(fixtures.a.restaurantId, mark)).toBe(true);
      expect(await periodStanding(fixtures.a.periodId)).toEqual(aPeriod);
      expect(await unremoved(fixtures.a.restaurantId, periodMark)).toBe(true);
      expect(await closuresUnremoved(fixtures.a.restaurantId, closureMark)).toBe(true);
      expect(await colleaguesAsPlanted(fixtures.a.restaurantId, colleagueMark)).toBe(true);
    },
  );

  it.each(ownerOnly.map((route) => [route.name, route] as const))(
    "%s: an owner gets through",
    async (_name, route) => {
      session.identity = aOwner.key;
      expect(await statusOf(() => route.call(fixtures.a))).toBeLessThan(400);
    },
  );
});

describe("archiving a table with future bookings", () => {
  const archivePath = (tableId: string) => `/api/tables/${tableId}/archive`;
  const callArchive = async (tableId: string) =>
    (await import("@/app/api/tables/[tableId]/archive/route")).POST(
      request(archivePath(tableId), { method: "POST" }),
      tableParams(tableId),
    );

  const plantedBookings: string[] = [];
  /** A planted table in the restaurant with a future confirmed booking on it. */
  const bookedTable = async (restaurantId: string) => {
    const tableId = await plantTable(restaurantId);
    const row = {
      ...aBooking(
        restaurantId,
        tableId,
        new Date(Date.now() + 24 * 3_600_000).toISOString(),
        new Date(Date.now() + 26 * 3_600_000).toISOString(),
      ),
      guestName: "Harness booked guest",
      guestPhone: "+263779999999",
    };
    await owner.db.insert(bookings).values(row);
    plantedBookings.push(row.manageToken);
    return tableId;
  };
  afterEach(async () => {
    await owner.db.delete(bookings).where(inArray(bookings.manageToken, plantedBookings.splice(0)));
  });

  it("restaurant A's owner gets a 404 on B's booked table: no list, no guest, nothing archived", async () => {
    session.identity = aOwner.key;
    const tableId = await bookedTable(fixtures.b.restaurantId);

    const outcome = await callArchive(tableId).then(
      (response) => ({ status: response.status, body: response.text() }),
      (error: { digest?: string }) => ({ status: Number(/(\d+)$/.exec(String(error.digest))?.[1]), body: Promise.resolve("") }),
    );

    expect(outcome.status).toBe(404);
    const body = await outcome.body;
    expect(body).not.toContain("Harness booked guest");
    expect(body).not.toContain("263779999999");
    expect((await tableStanding(tableId)).archivedAt).toBeNull();
  });

  it("a staff context gets a 403 on its own restaurant's booked table", async () => {
    session.identity = aStaff.key;
    const tableId = await bookedTable(fixtures.a.restaurantId);

    expect(await statusOf(() => callArchive(tableId))).toBe(403);
    expect((await tableStanding(tableId)).archivedAt).toBeNull();
  });

  it("the owner of that restaurant gets the 409 list, and the table stays", async () => {
    session.identity = aOwner.key;
    const tableId = await bookedTable(fixtures.a.restaurantId);

    const response = await callArchive(tableId);

    expect(response.status).toBe(409);
    expect(JSON.stringify(await response.json())).not.toContain("263779999999");
    expect((await tableStanding(tableId)).archivedAt).toBeNull();
  });
});

describe("routes that take no id", () => {
  it.each(sessionRoutes.map((route) => [route.name, route] as const))(
    "%s: a staff context gets a 403 and changes nothing",
    async (_name, route) => {
      session.identity = aStaff.key;
      const before = await restaurantRow(aStaff.restaurantId);
      const added = (await addedStaff()).length;
      const newCategories = (await harnessCategories(aStaff.restaurantId)).length;
      const rates = (await harnessRates(aStaff.restaurantId)).length;
      const newTables = (await harnessTables(aStaff.restaurantId)).length;

      expect(
        await statusOf(() => route.call({ contactPhone: "+263771234567" })),
      ).toBe(403);

      expect(await restaurantRow(aStaff.restaurantId)).toEqual(before);
      expect(await addedStaff()).toHaveLength(added);
      expect(await harnessCategories(aStaff.restaurantId)).toHaveLength(newCategories);
      expect(await harnessRates(aStaff.restaurantId)).toHaveLength(rates);
      expect(await harnessTables(aStaff.restaurantId)).toHaveLength(newTables);
    },
  );

  it.each(sessionRoutes.map((route) => [route.name, route] as const))(
    "%s: an owner gets through",
    async (_name, route) => {
      session.identity = aOwner.key;
      expect(await statusOf(() => route.call())).toBeLessThan(400);
    },
  );

  const smuggled = (restaurantId: string) => ({
    fields: { restaurantId, restaurant_id: restaurantId },
    init: {
      headers: { "x-restaurant-id": restaurantId },
      query: `?restaurantId=${restaurantId}&restaurant_id=${restaurantId}`,
    },
  });

  it("settings go to the session's restaurant, whatever id the request names", async () => {
    session.identity = aOwner.key;
    const { fields, init } = smuggled(fixtures.b.restaurantId);
    const theirs = await restaurantRow(fixtures.b.restaurantId);
    const [route] = sessionRoutes;

    try {
      const response = await route.call(
        { ...fields, contactPhone: "+263770000001" },
        { headers: init.headers, path: `/api/restaurant${init.query}` },
      );

      expect(response.status).toBeLessThan(400);
      expect(await restaurantRow(fixtures.b.restaurantId)).toEqual(theirs);
      expect(await restaurantRow(fixtures.a.restaurantId)).toMatchObject({
        contactPhone: "+263770000001",
      });
    } finally {
      await owner.db
        .update(restaurants)
        .set({ contactPhone: null })
        .where(eq(restaurants.id, fixtures.a.restaurantId));
    }
  });

  it("a new colleague joins the session's restaurant, whatever id the request names", async () => {
    session.identity = aOwner.key;
    const { fields, init } = smuggled(fixtures.b.restaurantId);
    const displayName = `Smuggled ${crypto.randomUUID()}`;

    const response = await sessionRoutes[1].call(
      { ...fields, displayName },
      { headers: init.headers, path: `/api/staff${init.query}` },
    );

    expect(response.status).toBeLessThan(400);
    expect(await addedStaff()).toContainEqual({
      restaurantId: fixtures.a.restaurantId,
      displayName,
    });
  });
});

describe("the menu routes", () => {
  it("a new category joins the session's restaurant, whatever id the request names", async () => {
    session.identity = aOwner.key;
    const before = (await harnessCategories(fixtures.a.restaurantId)).length;
    const id = fixtures.b.restaurantId;

    const response = await sessionRoutes[2].call(
      { restaurantId: id, restaurant_id: id },
      {
        headers: { "x-restaurant-id": id },
        path: `/api/menu/categories?restaurantId=${id}&restaurant_id=${id}`,
      },
    );

    expect(response.status).toBeLessThan(400);
    expect(await harnessCategories(fixtures.b.restaurantId)).toEqual([]);
    expect(await harnessCategories(fixtures.a.restaurantId)).toHaveLength(before + 1);
  });

  it("a new exchange rate is restaurant A's, whatever id the request names", async () => {
    session.identity = aOwner.key;
    const before = (await harnessRates(fixtures.a.restaurantId)).length;
    const id = fixtures.b.restaurantId;

    const response = await sessionRoutes[3].call(
      { restaurantId: id, restaurant_id: id },
      {
        headers: { "x-restaurant-id": id },
        path: `/api/menu/exchange-rate?restaurantId=${id}&restaurant_id=${id}`,
      },
    );

    expect(response.status).toBeLessThan(400);
    expect(await harnessRates(fixtures.b.restaurantId)).toEqual([]);
    expect(await harnessRates(fixtures.a.restaurantId)).toHaveLength(before + 1);
  });

  it.each([
    ["0", "The rate must be above 0, like 26.2."],
    ["-1", "The rate can't be negative. Enter it like 26.2."],
    ["abc", "The rate must be digits only, like 26.2: no currency sign, letters or spaces."],
    ["", "Enter the rate as a number above 0, like 26.2."],
  ])("a rate of %j is a 400 the form can show", async (usdToZig, error) => {
    session.identity = aOwner.key;
    const before = (await harnessRates(fixtures.a.restaurantId)).length;

    const response = await sessionRoutes[3].call({ usdToZig });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    expect(await harnessRates(fixtures.a.restaurantId)).toHaveLength(before);
  });

  it("an item with no category chosen is a 400 the form can show", async () => {
    session.identity = aOwner.key;
    const { POST } = await import("@/app/api/menu/items/route");

    const response = await POST(
      request("/api/menu/items", {
        method: "POST",
        body: form({ name: harnessItem, description: "", priceUsd: "8.50", categoryId: "" }),
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Choose a category." });
  });

  it("a new item joins the session's restaurant, whatever id the request names", async () => {
    session.identity = aOwner.key;
    const before = (await harnessItems(fixtures.a.restaurantId)).length;
    const id = fixtures.b.restaurantId;
    const { POST } = await import("@/app/api/menu/items/route");

    const response = await POST(
      request(`/api/menu/items?restaurantId=${id}`, {
        method: "POST",
        headers: { "x-restaurant-id": id },
        body: form({
          name: harnessItem,
          description: "",
          priceUsd: "8.50",
          categoryId: fixtures.a.categoryId,
          restaurantId: id,
          restaurant_id: id,
        }),
      }),
    );

    expect(response.status).toBeLessThan(400);
    expect(await harnessItems(fixtures.b.restaurantId)).toEqual([]);
    expect(await harnessItems(fixtures.a.restaurantId)).toHaveLength(before + 1);
  });
});

describe("the specials routes", () => {
  const harnessSpecials = (restaurantId: string) =>
    owner.db
      .select({ id: specials.id })
      .from(specials)
      .where(and(eq(specials.restaurantId, restaurantId), eq(specials.title, harnessSpecial)));

  it("a new special is the session's restaurant's, whatever id the request names", async () => {
    session.identity = aOwner.key;
    const id = fixtures.b.restaurantId;
    const { POST } = await import("@/app/api/menu/specials/route");

    const response = await POST(
      request(`/api/menu/specials?restaurantId=${id}`, {
        method: "POST",
        headers: { "x-restaurant-id": id },
        body: form({
          menuItemId: fixtures.a.itemId,
          title: harnessSpecial,
          priceUsd: "6",
          startDate: "2031-01-01",
          restaurantId: id,
          restaurant_id: id,
        }),
      }),
    );

    expect(response.status).toBeLessThan(400);
    expect(await harnessSpecials(fixtures.b.restaurantId)).toEqual([]);
    expect(await harnessSpecials(fixtures.a.restaurantId)).toHaveLength(1);
  });

  it("a second special in the same dates is a 409 that says why", async () => {
    session.identity = aOwner.key;
    const create = routes.find((route) => route.name === "POST /api/menu/specials")!;
    expect(await statusOf(() => create.call(fixtures.a))).toBeLessThan(400);

    const again = await create.call(fixtures.a);

    expect(again.status).toBe(409);
    expect(await harnessSpecials(fixtures.a.restaurantId)).toHaveLength(1);
  });
});

describe("marking an item sold out", () => {
  const availability = async (itemId: string) =>
    (
      await owner.db
        .select({ available: menuItems.available })
        .from(menuItems)
        .where(eq(menuItems.id, itemId))
    )[0].available;

  const route = routes.find((route) => route.name.endsWith("/availability"))!;

  it("a staff member can, in their own restaurant", async () => {
    session.identity = aStaff.key;
    expect(await statusOf(() => route.call(fixtures.a))).toBeLessThan(400);
    expect(await availability(fixtures.a.itemId)).toBe(false);
  });

  it("an owner can, in their own restaurant", async () => {
    session.identity = aOwner.key;
    expect(await statusOf(() => route.call(fixtures.a))).toBeLessThan(400);
    expect(await availability(fixtures.a.itemId)).toBe(false);
  });

  it("a staff member can't do it to another restaurant's item, and it stays on", async () => {
    session.identity = aStaff.key;
    expect(await statusOf(() => route.call(fixtures.b))).toBe(404);
    expect(await availability(fixtures.b.itemId)).toBe(true);
  });

  it("a staff member still gets a 403 on the owner's item routes, and the item stays on", async () => {
    session.identity = aStaff.key;
    const create = routes.find((route) => route.name === "POST /api/menu/items")!;
    const before = (await harnessItems(fixtures.a.restaurantId)).length;

    expect(await statusOf(() => create.call(fixtures.a))).toBe(403);
    expect(await harnessItems(fixtures.a.restaurantId)).toHaveLength(before);
  });
});

describe("the photo route", () => {
  const upload = async (body: FormData) => {
    session.identity = aOwner.key;
    const { POST } = await import("@/app/api/menu/items/[itemId]/photo/route");
    const target = fixtures.a;
    return POST(
      request(`/api/menu/items/${target.itemId}/photo`, { method: "POST", body }),
      itemParams(target),
    );
  };
  const file = (bytes: Uint8Array | string) =>
    new File([bytes as BlobPart], "x.jpg", { type: "image/jpeg" });

  it.each([
    ["no file", async () => form({}), "Choose a photo."],
    [
      "a file that isn't a photo",
      async () => {
        const body = new FormData();
        body.set("photo", file("<svg onload=alert(1)/>"));
        return body;
      },
      "That file couldn't be read as a photo. Try another.",
    ],
  ])("%s is a 400 the form can show", async (_name, makeBody, error) => {
    const stored = storage.calls;
    const response = await upload(await makeBody());

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    expect(storage.calls).toBe(stored);
    expect(await photoOf(fixtures.a.itemId)).toBe(fixturePhoto);
  });

  it("a photo over the limit is a 413 before anything is decoded or stored", async () => {
    const body = new FormData();
    body.set("photo", file(new Uint8Array(4 * 1024 * 1024 + 1)));
    const stored = storage.calls;

    const response = await upload(body);

    expect(response.status).toBe(413);
    expect(storage.calls).toBe(stored);
  });

  it("a restaurant id in the form can't move a photo to another restaurant's item", async () => {
    const body = await photoForm();
    body.set("restaurantId", fixtures.b.restaurantId);
    const stored = storage.calls;

    session.identity = aOwner.key;
    const { POST } = await import("@/app/api/menu/items/[itemId]/photo/route");
    const status = await statusOf(() =>
      POST(
        request(`/api/menu/items/${fixtures.b.itemId}/photo?restaurantId=${fixtures.b.restaurantId}`, {
          method: "POST",
          headers: { "x-restaurant-id": fixtures.b.restaurantId },
          body,
        }),
        itemParams(fixtures.b),
      ),
    );

    expect(status).toBe(404);
    expect(storage.calls).toBe(stored);
    expect(await photoOf(fixtures.b.itemId)).toBe(fixturePhoto);
  });
});

describe("the tables route", () => {
  const addTable = sessionRoutes.find((route) => route.name === "POST /api/tables")!;

  it("a new table joins the session's restaurant, whatever id the request names", async () => {
    session.identity = aOwner.key;
    const before = (await harnessTables(fixtures.a.restaurantId)).length;
    const id = fixtures.b.restaurantId;

    const response = await addTable.call(
      { restaurantId: id, restaurant_id: id },
      {
        headers: { "x-restaurant-id": id },
        path: `/api/tables?restaurantId=${id}&restaurant_id=${id}`,
      },
    );

    expect(response.status).toBeLessThan(400);
    expect(await harnessTables(fixtures.b.restaurantId)).toEqual([]);
    expect(await harnessTables(fixtures.a.restaurantId)).toHaveLength(before + 1);
  });

  it("a new table gets a token of its own, 22 characters of base62", async () => {
    session.identity = aOwner.key;
    const label = `${harnessTablePrefix}${crypto.randomUUID()}`;

    await addTable.call({ label });

    const [table] = await owner.db
      .select({ qrToken: diningTables.qrToken })
      .from(diningTables)
      .where(eq(diningTables.label, label));
    expect(table.qrToken).toMatch(/^[0-9A-Za-z]{22}$/);
  });

  it("an edit with restaurant B's id in the request still can't reach B's table", async () => {
    session.identity = aOwner.key;
    const id = fixtures.b.restaurantId;
    const before = await tableStanding(fixtures.b.tableId);

    const response = await statusOf(async () =>
      (await import("@/app/api/tables/[tableId]/route")).POST(
        request(`/api/tables/${fixtures.b.tableId}?restaurantId=${id}`, {
          method: "POST",
          headers: { "x-restaurant-id": id },
          body: form({ label: "Hijacked", capacity: "9", bookable: "false", restaurantId: id }),
        }),
        tableParams(fixtures.b.tableId),
      ),
    );

    expect(response).toBe(404);
    expect(await tableStanding(fixtures.b.tableId)).toEqual(before);
  });

  it("a label a live table has is a 409 and adds nothing", async () => {
    session.identity = aOwner.key;
    const label = `${harnessTablePrefix}${crypto.randomUUID()}`;
    await addTable.call({ label });
    const before = (await harnessTables(fixtures.a.restaurantId)).length;

    const response = await addTable.call({ label });

    expect(response.status).toBe(409);
    expect(await harnessTables(fixtures.a.restaurantId)).toHaveLength(before);
  });
});

describe("the booking routes", () => {
  const [saveRules, enable, addPeriod, addClosure] = sessionRoutes.slice(
    sessionRoutes.findIndex((route) => route.name === "POST /api/bookings/settings"),
  );
  const smuggledB = () => {
    const id = fixtures.b.restaurantId;
    return {
      fields: { restaurantId: id, restaurant_id: id },
      init: (path: string) => ({
        headers: { "x-restaurant-id": id },
        path: `${path}?restaurantId=${id}&restaurant_id=${id}`,
      }),
    };
  };

  it("the rules go to the session's restaurant, whatever id the request names", async () => {
    session.identity = aOwner.key;
    const { fields, init } = smuggledB();
    const theirs = await bookingSettingsOf(fixtures.b.restaurantId);

    try {
      const response = await saveRules.call(
        { ...fields, sittingMinutes: "100" },
        init("/api/bookings/settings"),
      );

      expect(response.status).toBeLessThan(400);
      expect(await bookingSettingsOf(fixtures.b.restaurantId)).toEqual(theirs);
      expect(await bookingSettingsOf(fixtures.a.restaurantId)).toMatchObject({ sittingMinutes: 100 });
    } finally {
      await saveRules.call();
    }
  });

  it("a staff context can't change the rules", async () => {
    session.identity = aStaff.key;
    const before = await bookingSettingsOf(fixtures.a.restaurantId);

    expect(await statusOf(() => saveRules.call({ sittingMinutes: "61" }))).toBe(403);

    expect(await bookingSettingsOf(fixtures.a.restaurantId)).toEqual(before);
  });

  it("a staff context can't turn booking on, and the owner is refused while the phone is missing", async () => {
    session.identity = aStaff.key;
    expect(await statusOf(() => enable.call({ enabled: "true" }))).toBe(403);
    expect(await bookingSettingsOf(fixtures.a.restaurantId)).toMatchObject({ enabled: false });

    session.identity = aOwner.key;
    const response = await enable.call({ enabled: "true" });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain("contact phone");
    expect(await bookingSettingsOf(fixtures.a.restaurantId)).toMatchObject({ enabled: false });
  });

  it("a new period joins the session's restaurant, whatever id the request names", async () => {
    session.identity = aOwner.key;
    const { fields, init } = smuggledB();
    const name = `${addedPeriodPrefix}${crypto.randomUUID().slice(0, 8)}`;

    const response = await addPeriod.call({ ...fields, name }, init("/api/bookings/periods"));

    expect(response.status).toBeLessThan(400);
    expect(await periodsNamed(fixtures.b.restaurantId, name)).toEqual([]);
    expect(await periodsNamed(fixtures.a.restaurantId, name)).toHaveLength(1);
  });

  it("a staff context adds no period", async () => {
    session.identity = aStaff.key;
    const before = (await periodsNamed(fixtures.a.restaurantId, addedPeriodPrefix)).length;

    expect(await statusOf(() => addPeriod.call())).toBe(403);

    expect(await periodsNamed(fixtures.a.restaurantId, addedPeriodPrefix)).toHaveLength(before);
  });

  it("a new closure joins the session's restaurant, whatever id the request names", async () => {
    session.identity = aOwner.key;
    const { fields, init } = smuggledB();
    const reason = `${addedClosureReason} smuggled`;
    const before = (await closuresIn(fixtures.a.restaurantId, reason)).length;

    const response = await addClosure.call({ ...fields, reason }, init("/api/bookings/closures"));

    expect(response.status).toBeLessThan(400);
    expect(await closuresIn(fixtures.b.restaurantId, reason)).toEqual([]);
    expect(await closuresIn(fixtures.a.restaurantId, reason)).toHaveLength(before + 1);
    await owner.db.delete(closures).where(eq(closures.reason, reason));
  });

  it("a staff context adds no closure", async () => {
    session.identity = aStaff.key;
    const before = (await closuresIn(fixtures.a.restaurantId, addedClosureReason)).length;

    expect(await statusOf(() => addClosure.call())).toBe(403);

    expect(await closuresIn(fixtures.a.restaurantId, addedClosureReason)).toHaveLength(before);
  });

  it("restaurant B's closure can't be removed with B's id in the request either: a 404", async () => {
    session.identity = aOwner.key;
    const id = await plantClosure(fixtures.b.restaurantId);

    const status = await statusOf(async () =>
      (await import("@/app/api/bookings/closures/[closureId]/delete/route")).POST(
        request(`/api/bookings/closures/${id}/delete?restaurantId=${fixtures.b.restaurantId}`, {
          method: "POST",
          headers: { "x-restaurant-id": fixtures.b.restaurantId },
          body: form({ restaurantId: fixtures.b.restaurantId }),
        }),
        closureParams(id),
      ),
    );

    expect(status).toBe(404);
    expect(await closuresUnremoved(fixtures.b.restaurantId, plantedClosures.length - 1)).toBe(true);
  });

  it.each([
    ["a date that isn't one", { startDate: "2026-02-31" }],
    ["the year 0000", { startDate: "0000-01-01" }],
    ["the last date there is", { startDate: "9999-12-31" }],
    ["an end past the limit", { endDate: "9999-12-31" }],
    ["a NUL in the reason", { reason: "a\0b" }],
    ["a reason over 200 characters", { reason: "x".repeat(201) }],
    ["half the times", { endTime: "" }],
    ["no date", { startDate: "" }],
  ])("a crafted closure (%s) is a 400, not an error, and saves nothing", async (_label, fields) => {
    session.identity = aOwner.key;
    const before = (await owner.db.select().from(closures).where(eq(closures.restaurantId, fixtures.a.restaurantId))).length;

    const response = await addClosure.call(fields);

    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/\w/);
    expect((await owner.db.select().from(closures).where(eq(closures.restaurantId, fixtures.a.restaurantId))).length).toBe(before);
  });

  it("a closure over a confirmed booking is a 409 that lists it by name, time and party, never a phone", async () => {
    session.identity = aOwner.key;
    const day = farDate(40);
    const tableId = await plantTable(fixtures.a.restaurantId);
    const phone = "+263779998888";
    await owner.db.insert(bookings).values({
      ...aBooking(fixtures.a.restaurantId, tableId, `${day}T17:00:00Z`, `${day}T18:30:00Z`),
      guestName: `${plantedBookingPrefix}Closure ${crypto.randomUUID()}`,
      guestPhone: phone,
      partySize: 3,
    });

    const response = await addClosure.call({ startDate: day, startTime: "19:00", endTime: "22:00" });

    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.bookings).toHaveLength(1);
    expect(body.bookings[0]).toMatchObject({ partySize: 3, summary: expect.stringContaining("19:00 · Harness booking Closure") });
    expect(JSON.stringify(body)).not.toContain(phone);
    const onThatDay = await owner.db
      .select({ id: closures.id })
      .from(closures)
      .where(and(eq(closures.restaurantId, fixtures.a.restaurantId), eq(closures.startsAt, new Date(`${day}T17:00:00Z`))));
    expect(onThatDay).toEqual([]);
  });

  it("an edit with restaurant B's id in the request still can't reach B's period", async () => {
    session.identity = aOwner.key;
    const id = fixtures.b.restaurantId;
    const before = await periodStanding(fixtures.b.periodId);

    const status = await statusOf(async () =>
      (await import("@/app/api/bookings/periods/[periodId]/route")).POST(
        request(`/api/bookings/periods/${fixtures.b.periodId}?restaurantId=${id}`, {
          method: "POST",
          headers: { "x-restaurant-id": id },
          body: form({
            name: "Hijacked",
            opensAt: "10:00",
            lastBookingAt: "11:00",
            closesAt: "12:00",
            restaurantId: id,
          }),
        }),
        periodParams(fixtures.b.periodId),
      ),
    );

    expect(status).toBe(404);
    expect(await periodStanding(fixtures.b.periodId)).toEqual(before);
  });
});

describe("public routes", () => {
  const eachPublic = publicRoutes.map((route) => [route.name, route] as const);

  it.each(eachPublic)("%s: needs no session", async (_name, route) => {
    session.identity = "";
    expect(await statusOf(() => route.call(route.tokenOf("a")))).toBe(200);
  });

  it.each(eachPublic)("%s: an unknown token is a 404", async (_name, route) => {
    session.identity = "";
    expect(await statusOf(() => route.call("no-such-token"))).toBe(404);
  });

  it.each(eachPublic)(
    "%s: a restaurant id in the query or headers can't stand in for the token",
    async (_name, route) => {
      session.identity = "";
      const id = fixtures.a.restaurantId;

      expect(
        await statusOf(() =>
          route.call("no-such-token", {
            query: `?restaurantId=${id}&restaurant_id=${id}`,
            headers: { "x-restaurant-id": id },
          }),
        ),
      ).toBe(404);
    },
  );

  it.each(eachPublic)(
    "%s: the token decides the tenant, not the query, the headers or a session",
    async (_name, route) => {
      session.identity = aOwner.key;
      const id = fixtures.a.restaurantId;

      const response = await route.call(route.tokenOf("b"), {
        query: `?restaurantId=${id}`,
        headers: { "x-restaurant-id": id },
      });

      const page = await response.text();
      expect(page).toContain("Restaurant B");
      expect(page).not.toContain("Restaurant A");
    },
  );
});

describe("the example routes", () => {
  const byName = (name: string) => routes.find((route) => route.name === name)!;

  it("an owner can rename a colleague", async () => {
    session.identity = aOwner.key;
    await byName("POST /api/staff/[staffId]").call(fixtures.a);
    expect(await displayName(fixtures.a.staffId)).toBe("Renamed by the harness");
  });

  it("any staff member can read a colleague", async () => {
    session.identity = aStaff.key;
    const response = await byName("GET /api/staff/[staffId]").call(fixtures.a);
    expect(await response.json()).toEqual({
      id: fixtures.a.staffId,
      displayName: fixtureName,
      role: "staff",
    });
  });

  it.each(["not-a-uuid", "", "'; drop table staff; --"])(
    "a malformed id is a 404, not an error: %j",
    async (staffId) => {
      session.identity = aOwner.key;
      for (const route of routes) {
        // A blank category isn't a bad id, it's no choice: see the menu routes.
        // Nor is a blank table: on Add booking it means automatic.
        const categoryId = staffId || "not-a-uuid";
        const target = {
          ...fixtures.a,
          staffId,
          categoryId,
          spareCategoryId: `${categoryId}-spare`,
          itemId: categoryId,
          specialId: categoryId,
          tableId: staffId || "not-a-uuid",
          periodId: staffId,
        };
        expect(await statusOf(() => route.call(target))).toBe(404);
      }
    },
  );

  it.each(["", "   ", "x".repeat(201)])(
    "an owner can't set an unusable name: %j",
    async (name) => {
      session.identity = aOwner.key;
      const { POST } = await staffRoute();
      const response = await POST(
        request(`/api/staff/${fixtures.a.staffId}`, {
          method: "POST",
          body: form({ displayName: name }),
        }),
        staffParams(fixtures.a),
      );
      expect(response.status).toBe(400);
      expect(await displayName(fixtures.a.staffId)).toBe(fixtureName);
    },
  );
});

const leave = () => {
  session.identity = devPlatformAdmin.key;
  return leaveRoute.call("");
};

describe("platform-admin routes", () => {
  afterEach(leave);

  const eachStaffIdentity = adminRoutes.flatMap((route) =>
    devIdentities.map(
      (identity) => [route.name, identity.key, route, identity] as const,
    ),
  );

  it.each(eachStaffIdentity)(
    "%s: %s gets a 403 on restaurant B's id and changes nothing",
    async (_name, key, route) => {
      session.identity = key;
      const restaurantsBefore = (await harnessRestaurants()).length;
      const staffBefore = await staffCount(fixtures.b.restaurantId);

      expect(await statusOf(() => route.call(fixtures.b.restaurantId))).toBe(403);

      expect(await harnessRestaurants()).toHaveLength(restaurantsBefore);
      expect(await staffCount(fixtures.b.restaurantId)).toBe(staffBefore);
      expect(
        await owner.db
          .select()
          .from(onboardingChecklist)
          .where(eq(onboardingChecklist.restaurantId, fixtures.b.restaurantId)),
      ).toEqual([]);
    },
  );

  it.each(eachStaffIdentity)(
    "%s: %s gets a 403 on an empty restaurant too, the one thing the route would change",
    async (_name, key, route) => {
      session.identity = key;
      const restaurantId = await emptyRestaurant();

      expect(await statusOf(() => route.call(restaurantId))).toBe(403);

      expect(await staffCount(restaurantId)).toBe(0);
    },
  );

  it.each(adminRoutes.map((route) => [route.name, route] as const))(
    "%s: no identity gets a 401",
    async (_name, route) => {
      session.identity = "nobody";
      expect(
        await statusOf(async () => route.call(await emptyRestaurant())),
      ).toBe(401);
    },
  );

  it.each(adminRoutes.map((route) => [route.name, route] as const))(
    "%s: the platform admin gets through, so the refusals above mean something",
    async (_name, route) => {
      session.identity = devPlatformAdmin.key;
      const restaurantId = await emptyRestaurant();
      await route.prepare?.(restaurantId);
      expect(await statusOf(() => route.call(restaurantId))).toBeLessThan(400);
    },
  );
});

describe("the platform admin on tenant routes", () => {
  it.each(routes.map((route) => [route.name, route] as const))(
    "%s: a 403 until it enters a restaurant, on any restaurant's id",
    async (_name, route) => {
      session.identity = devPlatformAdmin.key;

      for (const fixture of [fixtures.a, fixtures.b]) {
        expect(await statusOf(() => route.call(fixture))).toBe(403);
        expect(await displayName(fixture.staffId)).toBe(fixtureName);
      }
    },
  );

  it.each(sessionRoutes.map((route) => [route.name, route] as const))(
    "%s: a 403 too, with no restaurant in the URL to refuse",
    async (_name, route) => {
      session.identity = devPlatformAdmin.key;
      const restaurantBefore = await restaurantRow(fixtures.a.restaurantId);
      const addedBefore = (await addedStaff()).length;
      const categoriesBefore = (await harnessCategories(fixtures.a.restaurantId)).length;
      const ratesBefore = (await harnessRates(fixtures.a.restaurantId)).length;

      expect(await statusOf(() => route.call())).toBe(403);

      expect(await restaurantRow(fixtures.a.restaurantId)).toEqual(restaurantBefore);
      expect(await addedStaff()).toHaveLength(addedBefore);
      expect(await harnessCategories(fixtures.a.restaurantId)).toHaveLength(categoriesBefore);
      expect(await harnessRates(fixtures.a.restaurantId)).toHaveLength(ratesBefore);
    },
  );
});

describe("a platform admin inside restaurant A", () => {
  const writes = routes.filter((route) => !/^(GET|PAGE) /.test(route.name));

  const inside = async () => {
    session.identity = devPlatformAdmin.key;
    expect(await statusOf(() => enterRoute.call(fixtures.a.restaurantId))).toBeLessThan(400);
  };

  const shadowOfA = async () => {
    const [row] = await owner.db
      .select({ id: staff.id })
      .from(staff)
      .where(
        and(eq(staff.restaurantId, fixtures.a.restaurantId), eq(staff.kind, "platform_admin")),
      );
    return row.id;
  };

  const auditEntries = (restaurantId: string) =>
    owner.db.select().from(auditLog).where(eq(auditLog.restaurantId, restaurantId));

  /** What `call` adds to restaurant A's audit log. */
  const auditedBy = async (call: () => Promise<unknown>) => {
    const known = new Set(
      (await auditEntries(fixtures.a.restaurantId)).map(({ id }) => id),
    );
    await call();
    return (await auditEntries(fixtures.a.restaurantId)).filter(
      ({ id, actorId }) =>
        !known.has(id) && actorId === devPlatformAdmin.platformAdminId,
    );
  };

  beforeEach(inside);
  afterEach(leave);

  it.each(routes.map((route) => [route.name, route] as const))(
    "%s: reaches restaurant A's resource as an owner",
    async (_name, route) => {
      expect(await statusOf(() => route.call(fixtures.a))).toBeLessThan(400);
    },
  );

  it.each(routes.map((route) => [route.name, route] as const))(
    "%s: gets a 404 or 403 on restaurant B's resource and changes nothing",
    async (_name, route) => {
      const colleagueMark = plantedColleagues.length;

      expect([403, 404]).toContain(await statusOf(() => route.call(fixtures.b)));

      expect(await displayName(fixtures.b.staffId)).toBe(fixtureName);
      expect(await standing(fixtures.b.staffId)).toEqual(untouched);
      expect(await colleaguesAsPlanted(fixtures.b.restaurantId, colleagueMark)).toBe(true);
    },
  );

  it.each(writes.map((route) => [route.name, route] as const))(
    "%s: is audited as the platform admin, by platform_admins.id",
    async (_name, route) => {
      const entries = await auditedBy(() => route.call(fixtures.a));

      expect(entries).not.toEqual([]);
      for (const entry of entries) {
        expect(entry).toMatchObject({
          actorType: "platform_admin",
          actorId: devPlatformAdmin.platformAdminId,
        });
      }
    },
  );

  it.each(sessionRoutes.map((route) => [route.name, route] as const))(
    "%s: is audited as the platform admin too",
    async (_name, route) => {
      const entries = await auditedBy(() => route.call());

      expect(entries).not.toEqual([]);
      for (const entry of entries) {
        expect(entry).toMatchObject({
          actorType: "platform_admin",
          actorId: devPlatformAdmin.platformAdminId,
        });
      }
    },
  );

  it("no write is audited under the shadow row: S-29", async () => {
    const shadowId = await shadowOfA();
    for (const route of writes) {
      await route.call(fixtures.a);
      // One route archives what the next one edits.
      await resetMenuFixtures();
    }
    for (const route of sessionRoutes) await route.call();

    const actors = (await auditEntries(fixtures.a.restaurantId)).map(
      ({ actorId }) => actorId,
    );
    expect(actors).not.toContain(shadowId);
  });

  it("no audit entry holds the Wi-Fi password an admin saved", async () => {
    const wifiPassword = `secret-${crypto.randomUUID()}`;
    const [settings] = sessionRoutes;

    const entries = await auditedBy(() => settings.call({ wifiPassword }));

    expect(JSON.stringify(entries)).not.toContain(wifiPassword);
  });

  it("settings go to the entered restaurant, whatever id the request names", async () => {
    const theirs = await restaurantRow(fixtures.b.restaurantId);
    const [settings] = sessionRoutes;

    await settings.call(
      { restaurantId: fixtures.b.restaurantId, restaurant_id: fixtures.b.restaurantId },
      {
        headers: { "x-restaurant-id": fixtures.b.restaurantId },
        path: `/api/restaurant?restaurantId=${fixtures.b.restaurantId}`,
      },
    );

    expect(await restaurantRow(fixtures.b.restaurantId)).toEqual(theirs);
  });

  it("after leaving, the same calls are refused again", async () => {
    await leave();

    for (const route of routes) {
      expect(await statusOf(() => route.call(fixtures.a))).toBe(403);
    }
  });

  describe("the shadow row", () => {
    const eachOwner = routes
      .filter((route) => route.name.includes("[staffId]"))
      .flatMap((route) =>
        [aOwner.key, devPlatformAdmin.key].map(
          (key) => [route.name, key, route] as const,
        ),
      );

    it.each(eachOwner)(
      "%s: to %s it doesn't exist, so it's a 404 and changes nothing",
      async (_name, key, route) => {
        const staffId = await shadowOfA();
        session.identity = key;

        expect(await statusOf(() => route.call({ ...fixtures.a, staffId }))).toBe(404);

        const [row] = await owner.db.select().from(staff).where(eq(staff.id, staffId));
        expect(row).toMatchObject({
          displayName: "Platform admin",
          role: "owner",
          active: true,
        });
      },
    );
  });
});

describe("the guest's confirm", () => {
  it("needs no session", async () => {
    session.identity = "";
    const { slug, restaurantId } = await bookableRestaurant(owner.db);

    expect(await statusOf(() => postBooking(slug))).toBe(201);
    expect(await bookingsOf(owner.db, restaurantId)).toHaveLength(1);
  });

  it("is a 404 for an unknown slug, and for a NUL in one", async () => {
    session.identity = "";
    expect(await statusOf(() => postBooking("no-such-restaurant"))).toBe(404);
    expect(await statusOf(() => postBooking("a\0b"))).toBe(404);
  });

  it("a restaurant id in the query, headers or body can't stand in for the slug", async () => {
    session.identity = aOwner.key;
    const { restaurantId } = await bookableRestaurant(owner.db);

    expect(
      await statusOf(() =>
        postBooking("no-such-restaurant", {
          query: `?restaurantId=${restaurantId}`,
          headers: { "x-restaurant-id": restaurantId },
          body: guestForm({ restaurantId, restaurant_id: restaurantId }),
        }),
      ),
    ).toBe(404);
    expect(await bookingsOf(owner.db, restaurantId)).toEqual([]);
  });

  it("the slug decides the tenant, not the query, the headers, the body or a session", async () => {
    session.identity = aOwner.key;
    const named = await bookableRestaurant(owner.db);
    const other = await bookableRestaurant(owner.db);
    const id = other.restaurantId;

    const response = await postBooking(named.slug, {
      query: `?restaurantId=${id}`,
      headers: { "x-restaurant-id": id },
      body: guestForm({ restaurantId: id, restaurant_id: id, tableId: other.tableIds[0] }),
    });

    expect(response.status).toBe(201);
    expect(await bookingsOf(owner.db, id)).toEqual([]);
    const [booked] = await bookingsOf(owner.db, named.restaurantId);
    expect(booked.tableId).toBe(named.tableIds[0]);
  });
});

describe("seat walk-in", () => {
  const walkInPost = async (fields: Record<string, string>, path = "/api/bookings/walk-in") =>
    (await import("@/app/api/bookings/walk-in/route")).POST(
      request(path, { method: "POST", body: form(fields) }),
    );
  const walkInsAt = (tableId: string) =>
    owner.db.select().from(bookings).where(eq(bookings.tableId, tableId));

  it.each([aOwner, aStaff].map((who) => [who.key, who] as const))("%s: an owner or staff seats one in their restaurant (S-26)", async (_key, who) => {
    session.identity = who.key;
    const tableId = await plantTable(fixtures.a.restaurantId);

    const response = await walkInPost({ tableId, party: "3" });

    expect(response.status).toBeLessThan(400);
    expect(await walkInsAt(tableId)).toEqual([
      expect.objectContaining({ guestName: "Walk-in", status: "seated", source: "staff", partySize: 3 }),
    ]);
  });

  it("another restaurant's table is a 404 and nothing is seated; a malformed or unknown one too", async () => {
    session.identity = aOwner.key;
    const theirs = await plantTable(fixtures.b.restaurantId);
    for (const tableId of [theirs, "not-a-uuid", "", "'; drop table tables; --", "a\0b", crypto.randomUUID()]) {
      expect(await statusOf(() => walkInPost({ tableId, party: "2" }))).toBe(404);
    }
    expect(await walkInsAt(theirs)).toEqual([]);
  });

  it("a restaurant id in the query, headers or body can't move it to B's table", async () => {
    session.identity = aOwner.key;
    const b = fixtures.b.restaurantId;
    const theirs = await plantTable(b);

    const status = await statusOf(async () =>
      (await import("@/app/api/bookings/walk-in/route")).POST(
        request(`/api/bookings/walk-in?restaurantId=${b}&restaurant_id=${b}`, {
          method: "POST",
          headers: { "x-restaurant-id": b },
          body: form({ tableId: theirs, party: "2", restaurantId: b, restaurant_id: b }),
        }),
      ),
    );

    expect(status).toBe(404);
    expect(await walkInsAt(theirs)).toEqual([]);
  });

  it.each(["", "0", "101", "-1", "2.5", "abc", "1e2"])("a party size of %j is a 400 and nothing is seated", async (party) => {
    session.identity = aOwner.key;
    const tableId = await plantTable(fixtures.a.restaurantId);

    expect(await statusOf(() => walkInPost({ tableId, party }))).toBe(400);
    expect(await walkInsAt(tableId)).toEqual([]);
  });

  it("a second walk-in on the table is a 409 that says it is in use, and a booking soon gets the prompt", async () => {
    session.identity = aStaff.key;
    const tableId = await plantTable(fixtures.a.restaurantId);
    await walkInPost({ tableId, party: "2" });

    const again = await walkInPost({ tableId, party: "2" });

    expect(again.status).toBe(409);
    expect((await again.json()).error).toMatch(/^Table .+ is in use until \d\d:\d\d\./);

    const soon = await plantTable(fixtures.a.restaurantId);
    const start = new Date(Date.now() + 20 * 60_000);
    await owner.db.insert(bookings).values(
      aBooking(fixtures.a.restaurantId, soon, start.toISOString(), new Date(start.getTime() + 3_600_000).toISOString()),
    );
    const prompt = await walkInPost({ tableId: soon, party: "2" });
    expect(prompt.status).toBe(409);
    expect((await prompt.json()).error).toMatch(
      /^Table .+ has a booking at \d\d:\d\d — move that booking, or seat the walk-in elsewhere$/,
    );
    expect(await walkInsAt(soon)).toHaveLength(1);
  });

  it("is a 401 with no session, and seats nothing", async () => {
    session.identity = "";
    const tableId = await plantTable(fixtures.a.restaurantId);

    expect(await statusOf(() => walkInPost({ tableId, party: "2" }))).toBe(401);
    expect(await walkInsAt(tableId)).toEqual([]);
  });
});

describe("the day view's actions", () => {
  const actions = ["seat", "finish", "no-show", "cancel"] as const;
  const from = { seat: "confirmed", finish: "seated", "no-show": "confirmed", cancel: "confirmed" } as const;
  const standingOf = async (id: string) => {
    const [row] = await owner.db.select().from(bookings).where(eq(bookings.id, id));
    return row;
  };
  const to = { seat: "seated", finish: "completed", "no-show": "no_show", cancel: "cancelled" } as const;

  it.each(actions.flatMap((action) => [aOwner, aStaff].map((who) => [action, who.key, who] as const)))(
    "%s: %s, an owner or staff, acts on a booking of their restaurant (S-26)",
    async (action, _key, who) => {
      session.identity = who.key;
      const id = await plantBooking(fixtures.a, from[action]);

      const response = await postBookingAction(action, id);

      expect(response.status).toBeLessThan(400);
      expect((await standingOf(id)).status).toBe(to[action]);
    },
  );

  it.each(actions)("%s: a second tap is a 409 that says what the booking is now, and changes nothing more", async (action) => {
    session.identity = aStaff.key;
    const id = await plantBooking(fixtures.a, from[action]);
    await postBookingAction(action, id);
    const settled = await standingOf(id);

    const response = await postBookingAction(action, id);

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/already (seated|finished|marked as a no-show|cancelled)/);
    expect(await standingOf(id)).toEqual(settled);
  });

  it.each(actions)("%s: a malformed or unknown id is a 404", async (action) => {
    session.identity = aOwner.key;
    for (const id of ["not-a-uuid", "", "'; drop table bookings; --", "a\0b", crypto.randomUUID()]) {
      expect(await statusOf(() => postBookingAction(action, id))).toBe(404);
    }
  });

  it.each(actions)("%s: a restaurant id in the query, headers or body can't move it to B's booking", async (action) => {
    session.identity = aOwner.key;
    const id = await plantBooking(fixtures.b, from[action]);
    const b = fixtures.b.restaurantId;

    const status = await statusOf(async () =>
      (await bookingRoutes[action]()).POST(
        request(`/api/bookings/${id}/${action}?restaurantId=${b}&restaurant_id=${b}`, {
          method: "POST",
          headers: { "x-restaurant-id": b },
          body: form({ restaurantId: b, restaurant_id: b }),
        }),
        bookingParams(id),
      ),
    );

    expect(status).toBe(404);
    expect((await standingOf(id)).status).toBe(from[action]);
  });

  const auditedFor = (id: string) =>
    owner.db.select().from(auditLog).where(eq(auditLog.entityId, id));

  it("only a cancel by staff is audited, and it names the person who did it", async () => {
    session.identity = aStaff.key;
    const ids = Object.fromEntries(
      await Promise.all(actions.map(async (action) => [action, await plantBooking(fixtures.a, from[action])] as const)),
    );

    for (const action of actions) await postBookingAction(action, ids[action]);

    expect(await auditedFor(ids.seat)).toEqual([]);
    expect(await auditedFor(ids.finish)).toEqual([]);
    expect(await auditedFor(ids["no-show"])).toEqual([]);
    const [entry] = await auditedFor(ids.cancel);
    expect(entry).toMatchObject({
      restaurantId: fixtures.a.restaurantId,
      actorType: "staff",
      action: "booking.cancel",
      entityType: "booking",
    });
    const [{ id: staffId }] = await owner.db
      .select({ id: staff.id })
      .from(staff)
      .where(and(eq(staff.restaurantId, fixtures.a.restaurantId), eq(staff.email, emailOf(aStaff.key))));
    expect(entry.actorId).toBe(staffId);
  });

  it("is a 401 with no session, and changes nothing", async () => {
    session.identity = "";
    const id = await plantBooking(fixtures.a, "confirmed");
    for (const action of actions) expect(await statusOf(() => postBookingAction(action, id))).toBe(401);
    expect((await standingOf(id)).status).toBe("confirmed");
  });
});

describe("staff add and move", () => {
  const standingOf = async (id: string) => {
    const [row] = await owner.db.select().from(bookings).where(eq(bookings.id, id));
    return row;
  };
  const nameOf = () => `${plantedBookingPrefix}${crypto.randomUUID()}`;
  const bookedAs = (guestName: string) =>
    owner.db.select().from(bookings).where(eq(bookings.guestName, guestName));

  it.each([aOwner, aStaff])("%s: owners and staff both add a booking, as source staff, on their restaurant's table", async (who) => {
    session.identity = who.key;
    const guestName = nameOf();
    const tableId = await plantTable(fixtures.a.restaurantId);

    const response = await postStaffBooking({ guestName, name: guestName, tableId });

    expect(response.status).toBeLessThan(400);
    expect(await bookedAs(guestName)).toEqual([
      expect.objectContaining({ restaurantId: fixtures.a.restaurantId, tableId, source: "staff", status: "confirmed", guestPhone: null }),
    ]);
  });

  it("a table of restaurant B is a 404 and books nothing in either restaurant", async () => {
    session.identity = aOwner.key;
    const guestName = nameOf();

    const status = await statusOf(() => postStaffBooking({ name: guestName, tableId: fixtures.b.tableId }));

    expect(status).toBe(404);
    expect(await bookedAs(guestName)).toEqual([]);
  });

  it("a restaurant id in the query, headers or body can't send the booking to B", async () => {
    session.identity = aOwner.key;
    const guestName = nameOf();
    const b = fixtures.b.restaurantId;
    const tableId = await plantTable(fixtures.a.restaurantId);

    const response = await postStaffBooking(
      { name: guestName, tableId, restaurantId: b, restaurant_id: b },
      { path: `/api/bookings?restaurantId=${b}&restaurant_id=${b}`, headers: { "x-restaurant-id": b } },
    );

    expect(response.status).toBeLessThan(400);
    expect((await bookedAs(guestName)).map((row) => row.restaurantId)).toEqual([fixtures.a.restaurantId]);
  });

  it.each([
    ["party", { party: "0" }], ["a crafted date", { date: "2026-02-31" }], ["a date far away", { date: "9999-12-31" }],
    ["a crafted time", { time: "25:99" }], ["a NUL in the name", { name: "a\0b" }], ["a bad phone", { phone: "x" }],
  ])("%s is a refusal, not a 500", async (_label, fields) => {
    session.identity = aStaff.key;
    const status = await statusOf(() => postStaffBooking(fields));
    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
  });

  it("a taken table is a 409 with a message, not a 500", async () => {
    session.identity = aStaff.key;
    const tableId = await plantTable(fixtures.a.restaurantId);
    expect((await postStaffBooking({ tableId })).status).toBeLessThan(400);

    const second = await postStaffBooking({ tableId });

    expect(second.status).toBe(409);
    expect((await second.json()).error).toMatch(/free|taken/);
  });

  it.each([aOwner, aStaff])("%s: moves a booking, and the move is audited with who did it", async (who) => {
    session.identity = who.key;
    const id = await plantBooking(fixtures.a, "confirmed");

    const response = await postMove(id, fixtures.a.regeneratedTableId);

    expect(response.status).toBeLessThan(400);
    expect((await standingOf(id)).tableId).toBe(fixtures.a.regeneratedTableId);
    const [entry] = await owner.db.select().from(auditLog).where(eq(auditLog.entityId, id));
    expect(entry).toMatchObject({ restaurantId: fixtures.a.restaurantId, actorType: "staff", action: "booking.move" });
  });

  it("A's booking can't be moved onto B's table, and B's booking can't be moved at all", async () => {
    session.identity = aOwner.key;
    const mine = await plantBooking(fixtures.a, "confirmed");
    const theirs = await plantBooking(fixtures.b, "confirmed");

    expect(await statusOf(() => postMove(mine, fixtures.b.regeneratedTableId))).toBe(404);
    expect(await statusOf(() => postMove(theirs, fixtures.a.regeneratedTableId))).toBe(404);
    expect(await statusOf(() => postMove(theirs, fixtures.b.regeneratedTableId))).toBe(404);

    expect((await standingOf(mine)).tableId).toBe(fixtures.a.tableId);
    expect((await standingOf(theirs)).tableId).toBe(fixtures.b.tableId);
  });

  it("a restaurant id in the query, headers or body can't move B's booking", async () => {
    session.identity = aOwner.key;
    const theirs = await plantBooking(fixtures.b, "confirmed");
    const b = fixtures.b.restaurantId;

    const status = await statusOf(() =>
      postMove(theirs, fixtures.b.regeneratedTableId, {
        path: `/api/bookings/${theirs}/move?restaurantId=${b}`,
        headers: { "x-restaurant-id": b },
      }),
    );

    expect(status).toBe(404);
    expect((await standingOf(theirs)).tableId).toBe(fixtures.b.tableId);
  });

  it("a malformed booking or table id is a 404, a missing table a 400, and a seated booking a 409", async () => {
    session.identity = aOwner.key;
    const id = await plantBooking(fixtures.a, "confirmed");
    const seated = await plantBooking(fixtures.a, "seated");

    for (const bad of ["not-a-uuid", "a\0b", "'; drop table bookings; --"]) {
      expect(await statusOf(() => postMove(bad, fixtures.a.regeneratedTableId))).toBe(404);
      expect(await statusOf(() => postMove(id, bad))).toBe(404);
    }
    expect(await statusOf(() => postMove(id, ""))).toBe(400);
    const refused = await postMove(seated, fixtures.a.regeneratedTableId);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/already seated/);
    expect((await standingOf(seated)).tableId).toBe(fixtures.a.tableId);
  });

  it("is a 401 with no session, and changes nothing", async () => {
    session.identity = "";
    const id = await plantBooking(fixtures.a, "confirmed");
    const guestName = nameOf();

    expect(await statusOf(() => postMove(id, fixtures.a.regeneratedTableId))).toBe(401);
    expect(await statusOf(() => postStaffBooking({ name: guestName }))).toBe(401);

    expect((await standingOf(id)).tableId).toBe(fixtures.a.tableId);
    expect(await bookedAs(guestName)).toEqual([]);
  });
});

describe("the guest's confirm: the new refusals stay inside the slug's restaurant", () => {
  it("counts a phone's bookings at the named restaurant only, and refuses nothing for another's", async () => {
    session.identity = "";
    const named = await bookableRestaurant(owner.db, { tables: [{ capacity: 2 }, { capacity: 2 }] });
    const other = await bookableRestaurant(owner.db, { tables: [{ capacity: 2 }, { capacity: 2 }] });
    for (const day of [3, 4]) {
      await owner.db.insert(bookings).values({
        ...aBooking(
          other.restaurantId,
          other.tableIds[0],
          `${addDays(localToday(new Date(), "Africa/Harare"), day)}T10:00:00Z`,
          `${addDays(localToday(new Date(), "Africa/Harare"), day)}T11:00:00Z`,
        ),
        guestPhone: "+263771234567",
      });
    }

    const response = await postBooking(named.slug, {
      query: `?restaurantId=${other.restaurantId}`,
      headers: { "x-restaurant-id": other.restaurantId },
      body: guestForm({ restaurantId: other.restaurantId, phone: "0771234567" }),
    });

    expect(response.status).toBe(201);
    expect(await bookingsOf(owner.db, named.restaurantId)).toHaveLength(1);
    expect(await bookingsOf(owner.db, other.restaurantId)).toHaveLength(2);
  });

  it("answers a large party with the named restaurant's number, never another's", async () => {
    session.identity = "";
    const named = await bookableRestaurant(owner.db);
    const other = await bookableRestaurant(owner.db);
    await owner.db
      .update(restaurants)
      .set({ contactPhone: "+263779999999" })
      .where(eq(restaurants.id, other.restaurantId));

    const response = await postBooking(named.slug, {
      headers: { "x-restaurant-id": other.restaurantId },
      body: guestForm({ party: "9", restaurantId: other.restaurantId }),
    });

    expect(response.status).toBe(409);
    expect(JSON.stringify(await response.json())).not.toContain("9999999");
  });
});

describe("the table page's ordering", () => {
  beforeEach(resetFixtureOrderRate);

  const anOrder = (itemId: string, session: string, extra: Record<string, string> = {}) => ({
    item: itemId,
    quantity: "1",
    name: "Harness customer",
    session,
    ...extra,
  });

  it("needs no session to scan or to order", async () => {
    session.identity = "";
    const { qrToken, itemId, restaurantId } = await orderingRestaurant(owner.db);

    const scan = await postScan(qrToken);
    expect(scan.status).toBe(200);
    const { session: joined } = await scan.json();
    expect((await postOrder(qrToken, anOrder(itemId, joined))).status).toBe(201);
    expect(await linesOf(owner.db, restaurantId)).toHaveLength(1);
  });

  it("is a 404 for an unknown token, and for a NUL in one, whoever is signed in", async () => {
    session.identity = aOwner.key;
    for (const token of ["no-such-token", "a\0b"]) {
      expect(await statusOf(() => postScan(token))).toBe(404);
      expect(
        await statusOf(() =>
          postOrder(token, anOrder(fixtures.a.itemId, crypto.randomUUID())),
        ),
      ).toBe(404);
    }
  });

  it("a restaurant or table id in the query, headers or body can't stand in for the token", async () => {
    session.identity = aOwner.key;
    const { restaurantId, tableId, itemId } = await orderingRestaurant(owner.db);
    const named = {
      query: `?restaurantId=${restaurantId}&tableId=${tableId}`,
      headers: { "x-restaurant-id": restaurantId },
    };

    expect(
      await statusOf(() =>
        postScan("no-such-token", {
          ...named,
          body: new URLSearchParams({ restaurantId, restaurant_id: restaurantId, tableId }),
        }),
      ),
    ).toBe(404);
    expect(
      await statusOf(() =>
        postOrder(
          "no-such-token",
          anOrder(itemId, crypto.randomUUID(), { restaurantId, restaurant_id: restaurantId, tableId }),
          named,
        ),
      ),
    ).toBe(404);
    const sessions = await owner.db.select().from(tableSessions).where(eq(tableSessions.tableId, tableId));
    expect(sessions).toEqual([]);
    expect(await linesOf(owner.db, restaurantId)).toEqual([]);
  });

  it("the token decides the tenant, not the query, the headers, the body or a session", async () => {
    session.identity = aOwner.key;
    const id = fixtures.a.restaurantId;
    const joined = await scannedSession(fixtureTableToken("b"));

    const response = await postOrder(
      fixtureTableToken("b"),
      anOrder(fixtures.b.itemId, joined, { restaurantId: id, restaurant_id: id, tableId: fixtures.a.tableId }),
      { query: `?restaurantId=${id}`, headers: { "x-restaurant-id": id } },
    );

    expect(response.status).toBe(201);
    const [b] = await owner.db
      .select({ restaurantId: tableSessions.restaurantId, tableId: tableSessions.tableId })
      .from(tableSessions)
      .where(eq(tableSessions.id, joined));
    expect(b).toEqual({ restaurantId: fixtures.b.restaurantId, tableId: fixtures.b.tableId });
    const ordered = await linesOf(owner.db, fixtures.a.restaurantId);
    expect(ordered.filter(({ order }) => order.customerName === "Harness customer")).toEqual([]);
  });

  it("a token only reaches its own restaurant: another restaurant's item or session is refused", async () => {
    session.identity = "";
    const mine = await orderingRestaurant(owner.db);
    const theirs = await orderingRestaurant(owner.db);
    const myJoin = await scannedSession(mine.qrToken);
    const theirJoin = await scannedSession(theirs.qrToken);

    expect((await postOrder(mine.qrToken, anOrder(theirs.itemId, myJoin))).status).toBe(409);
    expect((await postOrder(mine.qrToken, anOrder(mine.itemId, theirJoin))).status).toBe(409);
    expect(await linesOf(owner.db, mine.restaurantId)).toEqual([]);
    expect(await linesOf(owner.db, theirs.restaurantId)).toEqual([]);
  });

  it("restaurant A's context can't see restaurant B's sessions, orders or items", async () => {
    session.identity = "";
    const b = await orderingRestaurant(owner.db);
    const joined = await scannedSession(b.qrToken);
    await postOrder(b.qrToken, anOrder(b.itemId, joined));

    const app = openTestDatabase();
    const seenFromA = await asTenant(app.db, fixtures.a.restaurantId, async (tx) => ({
      sessions: await tx.select().from(tableSessions).where(eq(tableSessions.restaurantId, b.restaurantId)),
      orders: await tx.select().from(orders).where(eq(orders.restaurantId, b.restaurantId)),
      items: await tx.select().from(orderItems).where(eq(orderItems.restaurantId, b.restaurantId)),
    })).finally(() => app.pool.end());

    expect(seenFromA).toEqual({ sessions: [], orders: [], items: [] });
    expect(await linesOf(owner.db, b.restaurantId)).toHaveLength(1);
  });

  it("the tracker needs no session, and is a 404 for an unknown token, and for a NUL in one", async () => {
    session.identity = "";
    const { qrToken, itemId } = await orderingRestaurant(owner.db);
    const joined = await scannedSession(qrToken);
    await postOrder(qrToken, anOrder(itemId, joined, { name: "Tracked guest" }));

    const tracked = await getTracker(qrToken);
    expect(tracked.status).toBe(200);
    expect(JSON.stringify(await tracked.json())).toContain("Tracked guest");
    session.identity = aOwner.key;
    for (const token of ["no-such-token", "a\0b"]) {
      expect(await statusOf(() => getTracker(token))).toBe(404);
    }
  });

  it("the tracker's token decides the tenant, not the query or the headers: restaurant A's guests never show on B's table", async () => {
    session.identity = aOwner.key;
    const forA = await scannedSession(fixtureTableToken("a"));
    const forB = await scannedSession(fixtureTableToken("b"));
    await postOrder(fixtureTableToken("a"), anOrder(fixtures.a.itemId, forA, { name: "Tracker A guest" }));
    await postOrder(fixtureTableToken("b"), anOrder(fixtures.b.itemId, forB, { name: "Tracker B guest" }));
    const a = fixtures.a;

    const seenOnB = JSON.stringify(
      await (
        await getTracker(fixtureTableToken("b"), {
          query: `?restaurantId=${a.restaurantId}&tableId=${a.tableId}&session=${forA}`,
          headers: { "x-restaurant-id": a.restaurantId },
        })
      ).json(),
    );

    expect(seenOnB).toContain("Tracker B guest");
    expect(seenOnB).not.toContain("Tracker A guest");
    expect(seenOnB).not.toContain(forA);
    const seenOnA = JSON.stringify(await (await getTracker(fixtureTableToken("a"))).json());
    expect(seenOnA).toContain("Tracker A guest");
    expect(seenOnA).not.toContain("Tracker B guest");
  });

  it("calling a waiter needs no session, flags only the token's own table, whatever the query or headers name, and is a 404 for an unknown token", async () => {
    session.identity = "";
    const forA = await scannedSession(fixtureTableToken("a"));
    const forB = await scannedSession(fixtureTableToken("b"));
    const flagOf = async (id: string) =>
      (await owner.db.select().from(tableSessions).where(eq(tableSessions.id, id)))[0].waiterRequestedAt;
    // The fixture tables may carry a call another test planted.
    await owner.db.update(tableSessions).set({ waiterRequestedAt: null }).where(eq(tableSessions.id, forB));
    expect(await flagOf(forB)).toBeNull();

    const response = await callWaiter(fixtureTableToken("a"), {
      query: `?restaurantId=${fixtures.b.restaurantId}&tableId=${fixtures.b.tableId}&session=${forB}`,
      headers: { "x-restaurant-id": fixtures.b.restaurantId },
    });

    expect(response.status).toBe(200);
    expect(await flagOf(forA)).toBeInstanceOf(Date);
    expect(await flagOf(forB)).toBeNull();
    for (const token of ["no-such-token", "a\0b"]) {
      expect(await statusOf(() => callWaiter(token))).toBe(404);
    }
  });

  it.each(restaurantAIdentities.map((who) => [who.key, who] as const))(
    "%s: the kitchen lists restaurant A's orders and never B's",
    async (_key, who) => {
      session.identity = "";
      const forA = await scannedSession(fixtureTableToken("a"));
      const forB = await scannedSession(fixtureTableToken("b"));
      await postOrder(fixtureTableToken("a"), anOrder(fixtures.a.itemId, forA, { name: "Kitchen A guest" }));
      await postOrder(fixtureTableToken("b"), anOrder(fixtures.b.itemId, forB, { name: "Kitchen B guest" }));

      session.identity = who.key;
      const { KitchenScreen } = await import("@/app/dashboard/kitchen/kitchen-screen");
      const html = renderToStaticMarkup(await KitchenScreen());

      expect(html).toContain("Kitchen A guest");
      expect(html).not.toContain("Kitchen B guest");
    },
  );

  it("the kitchen is a 401 with no session", async () => {
    session.identity = "";
    const { KitchenScreen } = await import("@/app/dashboard/kitchen/kitchen-screen");
    expect(await statusOf(() => KitchenScreen())).toBe(401);
  });

  it.each(restaurantAIdentities.map((who) => [who.key, who] as const))(
    "%s: the kitchen's poll has restaurant A's new lines and never B's, whatever id the request names",
    async (_key, who) => {
      session.identity = who.key;
      const start = await getKitchenChanges();
      expect(start.status).toBe(200);
      expect(start.headers.get("cache-control")).toBe("no-store");
      const { cursor } = await start.json();
      const mine = await plantKitchenItem(fixtures.a);
      const theirs = await plantKitchenItem(fixtures.b);

      const response = await getKitchenChanges(
        `?since=${cursor}&restaurantId=${fixtures.b.restaurantId}&restaurant_id=${fixtures.b.restaurantId}`,
        { headers: { "x-restaurant-id": fixtures.b.restaurantId } },
      );

      const ids = ((await response.json()).items as { id: string }[]).map((item) => item.id);
      expect(ids).toContain(mine);
      expect(ids).not.toContain(theirs);
    },
  );

  it("the kitchen's poll is a 401 with no session, and refuses a cursor that isn't one", async () => {
    session.identity = "";
    expect(await statusOf(() => getKitchenChanges())).toBe(401);
    session.identity = aStaff.key;
    expect(await statusOf(() => getKitchenChanges("?since=abc"))).toBe(400);
  });

  it("a kitchen move that skips a status or is stale is a 409 with the line's status, and a bad form is a 400", async () => {
    session.identity = aStaff.key;
    const itemId = await plantKitchenItem(fixtures.a);

    const skipped = await postKitchenMove(itemId, { from: "placed", to: "done" });
    expect(skipped.status).toBe(409);
    expect((await skipped.json()).status).toBe("placed");
    expect((await postKitchenMove(itemId, { from: "placed", to: "cooking" })).status).toBe(200);
    const stale = await postKitchenMove(itemId, { from: "placed", to: "cooking" });
    expect(stale.status).toBe(409);
    expect((await stale.json()).status).toBe("cooking");
    expect((await postKitchenMove(itemId, { from: "cooking", to: "burnt" })).status).toBe(400);
    expect(await statusOf(() => postKitchenMove("not-an-id", { from: "placed", to: "cooking" }))).toBe(404);
  });
});

describe("the floor view", () => {
  beforeEach(resetFixtureOrderRate);

  const anOrder = (itemId: string, joined: string, name: string) => ({
    item: itemId,
    quantity: "1",
    name,
    session: joined,
  });
  /** A line ordered at a fixture restaurant's table, set to `status` as the owner role. */
  const orderedAt = async (who: "a" | "b", name: string, status: "placed" | "done") => {
    session.identity = "";
    const token = fixtureTableToken(who);
    const joined = await scannedSession(token);
    await postOrder(token, anOrder(fixtures[who].itemId, joined, name));
    const [{ line }] = (await linesOf(owner.db, fixtures[who].restaurantId)).filter(
      ({ order }) => order.customerName === name,
    );
    await owner.db.update(orderItems).set({ status }).where(eq(orderItems.id, line.id));
    return line.id;
  };
  const deliver = async (itemId: string) =>
    (await import("@/app/api/order-items/[itemId]/deliver/route")).POST(
      request(`/api/order-items/${itemId}/deliver`, { method: "POST" }),
      { params: Promise.resolve({ itemId }) },
    );
  const statusOfLine = async (id: string) =>
    (await owner.db.select().from(orderItems).where(eq(orderItems.id, id)))[0].status;

  it.each(restaurantAIdentities.map((who) => [who.key, who] as const))(
    "%s: the grid and a table's detail show restaurant A's orders and never B's",
    async (_key, who) => {
      await orderedAt("a", "Floor A guest", "placed");
      await orderedAt("b", "Floor B guest", "placed");

      session.identity = who.key;
      const { FloorScreen } = await import("@/app/dashboard/floor/floor-screen");
      const { TableDetailScreen } = await import("@/app/dashboard/floor/table-detail-screen");
      const grid = renderToStaticMarkup(await FloorScreen());
      const detail = renderToStaticMarkup(await TableDetailScreen({ tableId: fixtures.a.tableId }));

      expect(grid).toContain(`/dashboard/floor/${fixtures.a.tableId}`);
      expect(grid).not.toContain(fixtures.b.tableId);
      expect(detail).toContain("Floor A guest");
      expect(detail).not.toContain("Floor B guest");
      expect(await statusOf(() => TableDetailScreen({ tableId: fixtures.b.tableId }))).toBe(404);
    },
  );

  it("the grid and the detail are a 401 with no session", async () => {
    session.identity = "";
    const { FloorScreen } = await import("@/app/dashboard/floor/floor-screen");
    const { TableDetailScreen } = await import("@/app/dashboard/floor/table-detail-screen");
    expect(await statusOf(() => FloorScreen())).toBe(401);
    expect(await statusOf(() => TableDetailScreen({ tableId: fixtures.a.tableId }))).toBe(401);
  });

  it.each(restaurantAIdentities.map((who) => [who.key, who] as const))(
    "%s: the floor's poll has restaurant A's calls and never B's, whatever id the request names",
    async (_key, who) => {
      await plantWaiterCall(fixtures.a);
      await plantWaiterCall(fixtures.b);

      session.identity = who.key;
      const response = await getFloorPoll(`?restaurantId=${fixtures.b.restaurantId}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const tables = ((await response.json()).calls as { tableId: string }[]).map((call) => call.tableId);
      expect(tables).toContain(fixtures.a.tableId);
      expect(tables).not.toContain(fixtures.b.tableId);

      const detail = await (await getFloorPoll(`?table=${fixtures.b.tableId}`)).json();
      expect(detail).toMatchObject({ version: "gone", calls: [] });
    },
  );

  it("the floor's poll is a 401 with no session, and a 400 for a table id that isn't one", async () => {
    session.identity = "";
    expect(await statusOf(() => getFloorPoll())).toBe(401);
    session.identity = aStaff.key;
    expect(await statusOf(() => getFloorPoll("?table=abc"))).toBe(400);
  });

  it.each(restaurantAIdentities.map((who) => [who.key, who] as const))(
    "%s: an owner or staff marks a done item of restaurant A delivered, and B's is a 404 left alone",
    async (_key, who) => {
      const mine = await orderedAt("a", `Deliver A ${who.key}`, "done");
      const theirs = await orderedAt("b", `Deliver B ${who.key}`, "done");

      session.identity = who.key;
      expect((await deliver(mine)).status).toBeLessThan(400);
      expect(await statusOfLine(mine)).toBe("delivered");

      expect(await statusOf(() => deliver(theirs))).toBe(404);
      expect(await statusOfLine(theirs)).toBe("done");
    },
  );

  it("refuses an item that isn't done with a 409, and a malformed or unknown id with a 404", async () => {
    const placed = await orderedAt("a", "Not done yet", "placed");
    session.identity = aStaff.key;

    const refused = await deliver(placed);

    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/still placed/);
    expect(await statusOfLine(placed)).toBe("placed");
    for (const id of ["not-a-uuid", "'; drop table order_items; --", crypto.randomUUID()]) {
      expect(await statusOf(() => deliver(id))).toBe(404);
    }
  });

  it.each(restaurantAIdentities.map((who) => [who.key, who] as const))(
    "%s: voids an item and rejects an order of restaurant A, recorded with who and why; B's are a 404 left alone",
    async (_key, who) => {
      const item = await orderedAt("a", `Void A ${who.key}`, "placed");
      const rejected = await orderedAt("a", `Reject A ${who.key}`, "done");
      const theirs = await orderedAt("b", `Void B ${who.key}`, "placed");
      const orderOf = async (id: string) =>
        (await owner.db.select().from(orderItems).where(eq(orderItems.id, id)))[0].orderId;

      session.identity = who.key;
      expect((await postVoid(item, { reason: "Nobody at the table" })).status).toBeLessThan(400);
      expect((await postReject(await orderOf(rejected), { reason: "Photographed code" })).status).toBeLessThan(400);

      const [voided] = await owner.db.select().from(orderItems).where(eq(orderItems.id, item));
      expect(voided).toMatchObject({ status: "voided", voidReason: "Nobody at the table", voidedBy: who.staffId });
      const [onRejected] = await owner.db.select().from(orderItems).where(eq(orderItems.id, rejected));
      expect(onRejected).toMatchObject({ status: "voided", voidReason: "Photographed code", voidedBy: who.staffId });

      const theirOrder = await orderOf(theirs);
      expect(await statusOf(() => postVoid(theirs))).toBe(404);
      expect(await statusOf(() => postReject(theirOrder))).toBe(404);
      expect(await statusOfLine(theirs)).toBe("placed");
    },
  );

  it("refuses a blank or over-long reason with a 400 for both, and changes nothing", async () => {
    const item = await orderedAt("a", "Blank reason", "placed");
    const [{ orderId }] = await owner.db.select().from(orderItems).where(eq(orderItems.id, item));
    session.identity = aStaff.key;

    const forms: Record<string, string>[] = [{}, { reason: "" }, { reason: "   " }, { reason: "x".repeat(201) }];
    for (const fields of forms) {
      const voided = await postVoid(item, fields);
      expect(voided.status).toBe(400);
      expect((await voided.json()).error).toMatch(/reason/i);
      expect((await postReject(orderId, fields)).status).toBe(400);
    }
    expect(await statusOfLine(item)).toBe("placed");
  });

  it("refuses voiding a delivered or voided item, and rejecting an order with nothing left, with a 409", async () => {
    const delivered = await orderedAt("a", "Already eaten", "done");
    session.identity = aStaff.key;
    await deliver(delivered);
    const [{ orderId }] = await owner.db.select().from(orderItems).where(eq(orderItems.id, delivered));

    const refused = await postVoid(delivered);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/delivered/);
    expect((await postReject(orderId)).status).toBe(409);
    expect(await statusOfLine(delivered)).toBe("delivered");

    const once = await orderedAt("a", "Voided once", "placed");
    session.identity = aStaff.key;
    expect((await postVoid(once, { reason: "First" })).status).toBeLessThan(400);
    const again = await postVoid(once, { reason: "Second" });
    expect(again.status).toBe(409);
    expect((await again.json()).error).toMatch(/already voided/);
    const [row] = await owner.db.select().from(orderItems).where(eq(orderItems.id, once));
    expect(row.voidReason).toBe("First");
  });

  it("voiding and rejecting are a 404 for a malformed or unknown id", async () => {
    session.identity = aStaff.key;
    for (const id of ["not-a-uuid", "'; drop table order_items; --", crypto.randomUUID()]) {
      expect(await statusOf(() => postVoid(id))).toBe(404);
      expect(await statusOf(() => postReject(id))).toBe(404);
    }
  });

  it("voiding and rejecting are a 401 with no session, and change nothing", async () => {
    const item = await orderedAt("a", "Unauthenticated void", "placed");
    const [{ orderId }] = await owner.db.select().from(orderItems).where(eq(orderItems.id, item));
    session.identity = "";

    expect(await statusOf(() => postVoid(item))).toBe(401);
    expect(await statusOf(() => postReject(orderId))).toBe(401);
    expect(await statusOfLine(item)).toBe("placed");
  });

  it("marking delivered is a 401 with no session, and changes nothing", async () => {
    const done = await orderedAt("a", "Unauthenticated", "done");
    session.identity = "";

    expect(await statusOf(() => deliver(done))).toBe(401);
    expect(await statusOfLine(done)).toBe("done");
  });

  const sessionRow = async (id: string) =>
    (await owner.db.select().from(tableSessions).where(eq(tableSessions.id, id)))[0];

  it.each(restaurantAIdentities.map((who) => [who.key, who] as const))(
    "%s: clears and force-closes restaurant A's tables, recorded with who and why; B's are a 404 left open",
    async (_key, who) => {
      const cleared = await plantOpenTable(fixtures.a, false);
      const forced = await plantOpenTable(fixtures.a, true);
      const forcedLine = plantedKitchenItems.at(-1)!.id;
      const theirs = await plantOpenTable(fixtures.b, true);

      session.identity = who.key;
      expect((await postClear(cleared.tableId, { session: cleared.sessionId })).status).toBeLessThan(400);
      expect(
        (await postForceClose(forced.tableId, { session: forced.sessionId, item: forcedLine, reason: "Walked out" })).status,
      ).toBeLessThan(400);

      expect(await sessionRow(cleared.sessionId)).toMatchObject({
        status: "closed",
        closeReason: "staff_clear",
        closedBy: who.staffId,
      });
      expect(await sessionRow(forced.sessionId)).toMatchObject({
        status: "closed",
        closeReason: "force_close",
        closedBy: who.staffId,
      });
      const [line] = await owner.db.select().from(orderItems).where(eq(orderItems.id, forcedLine));
      expect(line).toMatchObject({ status: "voided", voidReason: "Walked out", voidedBy: who.staffId });
      const [entry] = await owner.db
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.entityId, forced.sessionId), eq(auditLog.action, "session.force_close")));
      expect(entry).toMatchObject({ actorType: "staff", actorId: who.staffId, details: { reason: "Walked out" } });

      expect(await statusOf(() => postClear(theirs.tableId, { session: theirs.sessionId }))).toBe(404);
      expect(
        await statusOf(() => postForceClose(theirs.tableId, { session: theirs.sessionId, reason: "Not mine" })),
      ).toBe(404);
      expect((await sessionRow(theirs.sessionId)).status).toBe("open");
    },
  );

  it("clear table is a 409 listing the items in the way and pointing to force-close, and closes nothing", async () => {
    const { tableId, sessionId } = await plantOpenTable(fixtures.a, true);
    session.identity = aStaff.key;

    const refused = await postClear(tableId, { session: sessionId });

    expect(refused.status).toBe(409);
    const body = await refused.json();
    expect(body.error).toMatch(/force-close/);
    expect(body.items).toEqual([
      { id: plantedKitchenItems.at(-1)!.id, summary: `1 × ${harnessItem} for Harness close: placed` },
    ]);
    expect((await sessionRow(sessionId)).status).toBe("open");
  });

  it("force-close is a 409 with the items now outstanding when they aren't the ones shown, and closes nothing (#95)", async () => {
    const { tableId, sessionId } = await plantOpenTable(fixtures.a, true);
    const line = plantedKitchenItems.at(-1)!.id;
    session.identity = aStaff.key;

    // The page showed nothing outstanding, so its form named no items.
    const refused = await postForceClose(tableId, { session: sessionId, reason: "Walked out" });

    expect(refused.status).toBe(409);
    const body = await refused.json();
    expect(body.error).toMatch(/changed/);
    expect(body.items).toEqual([{ id: line, summary: `1 × ${harnessItem} for Harness close: placed` }]);
    expect(body.refresh).toBe(true);
    expect((await sessionRow(sessionId)).status).toBe("open");
    expect(await statusOfLine(line)).toBe("placed");
    const malformed = await postForceClose(tableId, { session: sessionId, item: "x", reason: "Walked out" });
    expect(malformed.status).toBe(400);
  });

  it("a close for a session the page no longer shows is a 409, and one without a session a 400", async () => {
    const { tableId, sessionId } = await plantOpenTable(fixtures.a, false);
    session.identity = aStaff.key;

    const stale = await postClear(tableId, { session: crypto.randomUUID() });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error).toMatch(/changed/);
    expect((await postForceClose(tableId, { session: crypto.randomUUID(), reason: "Stale" })).status).toBe(409);
    expect((await postClear(tableId, {})).status).toBe(400);
    expect((await postForceClose(tableId, { session: "not-a-uuid", reason: "Stale" })).status).toBe(400);
    expect((await sessionRow(sessionId)).status).toBe("open");
  });

  it("refuses a blank or over-long force-close reason with a 400, and changes nothing", async () => {
    const { tableId, sessionId } = await plantOpenTable(fixtures.a, true);
    const line = plantedKitchenItems.at(-1)!.id;
    session.identity = aStaff.key;

    for (const reason of [undefined, "", "   ", "x".repeat(201)]) {
      const fields: Record<string, string> = { session: sessionId };
      if (reason !== undefined) fields.reason = reason;
      const refused = await postForceClose(tableId, fields);
      expect(refused.status).toBe(400);
      expect((await refused.json()).error).toMatch(/reason/i);
    }
    expect((await sessionRow(sessionId)).status).toBe("open");
    expect(await statusOfLine(line)).toBe("placed");
  });

  it("clearing and force-closing are a 404 for a malformed or unknown table", async () => {
    session.identity = aStaff.key;
    for (const id of ["not-a-uuid", "'; drop table table_sessions; --", crypto.randomUUID()]) {
      expect(await statusOf(() => postClear(id, { session: crypto.randomUUID() }))).toBe(404);
      expect(
        await statusOf(() => postForceClose(id, { session: crypto.randomUUID(), reason: "Unknown" })),
      ).toBe(404);
    }
  });

  it("clearing and force-closing are a 401 with no session, and close nothing", async () => {
    const { tableId, sessionId } = await plantOpenTable(fixtures.a, false);
    session.identity = "";

    expect(await statusOf(() => postClear(tableId, { session: sessionId }))).toBe(401);
    expect(await statusOf(() => postForceClose(tableId, { session: sessionId, reason: "No one" }))).toBe(401);
    expect((await sessionRow(sessionId)).status).toBe("open");
  });
});

describe("reopening a table's session (#76)", () => {
  const sessionRow = async (id: string) =>
    (await owner.db.select().from(tableSessions).where(eq(tableSessions.id, id)))[0];

  it.each(restaurantAIdentities.map((who) => [who.key, who] as const))(
    "%s: reopens restaurant A's session closed a minute ago, audited with who; B's is a 404 left closed",
    async (_key, who) => {
      const mine = await plantClosedTable(fixtures.a);
      const theirs = await plantClosedTable(fixtures.b);

      session.identity = who.key;
      expect((await postReopen(mine.tableId, { session: mine.sessionId })).status).toBeLessThan(400);

      expect(await sessionRow(mine.sessionId)).toMatchObject({ status: "open", closedAt: null, closedBy: null });
      const [entry] = await owner.db
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.entityId, mine.sessionId), eq(auditLog.action, "session.reopen")));
      expect(entry).toMatchObject({
        actorType: "staff",
        actorId: who.staffId,
        entityType: "table_session",
        details: { closeReason: "staff_clear" },
      });

      expect(await statusOf(() => postReopen(theirs.tableId, { session: theirs.sessionId }))).toBe(404);
      expect(await statusOf(() => postReopen(mine.tableId, { session: theirs.sessionId }))).toBe(409);
      expect((await sessionRow(theirs.sessionId)).status).toBe("closed");
    },
  );

  it("is a 409 that says why once the 15 minutes have passed or a new party has opened the table", async () => {
    session.identity = aStaff.key;
    const late = await plantClosedTable(fixtures.a, 16);
    const refused = await postReopen(late.tableId, { session: late.sessionId });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/15 minutes/);
    expect((await sessionRow(late.sessionId)).status).toBe("closed");

    const taken = await plantClosedTable(fixtures.a, 5);
    await owner.db.insert(tableSessions).values({ restaurantId: fixtures.a.restaurantId, tableId: taken.tableId });
    const superseded = await postReopen(taken.tableId, { session: taken.sessionId });
    expect(superseded.status).toBe(409);
    expect((await superseded.json()).error).toMatch(/new party/);
    expect((await sessionRow(taken.sessionId)).status).toBe("closed");

    const twice = await plantClosedTable(fixtures.a);
    expect((await postReopen(twice.tableId, { session: twice.sessionId })).status).toBeLessThan(400);
    const again = await postReopen(twice.tableId, { session: twice.sessionId });
    expect(again.status).toBe(409);
    expect((await again.json()).error).toMatch(/changed/);
  });

  it("is a 400 without a session, a 404 for a malformed or unknown table, and a 401 signed out, changing nothing", async () => {
    const { tableId, sessionId } = await plantClosedTable(fixtures.a);
    session.identity = aStaff.key;
    expect((await postReopen(tableId, {})).status).toBe(400);
    expect((await postReopen(tableId, { session: "not-a-uuid" })).status).toBe(400);
    for (const id of ["not-a-uuid", "'; drop table table_sessions; --", crypto.randomUUID()]) {
      expect(await statusOf(() => postReopen(id, { session: sessionId }))).toBe(404);
    }

    session.identity = "";
    expect(await statusOf(() => postReopen(tableId, { session: sessionId }))).toBe(401);
    expect((await sessionRow(sessionId)).status).toBe("closed");
  });
});

describe("the guest's cancel", () => {
  const MINUTE = 60_000;
  /** A booking far enough ahead to cancel, on a restaurant of its own. */
  async function booked() {
    const { restaurantId, tableIds } = await bookableRestaurant(owner.db);
    const start = new Date(Date.now() + 300 * MINUTE).toISOString();
    const row = aBooking(restaurantId, tableIds[0], start, new Date(Date.now() + 390 * MINUTE).toISOString());
    await owner.db.insert(bookings).values(row);
    return { restaurantId, token: row.manageToken };
  }
  const statusIn = async (restaurantId: string) =>
    (await bookingsOf(owner.db, restaurantId))[0].status;

  it("needs no session", async () => {
    session.identity = "";
    const { restaurantId, token } = await booked();

    expect(await statusOf(() => postCancel(token))).toBe(200);
    expect(await statusIn(restaurantId)).toBe("cancelled");
  });

  it("is a 404 for an unknown token, and for a NUL in one", async () => {
    session.identity = "";
    expect(await statusOf(() => postCancel("no-such-token"))).toBe(404);
    expect(await statusOf(() => postCancel("a\0b"))).toBe(404);
  });

  it("a restaurant id in the query, headers or body can't stand in for the token", async () => {
    session.identity = aOwner.key;
    const { restaurantId } = await booked();
    const id = fixtures.a.restaurantId;
    const body = new FormData();
    body.set("restaurantId", id);
    body.set("restaurant_id", id);

    expect(
      await statusOf(() =>
        postCancel("no-such-token", {
          query: `?restaurantId=${id}`,
          headers: { "x-restaurant-id": id },
          body,
        }),
      ),
    ).toBe(404);
    expect(await statusIn(restaurantId)).toBe("confirmed");
  });

  it("restaurant B's token cancels B's booking only, whoever is signed in", async () => {
    session.identity = aOwner.key;
    const mine = await booked();
    const theirs = await booked();

    const response = await postCancel(theirs.token, {
      query: `?restaurantId=${mine.restaurantId}`,
      headers: { "x-restaurant-id": mine.restaurantId },
    });

    expect(response.status).toBe(200);
    expect(await statusIn(theirs.restaurantId)).toBe("cancelled");
    expect(await statusIn(mine.restaurantId)).toBe("confirmed");
  });

  it("one restaurant's token is a 404 for a booking of another's: nothing crosses", async () => {
    session.identity = "";
    const aBooked = await owner.db
      .select()
      .from(bookings)
      .where(eq(bookings.manageToken, fixtureManageToken("a")));

    const response = await postCancel(fixtureManageToken("b"));

    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain("Restaurant A");
    const [stillThere] = await owner.db
      .select()
      .from(bookings)
      .where(eq(bookings.manageToken, fixtureManageToken("a")));
    expect(stillThere).toEqual(aBooked[0]);
    // Restore B's, which the cancel above spent.
    await owner.db
      .update(bookings)
      .set({ status: "confirmed", cancelledBy: null, cancelledAt: null })
      .where(eq(bookings.manageToken, fixtureManageToken("b")));
  });
});

describe("the day list", () => {
  const screen = async () => {
    const { BookingsScreen } = await import("@/app/dashboard/bookings/bookings-screen");
    return renderToStaticMarkup(await BookingsScreen({ searchParams: Promise.resolve({}) }));
  };

  const today = () => localToday(new Date(), "Africa/Harare");

  /** A booking today on restaurant B's harness table, gone again however the test ends. */
  async function withBookingInB(run: () => Promise<void>) {
    const name = `Guest of B ${crypto.randomUUID()}`;
    const row = {
      ...aBooking(
        fixtures.b.restaurantId,
        fixtures.b.tableId,
        `${today()}T10:00:00Z`,
        `${today()}T11:00:00Z`,
      ),
      guestName: name,
    };
    await owner.db.insert(bookings).values(row);
    try {
      await run();
    } finally {
      await owner.db.delete(bookings).where(eq(bookings.guestName, name));
    }
    return name;
  }

  it("needs a session", async () => {
    session.identity = "";
    expect(await statusOf(screen)).toBe(401);
  });

  it("shows each restaurant its own bookings, to owners and staff alike", async () => {
    let seenByB = "";
    let seenByBStaff = "";
    let seenByA = "";
    const name = await withBookingInB(async () => {
      session.identity = bOwner.key;
      seenByB = await screen();
      session.identity = bStaff.key;
      seenByBStaff = await screen();
      session.identity = aOwner.key;
      seenByA = await screen();
    });

    expect(seenByB).toContain(name);
    expect(seenByBStaff).toContain(name);
    expect(seenByA).not.toContain(name);
  });
});

describe("the booking metrics", () => {
  // The metrics have no route of their own: they are a section of the owner's
  // dashboard and of the admin console (S-28), so what's held here is that a
  // restaurant's session sees its own numbers and that nobody else's reach it.
  const dashboard = async () => {
    const { Dashboard } = await import("@/app/dashboard/dashboard");
    return renderToStaticMarkup(await Dashboard());
  };
  const metricsText = (html: string) =>
    (html.split("Booking results")[1] ?? "").split("</dl>")[0].replace(/<[^>]+>/g, " ").replaceAll("&#x27;", "'").replace(/\s+/g, " ");

  /** Three no-shows made online in B, gone again however the test ends. */
  async function withNoShowsInB(run: () => Promise<void>) {
    const name = `Metrics guest of B ${crypto.randomUUID()}`;
    const days = ["2027-02-01", "2027-02-02", "2027-02-03"];
    await owner.db.insert(bookings).values(
      days.map((day) => ({
        ...aBooking(fixtures.b.restaurantId, fixtures.b.tableId, `${day}T10:00:00Z`, `${day}T11:00:00Z`),
        guestName: name,
        status: "no_show" as const,
      })),
    );
    try {
      await run();
    } finally {
      await owner.db.delete(bookings).where(eq(bookings.guestName, name));
    }
  }

  it("restaurant A's owner doesn't see restaurant B's bookings in its numbers, and B's owner does", async () => {
    session.identity = aOwner.key;
    const before = metricsText(await dashboard());
    let seenByA = "";
    let seenByB = "";

    await withNoShowsInB(async () => {
      session.identity = aOwner.key;
      seenByA = metricsText(await dashboard());
      session.identity = bOwner.key;
      seenByB = metricsText(await dashboard());
    });

    expect(before).toContain("No-show rate");
    expect(seenByA).toBe(before);
    expect(seenByB).toContain("finished bookings");
    expect(seenByB).not.toBe(seenByA);
  });

  it("is for owners: restaurant staff get no numbers", async () => {
    for (const identity of [aStaff, bStaff]) {
      session.identity = identity.key;
      expect(await dashboard()).not.toContain("Booking results");
    }
  });

  it("is a 403 for a platform admin who hasn't entered a restaurant, and a 401 with no session", async () => {
    session.identity = devPlatformAdmin.key;
    expect(await statusOf(dashboard)).toBe(403);
    session.identity = "";
    expect(await statusOf(dashboard)).toBe(401);
  });

  it("is a 403 on the admin console for every restaurant identity: the per-restaurant numbers there are the admin's alone", async () => {
    const { AdminConsole } = await import("@/app/admin/admin-console");
    for (const identity of devIdentities) {
      session.identity = identity.key;
      expect(await statusOf(() => AdminConsole())).toBe(403);
    }
  });
});

describe("harness coverage", () => {
  const appDirectory = join(process.cwd(), "src", "app");
  const methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];

  const appFiles = readdirSync(appDirectory, {
    recursive: true,
    encoding: "utf8",
  }).filter((file) => !/\.test\.tsx?$/.test(file));

  const routePath = (file: string) =>
    `/${file.split(sep).slice(0, -1).join("/")}`;

  const pagesWithParams = appFiles.filter(
    (file) => /(^|\/)page\.tsx?$/.test(file) && file.includes("["),
  );

  it("every route handler in src/app is in the harness", async () => {
    const found: string[] = [];
    for (const file of appFiles.filter((file) => /(^|\/)route\.tsx?$/.test(file))) {
      const handlers: Record<string, unknown> = await import(
        /* @vite-ignore */ join(appDirectory, file)
      );
      for (const method of methods) {
        if (handlers[method]) found.push(`${method} ${routePath(file)}`);
      }
    }
    found.push(...pagesWithParams.map((file) => `PAGE ${routePath(file)}`));

    const covered = [
      ...routes.map((route) => route.name),
      ...adminRoutes.map((route) => route.name),
      ...sessionRoutes.map((route) => route.name),
      ...publicRoutes.map((route) => route.name),
      guestConfirm,
      guestCancel,
      tableScan,
      tableOrder,
      kitchenChanges,
      floorPoll,
      tableTracker,
      tableWaiter,
      ...outsideTheHarness,
    ];
    expect(found.sort()).toEqual(covered.sort());
  });

  it("no page takes an id but a public one and no Server Function exists that the harness doesn't know about", () => {
    // The only pages with params so far are public, in `publicRoutes`, and take a
    // slug. The first to take an id needs a way in: add a TenantRoute that calls it (the floor's detail page is one).
    const pagesWithIds = pagesWithParams.filter(
      (file) =>
        ![...publicRoutes, ...routes].some((route) => route.name === `PAGE ${routePath(file)}`) &&
        !outsideTheHarness.includes(`PAGE ${routePath(file)}`),
    );
    const serverFunctions = appFiles.filter(
      (file) =>
        /\.tsx?$/.test(file) &&
        readFileSync(join(appDirectory, file), "utf8").includes("use server"),
    );
    expect([...pagesWithIds, ...serverFunctions]).toEqual([]);
  });

  it("only the platform-admin seam calls the privileged functions", () => {
    const sourceDirectory = join(process.cwd(), "src");
    // Any platform_ name followed by a bracket, so a new function is caught
    // without being listed here, and a comment or table that only names one isn't.
    // platform_admin_id_by_email is the sign-in lookup: no admin exists yet.
    const privilegedCall = /\bplatform_(?!admin_id_by_email\b)\w+\s*\(/;
    const callers = readdirSync(sourceDirectory, {
      recursive: true,
      encoding: "utf8",
    }).filter(
      (file) =>
        /\.tsx?$/.test(file) &&
        !/\.test\.tsx?$/.test(file) &&
        privilegedCall.test(readFileSync(join(sourceDirectory, file), "utf8")),
    );
    expect(callers).toEqual([join("lib", "tenant", "platform-admin.ts")]);
  });

  it("only the public seam calls the token lookups", () => {
    const sourceDirectory = join(process.cwd(), "src");
    const callers = readdirSync(sourceDirectory, {
      recursive: true,
      encoding: "utf8",
    }).filter(
      (file) =>
        /\.tsx?$/.test(file) &&
        !/\.test\.tsx?$/.test(file) &&
        /restaurant_id_by_/.test(readFileSync(join(sourceDirectory, file), "utf8")),
    );
    expect(callers).toEqual([join("lib", "tenant", "public.ts")]);
  });

  it("only the admin seam opens the admin login", () => {
    const sourceDirectory = join(process.cwd(), "src");
    const openers = readdirSync(sourceDirectory, {
      recursive: true,
      encoding: "utf8",
    }).filter(
      (file) =>
        /\.tsx?$/.test(file) &&
        !/\.test\.tsx?$/.test(file) &&
        /getAdminDb\(|authDatabase\(|DATABASE_URL_ADMIN/.test(
          readFileSync(join(sourceDirectory, file), "utf8"),
        ),
    );
    expect(openers.sort()).toEqual(
      [
        join("db", "admin.ts"),
        join("lib", "auth", "code-limit.ts"),
        join("lib", "auth", "database.ts"),
        join("lib", "auth", "identity.ts"),
        join("lib", "auth", "index.ts"),
        join("lib", "env.ts"),
        join("lib", "tenant", "admin-entry.ts"),
        join("lib", "tenant", "platform-admin.ts"),
      ].sort(),
    );
  });

  it("only sign-in opens staff sign-in's login", () => {
    const sourceDirectory = join(process.cwd(), "src");
    const openers = readdirSync(sourceDirectory, {
      recursive: true,
      encoding: "utf8",
    }).filter(
      (file) =>
        /\.tsx?$/.test(file) &&
        !/\.test\.tsx?$/.test(file) &&
        /getStaffAuthDb\(|DATABASE_URL_STAFF_AUTH/.test(
          readFileSync(join(sourceDirectory, file), "utf8"),
        ),
    );
    expect(openers.sort()).toEqual(
      [
        join("db", "staff-auth.ts"),
        join("lib", "auth", "database.ts"),
        join("lib", "auth", "identity.ts"),
        join("lib", "env.ts"),
      ].sort(),
    );
  });

  it("identities really are in the restaurants the tests assume", () => {
    expect(findDevIdentity("a-owner")?.restaurantId).toBe(fixtures.a.restaurantId);
    expect(findDevIdentity("b-owner")?.restaurantId).toBe(fixtures.b.restaurantId);
    expect(fixtures.a.restaurantId).not.toBe(fixtures.b.restaurantId);
  });
});
