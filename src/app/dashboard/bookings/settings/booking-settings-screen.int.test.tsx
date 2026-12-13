import { eq, inArray, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as savePeriod } from "@/app/api/bookings/periods/[periodId]/route";
import { POST as removeClosure } from "@/app/api/bookings/closures/[closureId]/delete/route";
import { POST as addClosure } from "@/app/api/bookings/closures/route";
import { POST as copyPeriod } from "@/app/api/bookings/periods/[periodId]/copy/route";
import { POST as addPeriod } from "@/app/api/bookings/periods/route";
import { POST as saveRules } from "@/app/api/bookings/settings/route";
import { POST as setEnabled } from "@/app/api/bookings/settings/enabled/route";
import { addDays, localToday } from "@/lib/booking-engine";
import { bookingSettings, closures, diningTables, restaurants, servicePeriods, staff } from "@/db/schema";
import { getEnv } from "@/lib/env";
import { FORM_FETCH_HEADER } from "@/lib/form-response";
import type { TenantContext } from "@/lib/tenant";
import {
  openOwnerDatabase,
  testDatabaseSettings,
} from "../../../../../test/integration/database";
import { statusOf } from "../../../../../test/integration/http";
import { BookingSettingsScreen } from "./booking-settings-screen";

/**
 * The booking settings screen and the routes behind it, on a restaurant of
 * their own. Faked: who's asking (access.int.test.ts covers the real seam) and
 * the App Router context the client form expects.
 */
const session = vi.hoisted(() => ({ tenant: undefined as unknown }));

vi.mock("@/lib/tenant", async (original) => ({
  ...(await original<typeof import("@/lib/tenant")>()),
  getTenantContext: async () => session.tenant as TenantContext,
}));

/** Each audited write, as the platform admin's log would have it; or a deadlock, with a real SQLSTATE. */
const audit = vi.hoisted(() => ({ deadlocks: false, entities: [] as unknown[] }));
vi.mock("@/lib/tenant/audit", async (original) => {
  const actual = await original<typeof import("@/lib/tenant/audit")>();
  return {
    ...actual,
    recordAdminAction: async (...args: Parameters<typeof actual.recordAdminAction>) => {
      if (audit.deadlocks) {
        await args[0].execute(sql`do $$ begin raise exception 'deadlock detected' using errcode = '40P01'; end $$`);
      }
      audit.entities.push(args[2].entityId);
      return actual.recordAdminAction(...args);
    },
  };
});

vi.mock("next/cache", () => ({ revalidateTag: () => {} }));

vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh() {} }),
}));

// A client form's props never reach static markup, so what it would ask once
// clicked (the dialog's question and what it says will happen) is surfaced here
// beside the real form.
vi.mock("../../action-form", async (original) => {
  const { ActionForm } = await original<typeof import("../../action-form")>();
  const asked = ({ confirmation }: React.ComponentProps<typeof ActionForm>) =>
    typeof confirmation === "object"
      ? [confirmation.title, confirmation.description].filter(Boolean).join(" ")
      : confirmation;
  return {
    ActionForm: (props: React.ComponentProps<typeof ActionForm>) => (
      <div data-confirmation={asked(props)}>
        <ActionForm {...props} />
      </div>
    ),
  };
});

const owner = openOwnerDatabase();
const created: string[] = [];
let tenant: TenantContext;

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", testDatabaseSettings().connectionString);
});

afterAll(async () => {
  await owner.db.delete(closures).where(inArray(closures.restaurantId, created));
  await owner.db.delete(servicePeriods).where(inArray(servicePeriods.restaurantId, created));
  await owner.db.delete(diningTables).where(inArray(diningTables.restaurantId, created));
  // The restaurants stay behind: one with an owner can't lose it (S-26).
  await owner.pool.end();
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  const restaurantId = crypto.randomUUID();
  const staffId = crypto.randomUUID();
  await owner.db.insert(restaurants).values({
    id: restaurantId,
    name: "Mama's Kitchen",
    slug: `booking-screen-${restaurantId}`,
    menuToken: restaurantId,
    currencyMode: "usd_only",
  });
  await owner.db.insert(staff).values({
    id: staffId,
    restaurantId,
    email: `${staffId}@example.test`,
    displayName: "First Owner",
    role: "owner",
  });
  created.push(restaurantId);
  tenant = { restaurantId, staffId, role: "owner" };
  session.tenant = tenant;
});

