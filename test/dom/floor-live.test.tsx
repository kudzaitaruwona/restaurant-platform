import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FloorLive } from "@/app/dashboard/floor/floor-live";
import { FLOOR_POLL_EVERY_MS, type FloorLive as Live, startFloorPolling } from "@/lib/floor-poll";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh }),
  usePathname: () => "/dashboard/floor",
  useSearchParams: () => new URLSearchParams(),
}));

const live = (over: Partial<Live> = {}): Live => ({
  version: "v1",
  now: "2031-01-01T10:00:00.000Z",
  calls: [],
  ...over,
});
const call = (tableId: string, since = "2031-01-01T10:00:00.000Z") => ({ tableId, since });

/** What the poll answers next; the last one repeats. A function answers by itself. */
let answers: (Response | (() => Promise<Response>))[] = [];
const asking = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url));
const say = (...next: (Live | Response | (() => Promise<Response>))[]) => {
  answers = next.map((one) =>
    typeof one === "function" || one instanceof Response ? one : Response.json(one),
  );
};

let visibility: "visible" | "hidden" = "visible";
const setVisibility = (state: "visible" | "hidden") => {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
};

/** An AudioContext that counts the beeps it was asked for. */
const beeps = { made: 0, contexts: 0, closed: 0 };
class FakeAudio {
  currentTime = 0;
  destination = {};
  constructor() {
    beeps.contexts++;
  }
  resume = async () => {};
  close = async () => {
    beeps.closed++;
  };
  createOscillator() {
    beeps.made++;
    const node = { frequency: { value: 0 }, connect: () => node, start() {}, stop() {} };
    return node;
  }
  createGain() {
    const node = { gain: { value: 0 }, connect: () => node };
    return node;
  }
}

const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const tap = () => act(() => void fireEvent.pointerDown(document.body));

beforeEach(() => {
  vi.useFakeTimers();
  refresh.mockReset();
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  beeps.made = 0;
  beeps.contexts = 0;
  beeps.closed = 0;
  vi.stubGlobal("AudioContext", FakeAudio);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      const next = answers.length > 1 ? answers.shift()! : answers[0];
      return typeof next === "function" ? next() : next.clone();
    }),
  );
  say(live());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const floor = (initial = live()) => render(<FloorLive initial={initial} timezone="Africa/Harare" />);

