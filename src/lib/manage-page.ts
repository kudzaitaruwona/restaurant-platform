import { html, trusted } from "@/lib/html";
import type { CancelOutcome, ManagedBooking } from "@/lib/bookings";
import { displayPhone } from "@/lib/display-phone";
import { guestThemeCss } from "@/lib/guest-theme";

/**
 * The guest's manage page (spec 04), written by hand like the menu (S-32): no
 * React, no script, one inline stylesheet. Its URL is a bearer secret, so the
 * response says never to cache it and never to put it in a Referer, and the page
 * carries no link off the site except the restaurant's own `tel:` number. The policy
 * is `origin`: it also hides this URL from the Navigation API of the other pages in
 * the tab's history, which `same-origin` doesn't, and the booking page runs a third
 * party's script (#89). Not no-referrer: under it Chrome posts the cancel form with
 * Origin: null, and the proxy refuses that.
 */

export const tooLateMessage = "Too late to cancel online. Please call.";

/**
 * The guest theme (S-41) and this page's own few rules. Icons are Lucide's own
 * paths, inline: there is no script or webfont to load them.
 */
const styles = `${guestThemeCss}
main{max-width:480px;margin:0 auto;padding:24px 16px 48px;display:flex;flex-direction:column;gap:16px}
h1{margin:0;font-size:24px;line-height:1.25;font-weight:600;letter-spacing:-.015em}
p{margin:0}
.card{padding:16px;display:flex;flex-direction:column;gap:4px}
.when{font-size:20px;font-weight:600;line-height:1.3}
.card .muted{font-size:15px}
.btn{min-height:48px;font-size:16px}
.btn-cancel{background:transparent;border-color:var(--danger);color:var(--danger)}
@media (hover:hover){.btn-cancel:hover{background:var(--danger-soft)}}
.actions{display:flex;flex-direction:column;gap:8px}
.contact{font-size:15px}
.contact a{display:inline-block;padding:11px 0;color:var(--ink);text-underline-offset:3px}
`;

const icon = (paths: string) =>
  trusted(`<svg viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`);
const icons = {
  circleCheck: icon('<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>'),
  info: icon('<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>'),
  circleX: icon('<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>'),
  phone: icon(
    '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/>',
  ),
};

/** The number as a button's own icon: a notice sizes its icon itself, a button doesn't. */
const callIcon = trusted(icons.phone.toString().replace("<svg ", '<svg class="icon" '));

const page = (title: string, body: ReturnType<typeof html>) =>
  html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="origin">
<title>${title}</title>
<style>${trusted(styles)}</style>
</head>
<body><main>${body}</main></body>
</html>
`;

/** A message in place: grey to inform, green once booked, red once cancelled. */
const message = (
  text: string,
  tone: "neutral" | "positive" | "cancelled",
  glyph = { neutral: icons.info, positive: icons.circleCheck, cancelled: icons.circleX }[tone],
) =>
  html`<div class="${{ neutral: "notice", positive: "notice notice-positive", cancelled: "notice notice-danger" }[tone]}" role="status">${glyph}<p>${text}</p></div>`;

const stateOf = ({ status, cancelledBy }: ManagedBooking) => {
  switch (status) {
    case "confirmed":
      return null;
    case "seated":
      return "This booking is under way: you're seated.";
    case "completed":
      return "This booking is complete.";
    case "no_show":
      return "This booking was marked as a no-show.";
    case "cancelled":
      return cancelledBy === "staff"
        ? "This booking was cancelled by the restaurant."
        : "This booking is cancelled.";
  }
};

const noticeOf = (outcome: CancelOutcome["outcome"] | undefined) => {
  switch (outcome) {
    case "cancelled":
      return "Your booking is cancelled.";
    case "already_cancelled":
      return "This booking was already cancelled.";
    default:
      return null;
  }
};

const managePath = (token: string) => `/b/${encodeURIComponent(token)}`;

/**
 * The way back after a cancel: this restaurant's own booking page, on this site.
 * Without a referrer, because that page runs a third party's script (Turnstile) and
 * this one's URL is the secret.
 */
const bookAgain = (slug: string) =>
  html`<a class="btn btn-primary btn-block" href="${`/r/${encodeURIComponent(slug)}/book`}" rel="noreferrer">Book again</a>`;

/**
 * The step before a guest's cancel (#104): a plain page with the POST form, so it
 * works without script. Reaching it by GET changes nothing.
 */
function confirmPage(booking: ManagedBooking, token: string) {
  return page(
    `Cancel your booking at ${booking.restaurantName}`,
    html`<h1>Cancel this booking?</h1>