const post = (path: string, fields: Record<string, string> = {}, headers: Record<string, string> = {}) => {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  return new NextRequest(new URL(path, "http://localhost:3000"), { method: "POST", body, headers });
};

const periodParams = (periodId: string) => ({ params: Promise.resolve({ periodId }) });
const screen = async () => renderToStaticMarkup(await BookingSettingsScreen());

const lunch = { name: "Lunch", weekday: "1", opensAt: "12:00", lastBookingAt: "14:00", closesAt: "15:00" };

const periods = () =>
  owner.db
    .select()
    .from(servicePeriods)
    .where(eq(servicePeriods.restaurantId, tenant.restaurantId));

const settingsRow = async () =>
  (
    await owner.db
      .select()
      .from(bookingSettings)
      .where(eq(bookingSettings.restaurantId, tenant.restaurantId))
  )[0];

const deleteConfirmation = (html: string, periodId: string) =>
  new RegExp(`data-confirmation="([^"]*)"><form[^>]*action="/api/bookings/periods/${periodId}/delete"`).exec(
    html,
  )?.[1];

/** Everything the gate asks for, and booking turned on. */
async function turnBookingOn() {
  await owner.db
    .update(restaurants)
    .set({ contactPhone: "+263771234567" })
    .where(eq(restaurants.id, tenant.restaurantId));
  await addPeriod(post("/api/bookings/periods", lunch));
  await owner.db.insert(diningTables).values({
    restaurantId: tenant.restaurantId,
    label: "1",
    capacity: 2,
    qrToken: crypto.randomUUID().replaceAll("-", "").slice(0, 22),
  });
  await setEnabled(post("/api/bookings/settings/enabled", { enabled: "true" }));
}

