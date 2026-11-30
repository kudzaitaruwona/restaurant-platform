import "server-only";
import { and, asc, eq, gte, lt, type SQL, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { notFound } from "next/navigation";
import { z } from "zod";
import { bookings, diningTables, notifications, restaurants, servicePeriods } from "@/db/schema";
import {
  addDays,
  dateLabel,
  instantOf,
  type LocalDate,
  localToday,
  localTime,
  weekdayOf,
} from "@/lib/booking-engine";
import { closuresOnDay } from "@/lib/booking-closures";
import { chooseDay, type DayRow, groupByPeriod } from "@/lib/booking-day-view";
import { finishedTimes } from "@/lib/booking-finish";
import { queueBookingCancelled } from "@/lib/notifications";
import { recordAdminAction, recordAudit } from "@/lib/tenant/audit";
import { type TenantContext, type TenantTransaction, withTenant } from "@/lib/tenant/scope";

/**
 * The staff day view and its actions (spec 04). Owners and staff both use it
 * (S-26), so nothing here checks the role; the restaurant always comes from the
 * context, never from a request.
 */

type Tenant = Pick<TenantContext, "restaurantId">;
type Actor = Pick<TenantContext, "restaurantId" | "staffId" | "platformAdminId">;

const MINUTE = 60_000;
/** How long after its start a confirmed booking shows as Late (spec 04). */
export const LATE_AFTER_MINUTES = 30;
export { HOLD_CAP_MINUTES } from "@/lib/booking-finish";
/** How long before its start a confirmed booking may be seated (#106). */
export const SEAT_EARLY_MINUTES = 60;

/**
 * "18:00" on the restaurant's clock, or "23:30 on Thu 5 Nov" when the instant
 * falls on another of its days than `day`.
 */
function clockOn(instant: Date, timezone: string, day: LocalDate) {
  const time = localTime(instant, timezone);
  const date = localToday(instant, timezone);
  return date === day ? time : `${time} on ${dateLabel(date)}`;
}

// --- reading a day ----------------------------------------------------------

/**
 * One day on the restaurant's calendar: three reads however many bookings the day
 * has (the restaurant's zone, the weekday's periods, the bookings with their
 * tables), grouped in memory. `rawDate` is the query string's, so it's checked.
 */
export function getDayView(tenant: Tenant, rawDate: string | string[] | undefined, now = new Date()) {
  return withTenant(tenant, async (tx) => {
    const [{ timezone }] = await tx
      .select({ timezone: restaurants.timezone })
      .from(restaurants)
      .where(eq(restaurants.id, tenant.restaurantId));
    const today = localToday(now, timezone);
    const { date, refused } = chooseDay(rawDate, today);

    const periods = await tx
      .select({
        name: servicePeriods.name,
        opensAt: servicePeriods.opensAt,
        closesAt: servicePeriods.closesAt,
      })
      .from(servicePeriods)
      .where(
        and(
          eq(servicePeriods.restaurantId, tenant.restaurantId),
          eq(servicePeriods.weekday, weekdayOf(date)),
        ),
      );

    const rows = await tx
      .select({
        id: bookings.id,
        startsAt: bookings.startsAt,
        guestName: bookings.guestName,
        partySize: bookings.partySize,
        table: diningTables.label,
        status: bookings.status,
        note: bookings.guestNote,
        phone: bookings.guestPhone,
        whatsappOptIn: bookings.whatsappOptIn,
        source: bookings.source,
        confirmationStatus: notifications.status,
      })
      .from(bookings)
      .innerJoin(
        diningTables,
        and(
          eq(diningTables.restaurantId, bookings.restaurantId),
          eq(diningTables.id, bookings.tableId),
        ),
      )
      // The booking's WhatsApp confirmation, if one was queued (spec 05): at most
      // one, by UNIQUE (booking_id, kind).
      .leftJoin(
        notifications,
        and(
          eq(notifications.restaurantId, bookings.restaurantId),
          eq(notifications.bookingId, bookings.id),
          eq(notifications.kind, "booking_confirmed"),
        ),
      )
      .where(
        and(
          eq(bookings.restaurantId, tenant.restaurantId),
          gte(bookings.startsAt, instantOf(date, "00:00", timezone)),
          lt(bookings.startsAt, instantOf(addDays(date, 1), "00:00", timezone)),
        ),
      )
      .orderBy(asc(bookings.startsAt), asc(diningTables.label));

    const closed = await closuresOnDay(tx, tenant.restaurantId, date, timezone);

    const lateBefore = now.getTime() - LATE_AFTER_MINUTES * MINUTE;
    // When Seat and No-show open (#106), while they're still closed. The server
    // decides at the tap, on the database's clock; this only keeps the page honest.
    const closedUntil = (status: BookingStatus, opensAt: number) =>
      status === "confirmed" && now.getTime() < opensAt ? clockOn(new Date(opensAt), timezone, date) : null;
    const dayRows: DayRow[] = rows.map(({ startsAt, confirmationStatus, ...row }) => ({
      ...row,
      time: localTime(startsAt, timezone),
      late: row.status === "confirmed" && startsAt.getTime() <= lateBefore,
      seatFrom: closedUntil(row.status, startsAt.getTime() - SEAT_EARLY_MINUTES * MINUTE),
      noShowFrom: closedUntil(row.status, startsAt.getTime()),
      willMessage: row.whatsappOptIn && row.phone !== null,
      // Staff should call a guest still to arrive; once seated, they are here.
      confirmationFailed: row.status === "confirmed" && confirmationStatus === "failed",
    }));

    return {
      date,
      dateLabel: dateLabel(date),
      isToday: date === today,
      /** Before today on the restaurant's calendar: nothing can be booked on it. */
      isPast: date < today,
      /** Closures touching the day, and whether they shut it from first to last instant. */
      closures: closed.closures,
      closedAllDay: closed.wholeDay,
      refused,
      previous: addDays(date, -1),
      next: addDays(date, 1),
      today,
      groups: groupByPeriod(periods, dayRows),
    };
  });
}

// --- the actions ------------------------------------------------------------

type BookingStatus = (typeof bookings.$inferSelect)["status"];

export type ActionOutcome =
  | { outcome: "done" }
  | { outcome: "not_found" }
  /** Someone else got there first, or it was never in a state this applies to. */
  | { outcome: "wrong_status"; status: BookingStatus }
  /** Seat or No-show before its window opens (#106): `from` is when, on the restaurant's clock. */
  | { outcome: "too_early"; to: BookingStatus; from: string }
  /** Finish only: a booking landed on the table in the instant before it was freed. */
  | { outcome: "table_taken" };

/** The id in a booking route. A malformed one is a 404, like an unknown one. */
export async function bookingIdFrom(params: Promise<{ bookingId: string }>) {
  const parsed = z.uuid().safeParse((await params).bookingId);
  if (!parsed.success) notFound();
  return parsed.data;
}

/** The booking a transition changed, with what a follow-on write may need (never shown to anyone). */
type ChangedBooking = { id: string; guestPhone: string | null; whatsappOptIn: boolean };

/**
 * Moves a booking out of `from`, in the one statement: `WHERE status = from` is
 * what makes two staff tapping at once, or a tap racing a guest's cancel, one
 * winner. The loser's UPDATE waits on the row, then finds it no longer matches and
 * changes nothing. Whether it was missing or only in another state is a read after,
 * for the message.
 *
 * `after` writes whatever must commit with the change, in the same transaction.
 *
 * `opens`, for Seat and No-show, is how many minutes before the start the move
 * becomes allowed (#106). It is checked in the same statement against `at`, the
 * database's own now() unless a test passes an instant, so whatever the page
 * showed, no request gets round it. A booking in the right status that the
 * window kept out is answered with when it opens, on the restaurant's clock.
 */
async function transition(
  actor: Actor,
  bookingId: string,
  from: BookingStatus,
  set: PgUpdateSetSource<typeof bookings> & { status: BookingStatus },
  after: (tx: TenantTransaction, changed: ChangedBooking) => Promise<void>,
  window?: { opens: number; now?: Date },
): Promise<ActionOutcome> {
  const at: SQL = window?.now ? sql`${window.now.toISOString()}::timestamptz` : sql`now()`;
  try {
    return await withTenant(actor, async (tx) => {
      const where = and(eq(bookings.restaurantId, actor.restaurantId), eq(bookings.id, bookingId));
      const open = window
        ? sql`${at} >= ${bookings.startsAt} - make_interval(mins => ${window.opens})`
        : undefined;
      const changed = await tx
        .update(bookings)
        .set(set)
        .where(and(where, eq(bookings.status, from), open))
        .returning({
          id: bookings.id,
          guestPhone: bookings.guestPhone,
          whatsappOptIn: bookings.whatsappOptIn,
        });
      if (changed.length === 0) {
        const [current] = await tx
          .select({ status: bookings.status, startsAt: bookings.startsAt, timezone: restaurants.timezone })
          .from(bookings)
          .innerJoin(restaurants, eq(restaurants.id, bookings.restaurantId))
          .where(where);
        if (!current) return { outcome: "not_found" };
        if (window && current.status === from) {
          const opensAt = new Date(current.startsAt.getTime() - window.opens * MINUTE);
          const today = localToday(window.now ?? new Date(), current.timezone);
          return { outcome: "too_early", to: set.status, from: clockOn(opensAt, current.timezone, today) };
        }
        return { outcome: "wrong_status", status: current.status };
      }
      await after(tx, changed[0]);
      return { outcome: "done" };
    });
  } catch (error) {
    // The exclusion constraint, reached only by Finish stretching a hold: see there.
    const cause = (error as { cause?: { code?: string; constraint?: string } } | null)?.cause;
    if (cause?.code === "23P01" && cause.constraint === "bookings_no_overlap") {
      return { outcome: "table_taken" };
    }
    // A Drizzle error's message quotes the statement's parameters.
    throw new Error(`changing a booking failed: ${cause?.code ?? "unknown"}`);
  }
}

/**
 * Spec 01's audit list covers cancellations and moves by staff, so a cancel is
 * recorded for whoever acts, and the other actions only for a platform admin, who
 * is audited for everything inside a tenant (S-28). No guest details go in.
 */
const audited = (actor: Actor, bookingId: string, action: string) =>
  (tx: TenantTransaction) =>
    recordAdminAction(tx, actor, { action, entityType: "booking", entityId: bookingId });

/**
 * Seat opens SEAT_EARLY_MINUTES before the start and stays open (#106): a party
 * may arrive a little early, and a late one is still seated. `now` is the
 * database's now() unless a test passes one.
 */
export const seatBooking = (actor: Actor, bookingId: string, now?: Date) =>
  transition(actor, bookingId, "confirmed", { status: "seated" }, audited(actor, bookingId, "booking.seat"), {
    opens: SEAT_EARLY_MINUTES,
    now,
  });

/**
 * No-show frees the table because the exclusion constraint only counts confirmed,
 * seated and completed bookings. Nothing leads out of no_show, so the table can't
 * be claimed back by a booking coming back to life under someone else's.
 * It opens only once the start has passed (#106): a guest can't fail to turn up
 * before they are due. `now` is the database's now() unless a test passes one.
 */
export const markNoShow = (actor: Actor, bookingId: string, now?: Date) =>
  transition(actor, bookingId, "confirmed", { status: "no_show" }, audited(actor, bookingId, "booking.no_show"), {
    opens: 0,
    now,
  });

/**
 * Cancel *(proposed)* applies to a confirmed booking only: a seated party is at the
 * table (Finish ends that), and the rest are over. Queues the guest's cancellation
 * message in the same transaction (spec 05), whoever the actor, so closures, which
 * make staff cancel each booking in the way, send it too.
 */
export const cancelBooking = (actor: Actor, bookingId: string) =>
  transition(
    actor,
    bookingId,
    "confirmed",
    { status: "cancelled", cancelledBy: "staff", cancelledAt: sql`now()` },
    async (tx, booking) => {
      await recordAudit(tx, actor, {
        action: "booking.cancel",
        entityType: "booking",
        entityId: bookingId,
        details: { cancelledBy: "staff" },
      });
      await queueBookingCancelled(tx, { restaurantId: actor.restaurantId, ...booking }, new Date());
    },
  );

/**
 * Finish: `seated → completed`, with the times finishedTimes gives (spec 04): the
 * table frees after the reset buffer, within the 960-minute cap and before the
 * next booking on it. A booking landing in that gap at the same instant is
 * refused by the exclusion constraint, and answered "table_taken".
 * `now` is a parameter so a test can finish a booking at a chosen instant.
 */
export function finishBooking(actor: Actor, bookingId: string, now = new Date()) {
  return transition(
    actor,
    bookingId,
    "seated",
    { status: "completed", ...finishedTimes(now) },
    audited(actor, bookingId, "booking.finish"),
  );
}