<div class="card">
<p class="muted">${booking.restaurantName}</p>
<p class="when">${booking.dateLabel} at <span class="num">${booking.time}</span></p>
<p class="muted">${booking.guestName}, party of ${booking.party}</p>
</div>
<form class="actions" method="post" action="${managePath(token)}">
<button class="btn btn-cancel btn-block" type="submit">Yes, cancel booking</button>
<a class="btn btn-secondary btn-block" href="${managePath(token)}">Keep booking</a>
</form>`,
  );
}

function bookingPage(
  booking: ManagedBooking,
  token: string,
  outcome?: CancelOutcome["outcome"],
  justBooked = false,
) {
  const state = stateOf(booking);
  const notice = noticeOf(outcome);
  const { contactPhone } = booking;
  // Past the cutoff the guest's one job is to ring, so the number is a button there.
  const tooLate = !booking.cancellable && booking.status === "confirmed";
  return page(
    `Your booking at ${booking.restaurantName}`,
    html`<h1>${booking.restaurantName}</h1>
${justBooked && booking.status === "confirmed" && message("You're booked.", "positive")}
${notice && message(notice, outcome === "cancelled" ? "cancelled" : "neutral")}
<div class="card">
${booking.status === "confirmed" && !justBooked && html`<p><span class="pill pill-done">${icons.circleCheck}Confirmed</span></p>`}
<p class="when">${booking.dateLabel} at <span class="num">${booking.time}</span></p>
<p class="muted">${booking.guestName}, party of ${booking.party}</p>
${booking.note && html`<p class="muted">Your note: ${booking.note}</p>`}
</div>
${state && !notice && message(state, booking.status === "cancelled" ? "cancelled" : "neutral")}
${
  booking.cancellable
    ? html`<a class="btn btn-cancel btn-block" href="${`${managePath(token)}?cancel=1`}">Cancel booking</a>`
    : tooLate && message(tooLateMessage, "neutral", icons.phone)
}
${tooLate && contactPhone && html`<a class="btn btn-secondary btn-block num" href="${`tel:${contactPhone}`}">${callIcon}Call ${displayPhone(contactPhone)}</a>`}
${booking.status === "cancelled" && bookAgain(booking.slug)}
${!tooLate && contactPhone && html`<p class="contact muted">Questions? Call ${booking.restaurantName}: <a class="num" href="${`tel:${contactPhone}`}">${displayPhone(contactPhone)}</a></p>`}`,
  );
}

const notFound = page(
  "Booking not found",
  html`<h1>Booking not found</h1>
<p class="muted">Check the link in your confirmation, or ask the restaurant.</p>`,
);

/**
 * Every response from this route says the same about its URL, found or not,
 * because the token is in it either way.
 */
const headers = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "private, no-store",
  "referrer-policy": "origin",
  "x-robots-tag": "noindex, nofollow",
};

export const notFoundResponse = () =>
  new Response(notFound.toString(), { status: 404, headers });

/** The confirm step for a booking that can still be cancelled; otherwise the usual page. */
export function confirmCancelResponse(token: string, booking: ManagedBooking) {
  return new Response((booking.cancellable ? confirmPage(booking, token) : bookingPage(booking, token)).toString(), {
    status: 200,
    headers,
  });
}

/** Where a guest's confirm leads (#89): the usual page, saying so while the booking stands. */
export const justBookedResponse = (token: string, booking: ManagedBooking) =>
  new Response(bookingPage(booking, token, undefined, true).toString(), { status: 200, headers });

export function bookingResponse(token: string, booking: ManagedBooking, outcome?: CancelOutcome["outcome"]) {
  const refused = outcome === "too_late" || outcome === "not_cancellable";
  return new Response(bookingPage(booking, token, outcome).toString(), {
    status: refused ? 409 : 200,
    headers,
  });
}