describe("/dashboard/bookings/settings", () => {
  it.each([
    ["on", true],
    ["off, so it still explains a switch-off", false],
  ])("names all four ways booking switches itself off while it's %s", async (_name, on) => {
    if (on) await turnBookingOn();

    const html = await screen();

    expect(html).toContain("switches itself off");
    expect(html).toContain("delete the last service period");
    expect(html).toContain("archive the last table");
    expect(html).toContain("walk-ins only");
    expect(html).toContain("clear the contact phone");
  });

  it("warns before deleting the last service period while booking is on", async () => {
    await turnBookingOn();
    const [{ id }] = await periods();

    expect(deleteConfirmation(await screen(), id)).toContain("online booking will switch off");
  });

  it("doesn't warn about a delete that can't switch booking off", async () => {
    await addPeriod(post("/api/bookings/periods", lunch));
    const [{ id }] = await periods();

    expect(deleteConfirmation(await screen(), id)).not.toContain("switch off");
  });

  it("doesn't warn while another service period remains", async () => {
    await turnBookingOn();
    await addPeriod(post("/api/bookings/periods", { ...lunch, weekday: "2" }));
    const [{ id }] = await periods();

    expect(deleteConfirmation(await screen(), id)).not.toContain("switch off");
  });

  it("gives the booking link and its QR code, for this restaurant's slug", async () => {
    const link = `${getEnv().NEXT_PUBLIC_APP_URL.replace(/\/+$/, "")}/r/booking-screen-${tenant.restaurantId}/book`;

    const html = await screen();

    expect(html).toContain(`value="${link}"`);
    expect(html).toMatch(/<svg[\s\S]*<\/svg>/);
  });

  it("gives another restaurant's session its own link, never this one's", async () => {
    const other = crypto.randomUUID();
    await owner.db.insert(restaurants).values({
      id: other,
      name: "Somewhere else",
      slug: `booking-screen-${other}`,
      menuToken: other,
      currencyMode: "usd_only",
    });
    created.push(other);
    session.tenant = { restaurantId: other, staffId: tenant.staffId, role: "owner" };

    const html = await screen();

    expect(html).toContain(`/r/booking-screen-${other}/book`);
    expect(html).not.toContain(`/r/booking-screen-${tenant.restaurantId}/book`);
  });

  it("says guests will see that booking is off, until it's turned on", async () => {
    expect(await screen()).toContain("Guests who open the link will see that online booking is off");

    await turnBookingOn();

    expect(await screen()).not.toContain("Guests who open the link will see that online booking is off");
  });

  it("refuses staff with forbidden(), before any data renders", async () => {
    session.tenant = { ...tenant, role: "staff" };

    expect(await statusOf(() => BookingSettingsScreen())).toBe(403);
  });

  it("starts with booking off, what's missing, and the defaults filled in", async () => {
    const html = await screen();

    expect(html).toContain("Online booking is off");
    expect(html).toContain("add at least one service period");
    expect(html).toContain("add a table that can be booked online");
    expect(html).toContain("contact phone");
    expect(html).toContain("Turn online booking on");
    expect(html).toContain('name="slotIntervalMinutes"');
    expect(html).toMatch(/name="sittingMinutes"[^>]*value="90"/);
    expect(html).toMatch(/name="maxActiveBookingsPerPhone"[^>]*value="2"/);
  });

  it("says which timezone the times are in", async () => {
    await owner.db
      .update(restaurants)
      .set({ timezone: "Africa/Johannesburg" })
      .where(eq(restaurants.id, tenant.restaurantId));

    expect(await screen()).toContain("Africa/Johannesburg");
  });

  it("lists a day's periods with their times, and an add form for every day", async () => {
    await addPeriod(post("/api/bookings/periods", lunch));

    const html = await screen();

    expect(html).toContain("Monday");
    expect(html).toContain('value="Lunch"');
    expect(html).toContain('value="12:00"');
    expect(html).toContain('value="14:00"');
    expect(html).toContain('value="15:00"');
    expect(html.match(/action="\/api\/bookings\/periods"/g)).toHaveLength(7);
    // Seven forms of the same controls, so each button says which day it is for.
    expect(html).toContain('Add period<span class="sr-only"> on Sunday</span>');
    expect(html.replaceAll("<!-- -->", "")).toContain('Delete<span class="sr-only"> Lunch on Monday</span>');
  });

  it("stops listing what's missing once it all exists, and offers to turn booking off when it's on", async () => {
    await owner.db
      .update(restaurants)
      .set({ contactPhone: "+263771234567" })
      .where(eq(restaurants.id, tenant.restaurantId));
    await addPeriod(post("/api/bookings/periods", lunch));
    await owner.db.insert(diningTables).values({
      restaurantId: tenant.restaurantId,
      label: "1",
      capacity: 2,
      qrToken: "a".repeat(22),
    });
    expect(await screen()).not.toContain("Before you can turn it on");

    await setEnabled(post("/api/bookings/settings/enabled", { enabled: "true" }));
    const html = await screen();

    expect(html).toContain("Online booking is on");
    expect(html).toContain("Turn online booking off");
  });
});

