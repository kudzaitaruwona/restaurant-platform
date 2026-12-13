import { Plus } from "lucide-react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { cardClassName } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/input";
import { Notice } from "@/components/ui/notice";
import { PageHeader } from "@/components/ui/page-header";
import { listClosures } from "@/lib/booking-closures";
import { localToday } from "@/lib/booking-engine";
import {
  gateLinks,
  gateMessages,
  getBookingReadiness,
  getBookingSettings,
  listServicePeriods,
  missingForBooking,
  rulesSavedMessage,
  settingFields,
  weekdayNames,
  weekdayOrder,
} from "@/lib/booking-settings";
import { getEnv } from "@/lib/env";
import { bookingPageUrl, qrSvg } from "@/lib/qr-code";
import { getTenantContext, requireOwner } from "@/lib/tenant";
import { cn } from "@/lib/utils";
import { SavedPlace } from "../../../page-refresh";
import { ActionForm } from "../../action-form";
import { CopyLinkButton } from "./copy-link-button";

/**
 * Booking settings: owner only (S-26). Switch online booking on or off, set the
 * service periods for each day, and the rules. Spec 04 puts this at
 * /admin/bookings/settings; D-10 (proposed) puts staff pages under /dashboard.
 * Closures (holidays, private events) sit below the periods.
 */
