import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bookings } from "@/db/schema";
import { aBooking, bookableRestaurant } from "../../../../test/integration/bookings";
import { openOwnerDatabase, testDatabaseSettings } from "../../../../test/integration/database";
import { GET, POST } from "./route";

/** The guest's manage page, through its handlers, as a browser reaches them. */
const owner = openOwnerDatabase();

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", testDatabaseSettings().connectionString);
});
afterAll(async () => {
  await owner.pool.end();
  vi.unstubAllEnvs();
});

const MINUTE = 60_000;
const soon = (minutes: number) => new Date(Date.now() + minutes * MINUTE);

async function bookedIn(minutes: number, extra: Partial<typeof bookings.$inferInsert> = {}) {
  const restaurant = await bookableRestaurant(owner.db);
  const row = {
    ...aBooking(
      restaurant.restaurantId,
      restaurant.tableIds[0],
      soon(minutes).toISOString(),
      soon(minutes + 90).toISOString(),
    ),
    ...extra,
  };
  await owner.db.insert(bookings).values(row);
  return { ...restaurant, token: row.manageToken };
}

const params = (manageToken: string) => ({ params: Promise.resolve({ manageToken }) });
const view = (token: string) => GET(new Request(`http://localhost/b/${token}`), params(token));
const cancel = (token: string, body?: FormData) =>
  POST(new Request(`http://localhost/b/${token}`, { method: "POST", body }), params(token));
const statusOf = async (token: string) =>
  (await owner.db.select().from(bookings).where(eq(bookings.manageToken, token)))[0].status;

const TOO_LATE = "Too late to cancel online. Please call.";

describe("GET /b/{manage_token}", () => {
  it("shows the booking, with a cancel that is a POST form and nothing external", async () => {
    const { token } = await bookedIn(300, { guestName: "Tariro" });

    const response = await view(token);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const page = await response.text();
    expect(page).toMatch(/^<!doctype html>/i);
    expect(page).toContain("Tariro");
    expect(page).toContain("party of 2");
    // Cancel is a plain link to the confirm step: one tap never cancels.
    expect(page).toContain(`href="/b/${token}?cancel=1"`);
    expect(page).toContain("Cancel booking");
    expect(page).not.toContain("<form");
    expect(page).not.toContain("<script");
    expect(page).not.toMatch(/(href|src|action)="(https?:)?\/\//);
    expect(page).toContain('name="robots" content="noindex"');
    // Not same-origin: it leaves this URL readable in the booking page's navigation
    // entries. Not no-referrer: Chrome would post the cancel form with Origin: null, and the
    // proxy refuses that.
    expect(page).toContain('name="referrer" content="origin"');
  });

  it.each(["found", "missing", "nul"])(
    "keeps the token off other sites and out of every cache: %s",
    async (which) => {
      const { token } = await bookedIn(300);
      const response = await view(
        which === "found" ? token : which === "missing" ? "no-such-token" : "a\0b",
      );

      expect(response.headers.get("referrer-policy")).toBe("origin");
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("x-robots-tag")).toContain("noindex");
    },
  );

  it("is a real 404 for an unknown token and for a NUL", async () => {
    expect((await view("no-such-token")).status).toBe(404);
    expect((await view("a\0b")).status).toBe(404);
  });

  it("?booked=1 says so, with the booking and its cancel link, the same on every reload", async () => {
    const { token } = await bookedIn(300, { guestName: "Tariro" });
    const booked = () => GET(new Request(`http://localhost/b/${token}?booked=1`), params(token));

    for (const response of [await booked(), await booked()]) {
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("referrer-policy")).toBe("origin");
      const page = await response.text();
      expect(page).toContain("You&#39;re booked.");
      expect(page).toContain("Tariro, party of 2");
      expect(page).toContain(`href="/b/${token}?cancel=1"`);
      expect(page).toContain('href="tel:+263771234567"');
      expect(page).not.toContain("<form");
      expect(page).not.toContain("<script");
    }
    expect(await (await view(token)).text()).not.toContain("You&#39;re booked.");
  });

  it("?booked=1 stops saying so once the booking is cancelled", async () => {
    const { token } = await bookedIn(300);
    await cancel(token);
    const page = await (await GET(new Request(`http://localhost/b/${token}?booked=1`), params(token))).text();
    expect(page).not.toContain("You&#39;re booked.");
    expect(page).toContain("This booking is cancelled.");
  });

  it("asks first: ?cancel=1 shows a no-JavaScript confirm step, a POST form, and cancels nothing", async () => {
    const { token } = await bookedIn(300, { guestName: "Tariro" });

    const response = await GET(new Request(`http://localhost/b/${token}?cancel=1`), params(token));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const page = await response.text();
    expect(page).toContain("Cancel this booking?");
    expect(page).toContain("Tariro");
    expect(page).toMatch(new RegExp(`<form class="actions" method="post" action="/b/${token}">`));
    expect(page).toContain("Yes, cancel booking");
    expect(page).toContain(`href="/b/${token}"`);
    expect(page).not.toContain("<script");
    expect(await statusOf(token)).toBe("confirmed");
  });

  it("has no confirm step once the cutoff has passed: it shows the usual page", async () => {
    const { token } = await bookedIn(10);
    const page = await (await GET(new Request(`http://localhost/b/${token}?cancel=1`), params(token))).text();
    expect(page).toContain(TOO_LATE);
    expect(page).not.toContain("<form");
  });

  it("never cancels: a link preview that opens it changes nothing", async () => {
    const { token } = await bookedIn(300);
    await view(token);
    await view(token);
    expect(await statusOf(token)).toBe("confirmed");
  });

  it("shows the cutoff message, and no cancel, once it has passed", async () => {
    const { token } = await bookedIn(110);

    const page = await (await view(token)).text();

    expect(page).toContain(TOO_LATE);
    expect(page).not.toContain("<form");
  });

  it("makes the restaurant's number the button to press once it is too late to cancel", async () => {
    const { token } = await bookedIn(110);
    const page = await (await view(token)).text();
    expect(page).toMatch(/<a class="btn [^"]*" href="tel:\+263771234567"><svg class="icon"[^]*?Call [+\d ]+<\/a>/);
    expect(page).not.toContain("Questions? Call");
  });

  it("keeps the number as a line under the booking while it can still be cancelled", async () => {
    const { token } = await bookedIn(300);
    const page = await (await view(token)).text();
    expect(page).toContain("Confirmed</span>");
    expect(page).toMatch(/Questions\? Call [^<]+: <a class="num" href="tel:\+263771234567">/);
  });

  it.each([
    ["seated", "seated"],
    ["completed", "complete"],
    ["no_show", "no-show"],
    ["cancelled", "cancelled"],
  ] as const)("a %s booking shows its state and offers no cancel", async (status, word) => {
    const { token } = await bookedIn(300, { status });

    const page = await (await view(token)).text();

    expect(page.toLowerCase()).toContain(word);
    expect(page).not.toContain("<form");
  });

  it("escapes what the guest typed", async () => {
    const { token } = await bookedIn(300, {
      guestName: "<script>alert(1)</script>",
      guestNote: "<img src=x onerror=1>",
    });

    const page = await (await view(token)).text();

    expect(page).not.toContain("<script>alert");
    expect(page).not.toContain("<img");
    expect(page).toContain("&lt;script&gt;");
  });

  it("shows no table", async () => {
    const restaurant = await bookableRestaurant(owner.db, { tables: [{ label: "Window-9", capacity: 2 }] });
    const start = soon(300);
    const row = aBooking(restaurant.restaurantId, restaurant.tableIds[0], start.toISOString(), soon(390).toISOString());
    await owner.db.insert(bookings).values(row);

    expect(await (await view(row.manageToken)).text()).not.toContain("Window-9");
  });
});