describe("the floor's poll (#86)", () => {
  it("asks every 5 seconds, and for the table's own answer on its detail", async () => {
    floor();
    expect(FLOOR_POLL_EVERY_MS).toBe(5_000);
    await tick(4_999);
    expect(asking()).toEqual([]);
    await tick(1);
    expect(asking()).toEqual(["/api/floor/live"]);
    await tick(5_000);
    expect(asking()).toHaveLength(2);

    render(<FloorLive initial={live()} table="7c1a" timezone="Africa/Harare" />);
    await tick(5_000);
    expect(asking().at(-1)).toBe("/api/floor/live?table=7c1a");
  });

  it("stops while the tab is hidden, drops what was in flight, and asks at once when it comes back", async () => {
    floor();
    vi.mocked(fetch).mockImplementationOnce(
      (_url, init) =>
        new Promise<Response>((_ok, fail) =>
          init?.signal?.addEventListener("abort", () => fail(new Error("aborted"))),
        ),
    );
    await tick(5_000);
    expect(asking()).toHaveLength(1);

    setVisibility("hidden");
    say(live());
    await tick(60_000);
    expect(asking()).toHaveLength(1);
    expect(screen.queryByRole("alert")?.textContent).toBe("");

    setVisibility("visible");
    await tick(0);
    expect(asking()).toHaveLength(2);
    await tick(5_000);
    expect(asking()).toHaveLength(3);
  });

  it("reloads the page's data only when the version moves", async () => {
    floor();
    say(live(), live(), live({ version: "v2" }), live({ version: "v2" }));
    await tick(5_000);
    await tick(5_000);
    expect(refresh).not.toHaveBeenCalled();
    await tick(5_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    await tick(5_000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("shows a lost connection with when the floor was last up to date, and clears it when a poll answers", async () => {
    floor();
    say(new Response(null, { status: 503 }));
    await tick(5_000);
    expect(screen.getByRole("alert").textContent).toBe(
      "Offline, reconnecting. The floor may be out of date. Last updated 12:00.",
    );

    say(live({ now: "2031-01-01T10:05:10.000Z" }));
    await tick(5_000);
    expect(screen.getByRole("alert").textContent).toBe("");
    say(new Response(null, { status: 503 }));
    await tick(5_000);
    expect(screen.getByRole("alert").textContent).toContain("Last updated 12:05.");
  });

  it("says offline for a poll that takes over 4 seconds, and signed out for a 401", async () => {
    floor();
    // A request that never answers is given up on at 4 seconds, by its abort.
    vi.mocked(fetch).mockImplementationOnce(
      (_url, init) =>
        new Promise<Response>((_ok, fail) =>
          init?.signal?.addEventListener("abort", () => fail(new Error("aborted"))),
        ),
    );
    await tick(5_000);
    expect(screen.getByRole("alert").textContent).toBe("");
    await tick(4_000);
    expect(screen.getByRole("alert").textContent).toContain("Offline, reconnecting");

    say(new Response(null, { status: 401 }));
    await tick(5_000);
    expect(screen.getByRole("alert").textContent).toBe("Signed out. Sign in again to keep the floor live.");
  });
});

describe("the chime for a waiter call (#86)", () => {
  it("is silent before the page has had a tap, then chimes for a new call", async () => {
    floor();
    say(live({ calls: [call("t1")] }));
    await tick(5_000);
    expect(beeps).toEqual({ made: 0, contexts: 0, closed: 0 });

    tap();
    expect(beeps.contexts).toBe(1);
    say(live({ calls: [call("t1"), call("t2", "2031-01-01T10:01:00.000Z")] }));
    await tick(5_000);
    expect(beeps.made).toBe(2);
  });

  it("closes the audio it made when the floor goes away, so mounts don't pile up contexts", async () => {
    const { unmount } = floor();
    tap();
    expect(beeps).toMatchObject({ contexts: 1, closed: 0 });
    unmount();
    expect(beeps.closed).toBe(1);
  });

  it("chimes once for a call: the poll after it, with it still pending, is silent", async () => {
    floor();
    tap();
    say(live({ calls: [call("t1")] }));
    await tick(5_000);
    expect(beeps.made).toBe(2);
    await tick(5_000);
    await tick(5_000);
    expect(beeps.made).toBe(2);
  });

  it("doesn't chime for a call that was already pending when the page loaded", async () => {
    floor(live({ calls: [call("t1")] }));
    tap();
    say(live({ calls: [call("t1")] }));
    await tick(5_000);
    expect(beeps.made).toBe(0);
  });

  it("chimes again for a call made again after a dismissal, and not for a dismissal", async () => {
    floor(live({ calls: [call("t1")] }));
    tap();
    say(live({ calls: [] }));
    await tick(5_000);
    expect(beeps.made).toBe(0);
    say(live({ calls: [call("t1", "2031-01-01T10:09:00.000Z")] }));
    await tick(5_000);
    expect(beeps.made).toBe(2);
  });

  it("is ready at once on a page that has been tapped before it came up", async () => {
    const original = Object.getOwnPropertyDescriptor(window.navigator, "userActivation");
    Object.defineProperty(window.navigator, "userActivation", { configurable: true, value: { hasBeenActive: true } });
    try {
      floor();
      say(live({ calls: [call("t1")] }));
      await tick(5_000);
      expect(beeps.made).toBe(2);
    } finally {
      if (original) Object.defineProperty(window.navigator, "userActivation", original);
      else Reflect.deleteProperty(window.navigator, "userActivation");
    }
  });
});

describe("startFloorPolling", () => {
  it("stops for good when stopped", async () => {
    const answered = vi.fn();
    const poller = startFloorPolling({
      fetch: async () => Response.json(live()),
      onAnswer: answered,
      onConnection: () => {},
    });
    poller.stop();
    setVisibility("hidden");
    setVisibility("visible");
    await tick(30_000);
    expect(answered).not.toHaveBeenCalled();
  });
});
