import type { Connection } from "./kitchen-poll";
import { beep } from "./kitchen-board";
import type { FloorLive } from "./floor";

export type { FloorLive };

/**
 * The floor's live updates (spec 06, S-49, #86), as the kitchen board's (spec
 * 07): a poll every 5 seconds, and one that fails or takes over 4 seconds says
 * so at once. Unlike the board, it pauses while the tab is hidden and polls at
 * once when the tab comes back, so a floor left in a background tab costs
 * nothing and is right the moment it is looked at.
 */
export const FLOOR_POLL_EVERY_MS = 5_000;
const GIVE_UP_AFTER_MS = 4_000;

export function startFloorPolling(options: {
  table?: string;
  fetch: (url: string, signal: AbortSignal) => Promise<Response>;
  onAnswer: (live: FloorLive) => void;
  onConnection: (state: Connection) => void;
  /** Where visibility is read from; the page's document. */
  page?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
}) {
  const page = options.page ?? document;
  const url = `/api/floor/live${options.table ? `?table=${encodeURIComponent(options.table)}` : ""}`;
  let stopped = false;
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hidden = () => page.visibilityState === "hidden";

  const schedule = () => {
    clearTimeout(timer);
    if (!stopped && !hidden()) timer = setTimeout(poll, FLOOR_POLL_EVERY_MS);
  };

  async function poll() {
    if (stopped || controller) return;
    clearTimeout(timer);
    const mine = (controller = new AbortController());
    const giveUp = setTimeout(() => mine.abort(), GIVE_UP_AFTER_MS);
    try {
      const response = await options.fetch(url, mine.signal);
      // Hidden while it was away: the answer is dropped, the poll on return asks again.
      if (stopped || mine.signal.reason === "hidden") return;
      if (response.status === 401) {
        options.onConnection("signed_out");
      } else if (!response.ok) {
        options.onConnection("offline");
      } else {
        const live = (await response.json()) as FloorLive;
        if (stopped || mine.signal.reason === "hidden") return;
        options.onAnswer(live);
        options.onConnection("online");
      }
    } catch {
      if (!stopped && mine.signal.reason !== "hidden") options.onConnection("offline");
    } finally {
      clearTimeout(giveUp);
      if (controller === mine) controller = undefined;
      schedule();
    }
  }

  const onVisibility = () => {
    if (hidden()) {
      clearTimeout(timer);
      controller?.abort("hidden");
      controller = undefined;
    } else {
      void poll();
    }
  };
  page.addEventListener("visibilitychange", onVisibility);
  schedule();

  return {
    /** Poll now (when the page comes back, or is shown again). */
    refresh: () => void poll(),
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      controller?.abort("stopped");
      page.removeEventListener("visibilitychange", onVisibility);
    },
  };
}

/**
 * The calls in an answer that are new: not among `known`, which is the keys
 * ("table@since") of what the last answer held. A call still pending isn't new
 * again; one dismissed and made again has a new time, so it is.
 */
export const callKey = (call: FloorLive["calls"][number]) => `${call.tableId}@${call.since}`;
export const newCalls = (known: ReadonlySet<string>, calls: FloorLive["calls"]) =>
  calls.filter((call) => !known.has(callKey(call)));

const INTERACTIONS = ["pointerdown", "keydown", "touchstart"] as const;

/**
 * The floor's chime for a new waiter call. Browsers won't play audio before the
 * page has had a tap or a key press, so the audio is made on the first one (no
 * "enable sound" button is needed on a screen staff are using), or at once if
 * it already has, and a call before then is silent. It is the kitchen board's beep.
 */
export function chimeAfterInteraction(options: {
  makeAudio: () => AudioContext;
  target?: Pick<EventTarget, "addEventListener" | "removeEventListener">;
  /** Whether the page has already had a tap or key press; the browser's own answer by default. */
  activated?: () => boolean;
}) {
  const target = options.target ?? document;
  let audio: AudioContext | undefined;
  const unlock = () => {
    audio ??= options.makeAudio();
    void audio.resume();
    for (const type of INTERACTIONS) target.removeEventListener(type, unlock);
  };
  for (const type of INTERACTIONS) target.addEventListener(type, unlock, { passive: true });
  // The page was tapped before this screen came up (the staff member came from another page of the dashboard).
  if (options.activated?.() ?? (typeof navigator !== "undefined" && navigator.userActivation?.hasBeenActive)) unlock();
  return {
    /** Whether a chime would be heard now. */
    ready: () => audio !== undefined,
    chime() {
      if (audio) beep(audio);
    },
    stop() {
      for (const type of INTERACTIONS) target.removeEventListener(type, unlock);
      // The floor mounts on every visit, and browsers cap live contexts.
      void audio?.close();
      audio = undefined;
    },
  };
}
