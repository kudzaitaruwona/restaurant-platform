import Link from "next/link";
import { notFound } from "next/navigation";
import { Ban, ChevronLeft, CircleX, MessageSquare, Undo2 } from "lucide-react";
import { z } from "zod";
import { ActionForm, type Confirmation, PageRefusalAlert, PageRefusals } from "@/app/dashboard/action-form";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { RowMenu, RowMenuItem } from "@/components/ui/row-menu";
import { StatusPill } from "@/components/ui/status-pill";
import { localTime } from "@/lib/booking-engine";
import { REOPEN_WINDOW_MINUTES } from "@/lib/closing";
import { getTableDetail, tableLive } from "@/lib/floor";
import { type CurrencyMode, amountsDisplay } from "@/lib/pricing";
import { VOID_REASON_MAX } from "@/lib/kitchen-board";
import { tableName } from "@/lib/table-name";
import { getTenantContext } from "@/lib/tenant";
import { cn } from "@/lib/utils";
import { FloorLive } from "./floor-live";
import { FlaggedNote, RefreshAction, openFor } from "./floor-screen";
import { CallingBell, dismissButtonClassName } from "./waiter-call";

type LineStatus = "placed" | "cooking" | "done" | "delivered" | "voided";

/** How the last session closed, for the reopen offer (#76). */
const closedWords = {
  staff_clear: "cleared by staff",
  force_close: "force-closed",
  idle_expiry: "closed as idle",
  in_app_payment: "paid in the app",
  pos_payment: "paid at the till",
} as const;

/** A "..." without a box, so a list of lines isn't a column of buttons. */
const menuTrigger = "border-transparent bg-transparent text-ink-2 hover:text-ink";

/** Whether a line can still be voided: not delivered (it was eaten) or voided already. */
const voidable = (status: LineStatus) => status !== "delivered" && status !== "voided";

/**
 * What an amount reads as in the restaurant's `currency_mode` (S-10): a
 * currency that couldn't be worked out falls back to the other, and none at all
 * is null.
 */
const shown = (amounts: { usd: string | null; zig: string | null }, mode: CurrencyMode) =>
  amounts.usd === null && amounts.zig === null ? null : amountsDisplay(amounts, mode);

function Money({ amounts, mode, className }: { amounts: { usd: string | null; zig: string | null }; mode: CurrencyMode; className?: string }) {
  const display = shown(amounts, mode);
  if (!display) return <span className={cn("text-caption text-ink-2", className)}>No price</span>;
  return (
    <span className={cn("flex flex-col tabular-nums", className)}>
      <span>{display.main}</span>
      {display.sub && <span className="text-caption font-normal text-ink-2">{display.sub}</span>}
    </span>
  );
}

/**
 * The reason a void, reject or force-close asks for in its dialog (#73, #74,
 * S-41). The dialog checks it's there; the route has the final say.
 */
const reasonField = (hint: string): Confirmation["reason"] => ({
  label: "Reason",
  hint,
  required: true,
  maxLength: VOID_REASON_MAX,
});

/**
 * One table's open session (spec 06): every order and line with the customer's
 * name, the note and the status, Mark delivered on lines that are done, Void on
 * lines not yet delivered and Reject on orders with any (#73, S-36), both behind
 * a "..." menu so the normal action stands alone, and Clear
 * table and Force-close for the session (#74), pinned to the bottom. Void,
 * Reject and Force-close take their reason in a dialog (S-41). Each line shows
 * the price it froze when ordered, times its quantity (struck through once
 * voided), and the bill's total leaves voided lines out, in the restaurant's
 * `currency_mode` (#102). A flagged table says so, as the grid does. A free table
 * whose last session closed within the last 15 minutes offers Reopen (#76),
 * until when on the restaurant's clock; Postgres has the final say when it's
 * pressed. A table that isn't a live one of this restaurant is a 404. It polls
 * and chimes as the floor does (#86). React escapes everything a customer typed.
 * `now` is for tests.
 */
