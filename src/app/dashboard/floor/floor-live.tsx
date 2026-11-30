"use client";

import { useEffect, useRef, useState } from "react";
import { useRefresh } from "@/app/page-refresh";
import { localTime } from "@/lib/booking-engine";
import {
  type FloorLive as Live,
  callKey,
  chimeAfterInteraction,
  newCalls,
  startFloorPolling,
} from "@/lib/floor-poll";
import type { Connection } from "@/lib/kitchen-poll";
import { ConnectionBar } from "../kitchen/connection-bar";

/**
 * What keeps the floor, or one table's detail (`table`), live (spec 06,
 * proposed #86). It polls `/api/floor/live` every 5 seconds while the tab is
 * showing, and at once when it comes back. An answer whose version differs
 * from the last reloads the page's data in place; a waiter call it hasn't seen
 * chimes once (after the page has had a tap or key press, as browsers won't
 * play sound before), and one already pending doesn't chime again, nor does
 * one that was there when the page loaded. When a poll fails it says the floor
 * may be out of date and since when. It draws nothing else.
 */
export function FloorLive({ initial, table, timezone }: { initial: Live; table?: string; timezone: string }) {
  const refresh = useRefresh();
  const [connection, setConnection] = useState<Connection>("online");
  const [updated, setUpdated] = useState(initial.now);
  // What the last answer held, kept across the page being hidden and shown (Activity keeps it mounted).
  const version = useRef(initial.version);
  const known = useRef<ReadonlySet<string>>(new Set(initial.calls.map(callKey)));
  const shownBefore = useRef(false);
  const reload = useRef(refresh);
  useEffect(() => {
    reload.current = refresh;
  });

  useEffect(() => {
    const sound = chimeAfterInteraction({ makeAudio: () => new AudioContext() });
    const polling = startFloorPolling({
      table,
      fetch: (url, signal) => fetch(url, { signal, cache: "no-store" }),
      onAnswer: (live) => {
        if (newCalls(known.current, live.calls).length > 0) sound.chime();
        known.current = new Set(live.calls.map(callKey));
        setUpdated(live.now);
        if (live.version !== version.current) {
          version.current = live.version;
          void reload.current();
        }
      },
      onConnection: setConnection,
    });
    // Shown again after being hidden: what changed while away comes at once.
    if (shownBefore.current) polling.refresh();
    shownBefore.current = true;
    return () => {
      polling.stop();
      sound.stop();
    };
  }, [table]);

  return (
    <ConnectionBar
      connection={connection}
      subject="floor"
      lastUpdated={localTime(new Date(updated), timezone)}
    />
  );
}