describe("POST /b/{manage_token}", () => {
  it("cancels before the cutoff and says so, with the same protective headers", async () => {
    const { token, slug } = await bookedIn(300);

    const response = await cancel(token);

    expect(response.status).toBe(200);
    expect(response.headers.get("referrer-policy")).toBe("origin");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const page = await response.text();
    expect(page).toContain("Your booking is cancelled.");
    expect(page).not.toContain("<form");
    // The way back: this restaurant's booking page, on this site.
    // Without a referrer: that page runs a third party's script, and this URL is the secret.
    expect(page).toContain(`href="/r/${slug}/book" rel="noreferrer"`);
    expect(page).toContain("Book again");
    expect(await statusOf(token)).toBe("cancelled");
  });

  it("twice is safe, and the second says it was already cancelled", async () => {
    const { token } = await bookedIn(300);
    await cancel(token);

    const again = await cancel(token);

    expect(again.status).toBe(200);
    expect(await again.text()).toContain("This booking was already cancelled.");
    expect(await statusOf(token)).toBe("cancelled");
  });

  it("is refused after the cutoff, with the cutoff message, and changes nothing", async () => {
    const { token } = await bookedIn(110);

    const response = await cancel(token);

    expect(response.status).toBe(409);
    expect(await response.text()).toContain(TOO_LATE);
    expect(await statusOf(token)).toBe("confirmed");
  });

  it("is refused for a booking already seated", async () => {
    const { token } = await bookedIn(300, { status: "seated" });

    const response = await cancel(token);

    expect(response.status).toBe(409);
    expect(await statusOf(token)).toBe("seated");
  });

  it("is a 404 for an unknown token and a NUL", async () => {
    expect((await cancel("no-such-token")).status).toBe(404);
    expect((await cancel("a\0b")).status).toBe(404);
  });

  it("takes nothing from the body: not a time, a status or a restaurant", async () => {
    const { token, restaurantId } = await bookedIn(110);
    const body = new FormData();
    body.set("now", "2000-01-01T00:00:00Z");
    body.set("status", "seated");
    body.set("restaurantId", restaurantId);
    body.set("cancelledBy", "staff");

    const response = await cancel(token, body);

    expect(response.status).toBe(409);
    expect(await statusOf(token)).toBe("confirmed");
  });
});