export async function TableDetailScreen({ tableId, now }: { tableId: string; now?: Date }) {
  const tenant = await getTenantContext();
  // A malformed id is a 404, like an unknown one.
  const id = z.uuid().safeParse(tableId);
  if (!id.success) notFound();
  const detail = await getTableDetail(tenant, id.data);
  if (!detail) notFound();
  const { table, session, orders, timezone, reopenable, currencyMode, flagged, total } = detail;
  const at = now ?? new Date();
  const live = tableLive(detail, at);
  const outstanding = orders.flatMap((order) => order.items.filter((item) => voidable(item.status)));

  return (
    <PageRefusals className="flex flex-1 flex-col gap-5">
      <FloorLive initial={live} table={table.id} timezone={timezone} />
      <div>
        <Link
          href="/dashboard/floor"
          className="-mb-1 -ml-1.5 inline-flex min-h-12 items-center gap-1 pr-2 font-medium text-ink-2 no-underline hover:text-ink"
        >
          <ChevronLeft aria-hidden className="size-5" />
          Floor
        </Link>
        <PageHeader
          title={
            <>
              {tableName(table.label)}
              <span className="ml-2 text-lead font-normal tracking-normal text-ink-2">Seats {table.capacity}</span>
            </>
          }
          subtitle={
            <span className="tabular-nums">
              {session
                ? `Open since ${localTime(session.openedAt, timezone)}, ${openFor(session.openedAt, at)}`
                : "Free"}
            </span>
          }
          actions={<RefreshAction href={`/dashboard/floor/${table.id}`} />}
        />
      </div>

      {!session ? (
        <>
        {reopenable && (
          <Card as="section" className="flex flex-col gap-3 p-5">
            <h2 className="text-lead font-semibold">Last session</h2>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 tabular-nums">
              <dt className="text-ink-2">Closed</dt>
              <dd className="font-medium">
                {localTime(reopenable.closedAt, timezone)}, {closedWords[reopenable.closeReason ?? "staff_clear"]}
              </dd>
              <dt className="text-ink-2">Reopen until</dt>
              <dd className="font-medium">
                {localTime(new Date(reopenable.closedAt.getTime() + REOPEN_WINDOW_MINUTES * 60_000), timezone)}
              </dd>
            </dl>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-caption text-ink-2">Unless a new party sits down first.</p>
              <ActionForm action={`/api/floor/${table.id}/reopen`}>
                <input type="hidden" name="session" value={reopenable.id} />
                <Button type="submit" size="staff">
                  <Undo2 aria-hidden />
                  Reopen
                </Button>
              </ActionForm>
            </div>
          </Card>
        )}
          <Link
            href="/dashboard/bookings#walk-in"
            className={cn(buttonVariants({ variant: "secondary", size: "staff" }), "self-start")}
          >
            Seat a walk-in
          </Link>
        </>
      ) : (
        <>
          {session.waiterRequestedAt && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-attention bg-attention-soft py-3 pr-3 pl-4 text-attention-ink">
              <strong className="flex items-center gap-2.5 text-lead font-semibold tabular-nums">
                <CallingBell />
                Calling a waiter since {localTime(session.waiterRequestedAt, timezone)}
              </strong>
              <ActionForm action={`/api/floor/${table.id}/dismiss-waiter`}>
                <button type="submit" className={dismissButtonClassName}>
                  Dismiss
                </button>
              </ActionForm>
            </div>
          )}
          {flagged && <FlaggedNote />}
          {orders.length === 0 && <p className="text-ink-2">Nothing ordered yet.</p>}
          <div className="flex flex-col gap-3">
            {orders.map((order) => (
              <Card as="section" key={order.id}>
                <header className="flex min-h-16 items-center justify-between gap-3 border-b border-line py-2 pr-3 pl-4">
                  <h2 className="text-lead font-semibold">
                    {order.customerName}
                    <span className="ml-1.5 text-body font-normal text-ink-2 tabular-nums">
                      ordered {localTime(order.placedAt, timezone)}
                    </span>
                  </h2>
                  {order.items.some((item) => voidable(item.status)) && (
                    <RowMenu label={`More for ${order.customerName}'s order`} className={menuTrigger}>
                      <RowMenuItem icon={<CircleX />} tone="danger" form={`reject-${order.id}`}>
                        Reject order…
                      </RowMenuItem>
                    </RowMenu>
                  )}
                </header>
                {/* The menu's form: a refusal shows here; empty, it takes no room. */}
                {order.items.some((item) => voidable(item.status)) && (
                  <ActionForm
                    id={`reject-${order.id}`}
                    action={`/api/orders/${order.id}/reject`}
                    className="px-4 py-2 empty:hidden"
                    confirmation={{
                      title: `Reject ${order.customerName}'s order?`,
                      description: "Every item not yet delivered is voided and comes off the kitchen board.",
                      confirmLabel: "Reject order",
                      reason: reasonField("Required. Recorded on each voided item."),
                    }}
                  >
                    {null}
                  </ActionForm>
                )}
                <ul className="divide-y divide-line">
                  {order.items.map((item) => {
                    const settled = !voidable(item.status);
                    return (
                      <li
                        key={item.id}
                        className="grid min-h-18 grid-cols-[44px_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 py-3 pr-3 pl-4 sm:grid-cols-[44px_minmax(0,1fr)_auto_auto]"
                      >
                        <span
                          className={cn(
                            "text-lead whitespace-nowrap text-ink-2 tabular-nums",
                            settled ? "font-normal" : "font-semibold",
                          )}
                        >
                          {item.quantity} ×
                        </span>
                        <div className="flex min-w-0 flex-col gap-0.5">
                          <span
                            className={cn(
                              "text-lead",
                              settled ? "font-normal text-ink-2" : "font-medium",
                              item.status === "voided" && "line-through",
                            )}
                          >
                            {item.name}
                          </span>
                          {item.note && (
                            <span className="flex items-center gap-1.5 text-caption font-medium text-attention-ink">
                              <MessageSquare aria-hidden className="size-4 shrink-0" />
                              {item.note}
                            </span>
                          )}
                          {voidable(item.status) && (
                            <ActionForm
                              id={`void-${item.id}`}
                              action={`/api/order-items/${item.id}/void`}
                              className="pt-2 empty:hidden"
                              confirmation={{
                                title: `Void ${item.quantity} × ${item.name}?`,
                                description: `It comes off ${order.customerName}'s order and the kitchen board.`,
                                confirmLabel: "Void item",
                                reason: reasonField("Required. Recorded with the void."),
                              }}
                            >
                              {null}
                            </ActionForm>
                          )}
                        </div>
                        <Money
                          amounts={item.price}
                          mode={currencyMode}
                          className={cn(
                            "text-right font-medium",
                            item.status === "voided" && "font-normal text-ink-2 line-through",
                          )}
                        />
                        <span className="col-span-3 col-start-2 flex flex-wrap items-center gap-2 sm:col-span-1 sm:col-start-4 sm:justify-end">
                          <StatusPill status={item.status} className={cn(item.status === "delivered" && "px-1")} />
                          {item.status === "done" && (
                            <ActionForm action={`/api/order-items/${item.id}/deliver`}>
                              <Button type="submit" size="staff">
                                Mark delivered
                              </Button>
                            </ActionForm>
                          )}
                          {voidable(item.status) ? (
                            <RowMenu
                              label={`More for ${item.quantity} × ${item.name}`}
                              className={cn(menuTrigger, "max-sm:ml-auto")}
                            >
                              <RowMenuItem icon={<Ban />} tone="danger" form={`void-${item.id}`}>
                                Void item…
                              </RowMenuItem>
                            </RowMenu>
                          ) : (
                            // Keeps the statuses in line with the rows that have a menu.
                            <span aria-hidden className="hidden w-12 sm:block" />
                          )}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </Card>
            ))}
          </div>
          {orders.length > 0 && total && (
            <Card as="section" className="flex items-baseline justify-between gap-3 px-4 py-3">
              <h2 className="text-lead font-semibold">Total</h2>
              <Money amounts={total} mode={currencyMode} className="items-end text-lead font-semibold" />
            </Card>
          )}
        </>
      )}
      {/* In the page's flow, outside the forms and the session: it covers nothing, can't move the bar, and outlives both. */}
      <PageRefusalAlert className="scroll-mb-48 rounded-card border border-danger bg-surface px-4 py-3" />
      {session && (
        <div className="sticky bottom-0 z-10 -mx-4 mt-auto -mb-6 flex flex-wrap items-center justify-between gap-3 border-t border-line bg-surface px-4 py-3 shadow-[0_-6px_18px_rgb(var(--shadow)/0.06)] md:-mx-8 md:-mb-8 md:px-8">
          {outstanding.length > 0 && (
            <p className="max-w-[34ch] text-caption text-ink-2">
              Deliver or void {outstanding.length} {outstanding.length === 1 ? "item" : "items"} to clear the table.
            </p>
          )}
          <div className="flex flex-1 justify-end gap-2">
            <ActionForm
              action={`/api/floor/${table.id}/force-close`}
              confirmation={{
                title: `Force-close ${tableName(table.label)}?`,
                description:
                  outstanding.length === 0 ? (
                    "Every item is delivered or voided. This closes the table."
                  ) : (
                    <>
                      <p>These items aren&apos;t delivered yet. Force-close voids them, then closes the table.</p>
                      <ul className="mt-3 divide-y divide-line rounded-control border border-line text-ink">
                        {outstanding.map((item) => (
                          <li key={item.id} className="flex justify-between gap-3 px-3 py-2.5">
                            <span>
                              {item.quantity} × {item.name}
                            </span>
                            <StatusPill status={item.status} />
                          </li>
                        ))}
                      </ul>
                    </>
                  ),
                confirmLabel: outstanding.length === 0 ? "Close table" : `Void ${outstanding.length} and close`,
                reason: reasonField(
                  outstanding.length === 0
                    ? "Required. Recorded with the close."
                    : "Required. Recorded on each voided item.",
                ),
              }}
              refusalOnPage
            >
              <input type="hidden" name="session" value={session.id} />
              {outstanding.map((item) => (
                <input key={item.id} type="hidden" name="item" value={item.id} />
              ))}
              <Button type="submit" variant="danger-secondary" size="staff">
                Force-close
              </Button>
            </ActionForm>
            <ActionForm action={`/api/floor/${table.id}/clear`} refusalOnPage>
              <input type="hidden" name="session" value={session.id} />
              {/* The page knows it will be refused while a line is outstanding (#102). */}
              <Button type="submit" size="staff" disabled={outstanding.length > 0}>
                Clear table
              </Button>
            </ActionForm>
          </div>
        </div>
      )}
    </PageRefusals>
  );
}