describe("the settings screen's guidance (#109)", () => {
  it("links each missing gate item to where it is fixed", async () => {
    const html = await screen();

    expect(html).toContain('href="#service-periods"');
    expect(html).toContain('href="/dashboard/tables"');
    expect(html).toContain('href="/dashboard/settings"');
    expect(html).toContain("Go to Restaurant settings");
  });

  it("explains each rule beside its field, and says what a save changes", async () => {
    const html = await screen();

    expect(html).toContain("Guests can cancel online until this long before the booking");
    expect(html).toContain("Time kept free after each sitting");
    expect(html).not.toContain("Changes apply to bookings made from now on.");
  });

  it("keeps the enable button from stretching: the refusal sits under it, not beside", async () => {
    expect(await screen()).toMatch(/action="\/api\/bookings\/settings\/enabled"[\s\S]*?<fieldset[^>]*items-start/);
  });

  it("offers to copy each period to the other six days, never its own", async () => {
    await addPeriod(post("/api/bookings/periods", lunch));
    const [{ id }] = await periods();

    const html = await screen();

    expect(html).toContain(`action="/api/bookings/periods/${id}/copy"`);
    const form = html.slice(html.indexOf(`/periods/${id}/copy`));
    const boxes = form.slice(0, form.indexOf("</form>")).match(/name="weekdays" value="\d"/g);
    expect(boxes).toHaveLength(6);
    expect(boxes).not.toContain('name="weekdays" value="1"');
    expect(html).toContain("nothing is copied");
  });
});

describe("saving rules that ask first (#109)", () => {
  const rules = {
    slotIntervalMinutes: "15",
    sittingMinutes: "90",
    largePartySize: "6",
    largePartySittingMinutes: "60",
    bufferMinutes: "15",
    minLeadMinutes: "60",
    maxDaysAhead: "30",
    maxOnlinePartySize: "8",
    guestCancelCutoffMinutes: "120",
    maxActiveBookingsPerPhone: "2",
  };

  it("answers 409 with the warning and saves nothing, then saves once confirmed", async () => {
    const asked = await saveRules(
      post("/api/bookings/settings", rules, { "x-form-fetch": "1" }),
    );

    expect(asked.status).toBe(409);
    const body = await asked.json();
    expect(body.confirm.warnings).toHaveLength(1);
    expect(body.confirm.warnings[0]).toContain("60 minutes");
    expect((await settingsRow()).largePartySize).toBe(5);

    const saved = await saveRules(post("/api/bookings/settings", { ...rules, confirmed: "1" }));
    expect(saved.status).toBe(303);
    expect(await settingsRow()).toMatchObject({ largePartySize: 6, largePartySittingMinutes: 60 });
  });

  it("saves a sensible pair without asking", async () => {
    const saved = await saveRules(
      post("/api/bookings/settings", { ...rules, largePartySittingMinutes: "120" }),
    );

    expect(saved.status).toBe(303);
  });
});