export async function BookingSettingsScreen() {
  const tenant = await getTenantContext();
  requireOwner(tenant);
  const [settings, periods, readiness, closures] = await Promise.all([
    getBookingSettings(tenant),
    listServicePeriods(tenant),
    getBookingReadiness(tenant),
    listClosures(tenant),
  ]);
  const today = localToday(new Date(), readiness.timezone);
  const missing = missingForBooking({
    periods: periods.length,
    bookableTables: readiness.bookableTables,
    contactPhone: readiness.contactPhone,
  });
  const bookingLink = bookingPageUrl(getEnv().NEXT_PUBLIC_APP_URL, readiness.slug);
  const bookingQr = await qrSvg(bookingLink);

  return (
    <div className="flex max-w-4xl flex-col gap-6">
      <PageHeader title="Booking settings" />

      <section className={card} aria-labelledby="online-booking">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="online-booking" className="text-title font-semibold">
            Online booking is {settings.enabled ? "on" : "off"}
          </h2>
          <ActionForm action="/api/bookings/settings/enabled" className="flex flex-col items-start gap-2 sm:items-end">
            <input type="hidden" name="enabled" value={settings.enabled ? "false" : "true"} />
            {/* Quiet while something is missing; a press still gets the server's answer. */}
            <Button
              type="submit"
              size="staff"
              variant={settings.enabled || missing.length > 0 ? "secondary" : "primary"}
              aria-describedby={!settings.enabled && missing.length > 0 ? "booking-missing" : undefined}
            >
              {settings.enabled ? "Turn online booking off" : "Turn online booking on"}
            </Button>
          </ActionForm>
        </div>
        {missing.length > 0 && (
          <div id="booking-missing" className="mt-4">
            <Notice tone="attention" title="Before you can turn it on:">
              <ul className={cn(missing.length > 1 && "list-disc pl-5")}>
                {missing.map((item) => (
                  <li key={item}>
                    {gateMessages[item]}:{" "}
                    <Link href={gateLinks[item].href} className="font-medium underline underline-offset-4">
                      {gateLinks[item].label}
                    </Link>
                  </li>
                ))}
              </ul>
            </Notice>
          </div>
        )}
        <p className="mt-3 text-caption text-ink-2">
          Online booking switches itself off if you delete the last service period, archive the
          last table that can be booked, make that table walk-ins only, or clear the contact phone.
        </p>
      </section>

      <section className={card} aria-labelledby="booking-link">
        <h2 id="booking-link" className="text-title font-semibold">
          Share your booking page
        </h2>
        <p className="mt-1 text-body text-ink-2">
          Put the link or the code on Instagram, your WhatsApp status or your Google profile.
          {!settings.enabled && " Guests who open the link will see that online booking is off until you turn it on."}
        </p>
        <div className="mt-4 flex flex-col gap-4 sm:flex-row sm:items-start">
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            <Input readOnly aria-label="Booking link" value={bookingLink} />
            <CopyLinkButton text={bookingLink} />
          </div>
          <div
            role="img"
            aria-label="QR code for the booking link"
            className="w-40 shrink-0 overflow-hidden rounded-control border border-line [&>svg]:block [&>svg]:h-auto [&>svg]:w-full"
            dangerouslySetInnerHTML={{ __html: bookingQr }}
          />
        </div>
      </section>

      <section className={card} aria-labelledby="service-periods">
        <h2 id="service-periods" className="text-title font-semibold">
          Service periods
        </h2>
        <p className="mt-1 text-body text-ink-2">
          Times are {readiness.timezone} time. Periods can&apos;t overlap or run past midnight.
        </p>
        <div className="mt-2 divide-y divide-line">
          {weekdayOrder.map((weekday) => {
            const today = periods.filter((period) => period.weekday === weekday);
            const day = weekdayNames[weekday];
            const lastOne = settings.enabled && periods.length === 1;
            return (
              <SavedPlace
                key={weekday}
                className="grid gap-x-4 py-2 last:pb-0 md:grid-cols-[7rem_minmax(0,1fr)]"
              >
                <h3 className="pt-2.5 text-lead font-semibold">{day}</h3>
                <div className="flex min-w-0 flex-col">
                  {today.map((period) => (
                    <details key={period.id}>
                      <summary className={cn(rowSummary, "flex w-full justify-between")}>
                        <span className="min-w-0">
                          <span className="font-semibold">{period.name}</span>{" "}
                          <span className="text-ink-2 tabular-nums">
                            {period.opensAt} to {period.closesAt}, last booking {period.lastBookingAt}
                          </span>
                        </span>
                        <span className="shrink-0 text-caption font-medium underline underline-offset-4">
                          Edit<span className="sr-only"> {period.name} on {day}</span>
                        </span>
                      </summary>
                      <div
                        role="group"
                        aria-label={`${period.name} on ${day}`}
                        className="flex flex-col gap-2 pt-1 pb-3"
                      >
                        <ActionForm
                          action={`/api/bookings/periods/${period.id}`}
                          savedMessage="Saved."
                          className={periodGrid}
                        >
                          <PeriodFields period={period} />
                          <Button type="submit" variant="secondary" size="staff">
                            Save<span className="sr-only"> {period.name} on {day}</span>
                          </Button>
                        </ActionForm>
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <CopyPeriodForm period={period} />
                          <ActionForm
                            action={`/api/bookings/periods/${period.id}/delete`}
                            confirmation={{
                              title: `Delete ${period.name} on ${day}?`,
                              description: lastOne
                                ? "It's the last service period, so online booking will switch off."
                                : undefined,
                              confirmLabel: "Delete period",
                              cancelLabel: "Keep it",
                            }}
                            savedMessage={`Deleted ${period.name} on ${day}.${
                              lastOne ? " It was the last service period, so online booking is switched off." : ""
                            }`}
                          >
                            <Button type="submit" variant="danger-ghost" size="compact">
                              Delete<span className="sr-only"> {period.name} on {day}</span>
                            </Button>
                          </ActionForm>
                        </div>
                      </div>
                    </details>
                  ))}
                  <div className="flex flex-wrap items-start gap-x-4">
                    {today.length === 0 && <p className="py-2.5 text-ink-2">No service periods.</p>}
                    <details className="open:basis-full">
                      <summary className={cn(rowSummary, "inline-flex font-medium")}>
                        <Plus aria-hidden className="size-4" />
                        Add period<span className="sr-only"> on {day}</span>
                      </summary>
                      <div role="group" aria-label={`New period on ${day}`} className="pt-1 pb-3">
                        <ActionForm
                          action="/api/bookings/periods"
                          resetOnSuccess
                          savedMessage="Added."
                          className={periodGrid}
                        >
                          <input type="hidden" name="weekday" value={weekday} />
                          <PeriodFields />
                          <Button type="submit" variant="secondary" size="staff">
                            Add period<span className="sr-only"> on {day}</span>
                          </Button>
                        </ActionForm>
                      </div>
                    </details>
                  </div>
                </div>
              </SavedPlace>
            );
          })}
        </div>
      </section>

      <section className={card} aria-labelledby="closures">
        <h2 id="closures" className="text-title font-semibold">
          Closures
        </h2>
        <p className="mt-1 text-body text-ink-2">
          Holidays and private events, in {readiness.timezone} time. Leave the times empty to close
          whole days, or give both to close part of a day. Guests can&apos;t book a sitting that
          would run into a closure.
        </p>
        <SavedPlace className="mt-3 flex flex-col gap-3">
          <div className="divide-y divide-line border-y border-line">
            {closures.length === 0 && <p className="py-3 text-body text-ink-2">No upcoming closures.</p>}
            {closures.map((closure) => (
              <ActionForm
                key={closure.id}
                action={`/api/bookings/closures/${closure.id}/delete`}
                confirmation={{
                  title: `Remove the closure on ${closure.label}?`,
                  description: "Guests will be able to book those times again.",
                  confirmLabel: "Remove closure",
                  cancelLabel: "Keep it",
                }}
                savedMessage="Removed."
                className="flex min-h-14 flex-wrap items-center justify-between gap-3 py-2"
              >
                <p className="min-w-0">
                  <span className="font-semibold tabular-nums">{closure.label}</span>
                  {closure.reason && <span className="text-ink-2"> · {closure.reason}</span>}
                </p>
                <Button type="submit" variant="danger-ghost" size="staff">
                  Remove<span className="sr-only"> the closure on {closure.label}</span>
                </Button>
              </ActionForm>
            ))}
          </div>
        </SavedPlace>
        <h3 className="mt-5 text-lead font-semibold">Add a closure</h3>
        <ActionForm
          action="/api/bookings/closures"
          resetOnSuccess
          savedMessage="Closure saved."
          className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4 [&>[role=alert]]:col-span-full [&>[role=status]]:col-span-full"
        >
          <Field label="From date">
            <Input name="startDate" type="date" min={today} required className="tabular-nums" />
          </Field>
          <Field label="To date (optional)">
            <Input name="endDate" type="date" min={today} className="tabular-nums" />
          </Field>
          <Field label="From time (optional)">
            <Input name="startTime" type="time" className="tabular-nums" />
          </Field>
          <Field label="To time (optional)">
            <Input name="endTime" type="time" className="tabular-nums" />
          </Field>
          <Field label="Reason (optional)" className="sm:col-span-2 lg:col-span-3">
            <Input name="reason" maxLength={200} placeholder="Independence Day" />
          </Field>
          <Button type="submit" variant="secondary" size="staff" className="self-end">
            Add closure
          </Button>
        </ActionForm>
      </section>

      <section className={card} aria-labelledby="booking-rules">
        <h2 id="booking-rules" className="text-title font-semibold">
          Booking rules
        </h2>
        <ActionForm
          action="/api/bookings/settings"
          savedMessage={rulesSavedMessage}
          className="mt-4 grid gap-4 sm:grid-cols-2 [&>[role=alert]]:col-span-full [&>[role=status]]:col-span-full"
        >
          {settingFields.map(({ key, label, min, max, help }) => (
            <Field key={key} label={label} hint={help}>
              <Input
                name={key}
                type="number"
                inputMode="numeric"
                min={min}
                max={max}
                defaultValue={settings[key]}
                required
              />
            </Field>
          ))}
          <Button type="submit" size="staff" className="col-span-full justify-self-start">
            Save rules
          </Button>
        </ActionForm>
      </section>
    </div>
  );
}

