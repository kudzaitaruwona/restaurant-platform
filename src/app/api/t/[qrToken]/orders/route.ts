import { declaredLength, readFormWithin } from "@/lib/booking-limits";
import { parseOrderRequest, placeOrder } from "@/lib/ordering";

const headers = { "cache-control": "no-store" };

/**
 * Twenty lines with a 200-character note each, as a form: the worst case, a note
 * of four-byte characters, percent-encodes to about 2.4KB a line, so 48 KiB
 * holds it with room *(proposed, S-40)*. Booking's 8 KiB is for one short form.
 */
const MAX_ORDER_BYTES = 48 * 1024;

const refuse = (error: string, status: number, extra?: Record<string, unknown>) =>
  Response.json({ error, ...extra }, { status, headers });

/**
 * A customer's order from a table's page (spec 06, S-36): no session, no
 * approval, no code. The token in the path is the only tenant input, and the
 * body carries only the item, quantity, note and name, the session the page joined,
 * which is checked, never written to by id, and the submission's id (`request`).
 * Prices are worked out on the server; the ones the guest saw (`seen`) are only
 * compared with them, and an order is refused if any has changed (#96), with the
 * prices now so the page can show them. A submission sent again, under the same
 * `request`, is answered with the order it placed (#84). Uncached and outside
 * /t/, because the proxy keeps every write off the cached menu (S-32). What it
 * costs to ask is bounded before anything else.
 */
export async function POST(request: Request, { params }: RouteContext<"/api/t/[qrToken]/orders">) {
  const length = declaredLength(request.headers);
  if (length === "invalid") return refuse("That request wasn't valid.", 400);
  if (length !== undefined && length > MAX_ORDER_BYTES) return refuse("That request was too large.", 413);
  const form = await readFormWithin(request, MAX_ORDER_BYTES);
  if (form === "too_large") return refuse("That request was too large.", 413);

  const parsed = parseOrderRequest(form);
  if (!parsed.success) return refuse(parsed.message, 400);

  const result = await placeOrder((await params).qrToken, parsed.data);
  switch (result.outcome) {
    case "placed":
      return Response.json({ placed: result.placed }, { status: 201, headers });
    case "no_table":
      return refuse("This code is out of date. Ask a member of staff for help.", 404);
    case "session_changed":
      return refuse(
        "Your table's order was reset by staff. Check your order, then place it again.",
        409,
        { code: "session_changed" },
      );
    case "already_placed": {
      const lines = result.placed.lines.map(({ name, quantity }) => `${quantity} × ${name}`).join(", ");
      return refuse(
        `Your earlier order already went through: ${lines}. Take out anything you've already ordered, then place the rest.`,
        409,
        { code: "already_placed" },
      );
    }
    case "unavailable":
      return refuse("Sorry, that item isn't available right now.", 409, { code: "unavailable", item: result.item });
    case "price_changed": {
      const [one] = result.lines;
      return refuse(
        result.lines.length === 1
          ? `The price of ${one.name} has changed to ${one.seen}. Check your order, then place it again.`
          : `Prices have changed: ${result.lines.map(({ name, seen }) => `${name} is now ${seen}`).join(", ")}. Check your order, then place it again.`,
        409,
        { code: "price_changed", lines: result.lines.map(({ item, price, seen }) => ({ item, price, seen })) },
      );
    }
    case "rate_limited":
      return Response.json(
        { error: "That's a lot of orders at once. Wait a few minutes, or ask a member of staff." },
        { status: 429, headers: { ...headers, "Retry-After": String(result.retryAfterSeconds) } },
      );
  }
}