describe("copying a period to other days (#109)", () => {
  const copy = (id: string, days: string[]) => {
    const body = new FormData();
    for (const day of days) body.append("weekdays", day);
    return copyPeriod(
      new NextRequest(new URL(`/api/bookings/periods/${id}/copy`, "http://localhost:3000"), {
        method: "POST",
        body,
        headers: { [FORM_FETCH_HEADER]: "1" },
      }),
      periodParams(id),
    );
  };
  const onDays = async () => (await periods()).map((p) => p.weekday).sort();

  it("adds the same name and times on each chosen day", async () => {
    await addPeriod(post("/api/bookings/periods", lunch));
    const [{ id }] = await periods();

    const response = await copy(id, ["2", "3", "5"]);

    expect(response.status).toBe(204);
    expect(await onDays()).toEqual([1, 2, 3, 5]);
    expect((await periods()).filter((p) => p.weekday === 5)[0]).toMatchObject({
      name: "Lunch",
      opensAt: "12:00:00",
      lastBookingAt: "14:00:00",
      closesAt: "15:00:00",
    });
  });

  it("adds the days in one order, however they were ticked, so two copies can't cross", async () => {
    await addPeriod(post("/api/bookings/periods", lunch));
    const [{ id }] = await periods();
    audit.entities = [];

    await copy(id, ["5", "2", "0"]);

    const weekdays = new Map((await periods()).map((p) => [p.id as unknown, p.weekday]));
    expect(audit.entities.map((entity) => weekdays.get(entity))).toEqual([0, 2, 5]);
  });

  it("answers a deadlock between two copies with the 409, and copies nothing", async () => {
    await addPeriod(post("/api/bookings/periods", lunch));
    const [{ id }] = await periods();
    audit.deadlocks = true;
    try {
      const response = await copy(id, ["2"]);

      expect(response.status).toBe(409);
      expect((await response.json()).error).toContain("Nothing was copied");
    } finally {
      audit.deadlocks = false;
    }
    expect(await onDays()).toEqual([1]);
  });

  it("copies nothing at all if one chosen day overlaps, and names the day", async () => {
    await addPeriod(post("/api/bookings/periods", lunch));
    await addPeriod(
      post("/api/bookings/periods", { ...lunch, weekday: "3", name: "Brunch", opensAt: "11:00", lastBookingAt: "12:00", closesAt: "13:00" }),
    );
    const source = (await periods()).find((p) => p.weekday === 1)!;

    const response = await copy(source.id, ["2", "3", "4"]);

    expect(response.status).toBe(409);
    const { error } = await response.json();
    expect(error).toContain("Nothing was copied");
    expect(error).toContain("Wednesday (Brunch)");
    expect(await onDays()).toEqual([1, 3]);
  });

  it("lets a period that only touches another be copied", async () => {
    await addPeriod(post("/api/bookings/periods", lunch));
    await addPeriod(
      post("/api/bookings/periods", { ...lunch, weekday: "2", name: "Dinner", opensAt: "15:00", lastBookingAt: "20:00", closesAt: "22:00" }),
    );
    const source = (await periods()).find((p) => p.weekday === 1)!;

    expect((await copy(source.id, ["2"])).status).toBe(204);
    expect(await onDays()).toEqual([1, 2, 2]);
  });

  it("refuses no days, a bad day, and only the period's own day", async () => {
    await addPeriod(post("/api/bookings/periods", lunch));
    const [{ id }] = await periods();

    expect((await copy(id, [])).status).toBe(400);
    expect((await copy(id, ["9"])).status).toBe(400);
    expect((await copy(id, ["1"])).status).toBe(400);
    expect(await onDays()).toEqual([1]);
  });

  it("can't copy another restaurant's period, or copy into it", async () => {
    await addPeriod(post("/api/bookings/periods", lunch));
    const [{ id }] = await periods();
    const other = crypto.randomUUID();
    await owner.db.insert(restaurants).values({
      id: other,
      name: "Somewhere else",
      slug: `booking-screen-${other}`,
      menuToken: other,
      currencyMode: "usd_only",
    });
    created.push(other);
    session.tenant = { restaurantId: other, staffId: tenant.staffId, role: "owner" };

    expect(await statusOf(() => copy(id, ["2"]))).toBe(404);
    expect(await onDays()).toEqual([1]);
    expect(
      await owner.db.select().from(servicePeriods).where(eq(servicePeriods.restaurantId, other)),
    ).toHaveLength(0);
  });

  it("is for owners, and a malformed id is a 404", async () => {
    session.tenant = { ...tenant, role: "staff" };
    expect(await statusOf(() => copy(crypto.randomUUID(), ["2"]))).toBe(403);
    session.tenant = tenant;
    expect(await statusOf(() => copy("nope", ["2"]))).toBe(404);
  });
});