const card = cn(cardClassName, "p-4 md:p-6");

/** A disclosure's summary as a row: the period, or "Add period". */
const rowSummary =
  "min-h-11 cursor-pointer list-none items-center gap-3 rounded-control py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden";

/** Name, opens, last booking, closes and the button, in one row from 768px. */
const periodGrid =
  "grid grid-cols-3 items-end gap-3 md:grid-cols-[minmax(0,1.3fr)_repeat(3,minmax(0,1fr))_7rem] [&>[role=alert]]:col-span-full [&>[role=status]]:col-span-full [&>button]:col-span-3 md:[&>button]:col-span-1 [&>label:first-of-type]:col-span-3 md:[&>label:first-of-type]:col-span-1";

/** Every other day, to tick: the copy is all or none, and says which days stop it. */
function CopyPeriodForm({ period }: { period: { id: string; name: string; weekday: number } }) {
  return (
    <details>
      <summary className="min-h-10 w-fit cursor-pointer py-2 text-caption font-medium text-ink-2 underline underline-offset-4">
        Copy {period.name} to other days
      </summary>
      <ActionForm
        action={`/api/bookings/periods/${period.id}/copy`}
        resetOnSuccess
        savedMessage={`Copied ${period.name} to the days you ticked.`}
        className="flex flex-col gap-3 pb-2"
      >
        <p className="text-caption text-ink-2">
          Copies the name and times. If a day you tick already has a period that overlaps it,
          nothing is copied and you&apos;ll be told which days.
        </p>
        <div className="flex flex-wrap gap-2">
          {weekdayOrder
            .filter((weekday) => weekday !== period.weekday)
            .map((weekday) => (
              <label
                key={weekday}
                className="flex min-h-11 cursor-pointer items-center gap-2 rounded-control border border-line px-3 text-body"
              >
                <input type="checkbox" name="weekdays" value={weekday} className="size-4" />
                {weekdayNames[weekday]}
              </label>
            ))}
        </div>
        <Button type="submit" variant="secondary" size="staff" className="self-start">
          Copy
        </Button>
      </ActionForm>
    </details>
  );
}

function PeriodFields({
  period,
}: {
  period?: { name: string; opensAt: string; lastBookingAt: string; closesAt: string };
}) {
  return (
    <>
      <Field label="Name">
        <Input
          name="name"
          defaultValue={period?.name}
          placeholder="Lunch"
          required
          maxLength={50}
        />
      </Field>
      <Field label="Opens">
        <Input name="opensAt" type="time" defaultValue={period?.opensAt} required className="tabular-nums" />
      </Field>
      <Field label="Last booking">
        <Input
          name="lastBookingAt"
          type="time"
          defaultValue={period?.lastBookingAt}
          required
          className="tabular-nums"
        />
      </Field>
      <Field label="Closes">
        <Input name="closesAt" type="time" defaultValue={period?.closesAt} required className="tabular-nums" />
      </Field>
    </>
  );
}