describe("the booking routes", () => {
  it("refuse staff before reading the body", async () => {
    session.tenant = { ...tenant, role: "staff" };
    const id = crypto.randomUUID();

    expect(await statusOf(() => saveRules(post("/api/bookings/settings")))).toBe(403);
    expect(await statusOf(() => setEnabled(post("/api/bookings/settings/enabled")))).toBe(403);
    expect(await statusOf(() => addPeriod(post("/api/bookings/periods", lunch)))).toBe(403);
    expect(
      await statusOf(() => savePeriod(post(`/api/bookings/periods/${id}`), periodParams(id))),
    ).toBe(403);
  });

  it("saves the rules and sends a plain post back to the page, or a 204 to the form", async () => {
    const rules = {
      slotIntervalMinutes: "30",
      sittingMinutes: "60",
      largePartySize: "6",
      largePartySittingMinutes: "100",
      bufferMinutes: "5",
      minLeadMinutes: "30",
      maxDaysAhead: "14",
      maxOnlinePartySize: "10",
      guestCancelCutoffMinutes: "60",
      maxActiveBookingsPerPhone: "3",
    };

    const plain = await saveRules(post("/api/bookings/settings", rules));
    expect(plain.status).toBe(303);
    expect(plain.headers.get("Location")).toBe("/dashboard/bookings/settings");
    const fetched = await saveRules(
      post("/api/bookings/settings", rules, { [FORM_FETCH_HEADER]: "1" }),
    );
    expect(fetched.status).toBe(204);

    expect(await settingsRow()).toMatchObject({
      slotIntervalMinutes: 30,
      sittingMinutes: 60,
      maxDaysAhead: 14,
      maxActiveBookingsPerPhone: 3,
      enabled: false,
    });
  });

  it("refuses a bad rule with a 400 that names it and saves none of them", async () => {
    const response = await saveRules(
      post("/api/bookings/settings", {
        slotIntervalMinutes: "20",
        sittingMinutes: "0",
        largePartySize: "5",
        largePartySittingMinutes: "120",
        bufferMinutes: "15",
        minLeadMinutes: "60",
        maxDaysAhead: "30",
        maxOnlinePartySize: "8",
        guestCancelCutoffMinutes: "120",
        maxActiveBookingsPerPhone: "2",
      }),
    );

    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("Sitting length");
    expect((await settingsRow()).slotIntervalMinutes).toBe(15);
  });

  it("can't turn booking on while something's missing: a 409 that says what", async () => {
    const response = await setEnabled(post("/api/bookings/settings/enabled", { enabled: "true" }));

    expect(response.status).toBe(409);
    const { error } = await response.json();
    expect(error).toContain("service period");
    expect(error).toContain("table");
    expect(error).toContain("contact phone");
    expect((await settingsRow()).enabled).toBe(false);
  });

  it.each(["", "yes", "TRUE"])("refuses enabled = %j with a 400", async (enabled) => {
    const response = await setEnabled(post("/api/bookings/settings/enabled", { enabled }));

    expect(response.status).toBe(400);
  });

  it("adds a period, refuses an overlapping one with a 409 and times out of order with a 400", async () => {
    expect((await addPeriod(post("/api/bookings/periods", lunch))).status).toBe(303);

    const overlap = await addPeriod(
      post("/api/bookings/periods", { ...lunch, name: "Brunch", opensAt: "11:00", lastBookingAt: "12:00", closesAt: "13:00" }),
    );
    expect(overlap.status).toBe(409);
    expect((await overlap.json()).error).toContain("overlaps");

    const crossing = await addPeriod(
      post("/api/bookings/periods", { ...lunch, name: "Late", opensAt: "20:00", lastBookingAt: "22:00", closesAt: "01:00" }),
    );
    expect(crossing.status).toBe(400);
    expect(await periods()).toHaveLength(1);
  });

  it("edits a period, and a malformed or unknown id is a 404", async () => {
    await addPeriod(post("/api/bookings/periods", lunch));
    const [period] = await periods();

    const saved = await savePeriod(
      post(`/api/bookings/periods/${period.id}`, { ...lunch, name: "Long lunch", closesAt: "16:00" }),
      periodParams(period.id),
    );

    expect(saved.status).toBe(303);
    expect((await periods())[0]).toMatchObject({ name: "Long lunch", closesAt: "16:00:00" });
    for (const id of ["not-a-uuid", crypto.randomUUID()]) {
      expect(
        await statusOf(() => savePeriod(post(`/api/bookings/periods/${id}`, lunch), periodParams(id))),
      ).toBe(404);
    }
  });
});

describe("closures on the settings screen", () => {
  const day = (inDays: number) => addDays(localToday(new Date(), "Africa/Harare"), inDays);
  const closuresOf = () =>
    owner.db.select().from(closures).where(eq(closures.restaurantId, tenant.restaurantId));
  const removeParams = (closureId: string) => ({ params: Promise.resolve({ closureId }) });

  it("starts with none, and an add form that says what the dates and times mean", async () => {
    const html = await screen();

    expect(html).toContain("No upcoming closures.");
    expect(html).toContain('action="/api/bookings/closures"');
    expect(html).toContain('name="startDate"');
    expect(html).toContain('name="endDate"');
    expect(html).toContain('name="startTime"');
    expect(html).toContain('name="endTime"');
    expect(html).toContain('name="reason"');
    expect(html).toContain("Africa/Harare");
    // A plain post still works without script, like every other form here.
    expect(html).toMatch(/<form action="\/api\/bookings\/closures" method="post"/);
  });

  it("adds a whole-day closure and a part-day one, and lists them with their reasons on the restaurant's clock", async () => {
    const whole = await addClosure(post("/api/bookings/closures", { startDate: day(10), reason: "Independence Day" }));
    const part = await addClosure(
      post("/api/bookings/closures", { startDate: day(5), startTime: "19:00", endTime: "22:00" }, { [FORM_FETCH_HEADER]: "1" }),
    );
    expect(whole.status).toBe(303);
    expect(whole.headers.get("location")).toBe("/dashboard/bookings/settings");
    expect(part.status).toBe(204);

    const html = await screen();

    expect(html).toContain("19:00 to 22:00");
    expect(html).toContain("Independence Day");
    // Soonest first.
    expect(html.indexOf("19:00 to 22:00")).toBeLessThan(html.indexOf("Independence Day"));
    expect(html.match(/closures\/[0-9a-f-]{36}\/delete/g)).toHaveLength(2);
  });

  it("asks before removing one, and removing it takes it off the list", async () => {
    await addClosure(post("/api/bookings/closures", { startDate: day(10), reason: "Holiday" }));
    const [closure] = await closuresOf();

    const html = await screen();
    expect(html).toMatch(new RegExp(`data-confirmation="Remove the closure on [^"]*Guests will be able to book those times again\\."><form[^>]*action="/api/bookings/closures/${closure.id}/delete"`));

    expect((await removeClosure(post(`/api/bookings/closures/${closure.id}/delete`), removeParams(closure.id))).status).toBe(303);
    expect(await closuresOf()).toEqual([]);
    expect(await screen()).toContain("No upcoming closures.");
  });

  it("refuses staff before reading the body, and a malformed or unknown id is a 404", async () => {
    session.tenant = { ...tenant, role: "staff" };
    expect(await statusOf(() => addClosure(post("/api/bookings/closures", { startDate: day(3) })))).toBe(403);
    expect(await statusOf(() => removeClosure(post("/x"), removeParams(crypto.randomUUID())))).toBe(403);
    session.tenant = tenant;

    expect(await statusOf(() => removeClosure(post("/x"), removeParams("not-a-uuid")))).toBe(404);
    expect(await statusOf(() => removeClosure(post("/x"), removeParams(crypto.randomUUID())))).toBe(404);
    expect(await closuresOf()).toEqual([]);
  });

  it("refuses a closure that can't be, with a 400, and saves nothing", async () => {
    expect((await addClosure(post("/api/bookings/closures", { startDate: "" }))).status).toBe(400);
    expect((await addClosure(post("/api/bookings/closures", { startDate: "9999-12-31" }))).status).toBe(400);
    expect(await closuresOf()).toEqual([]);
  });
});
