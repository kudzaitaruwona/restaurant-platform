"use client";

import { type ComponentProps, useSyncExternalStore } from "react";

/**
 * Whether the staff rail is collapsed (S-41). Only its toggle button writes it,
 * to a cookie, so it holds across pages and reloads; with none it is expanded.
 *
 * The server doesn't read the cookie: the shell around the rail (and the rail's
 * Suspense placeholder) is prerendered, so an inline script sets the width
 * before the first paint instead (Next's "preventing flash before hydration").
 */
const COOKIE = "staff_rail";
const collapsedCookie = new RegExp(`(?:^|; )${COOKIE}=collapsed(?:;|$)`);

export const railScript = `if(${collapsedCookie}.test(document.cookie))document.currentScript.parentElement.setAttribute("data-rail","collapsed")`;

const listeners = new Set<() => void>();

function subscribe(changed: () => void) {
  listeners.add(changed);
  return () => {
    listeners.delete(changed);
  };
}

export function useRailCollapsed() {
  return useSyncExternalStore(
    subscribe,
    () => collapsedCookie.test(document.cookie),
    () => false,
  );
}

export function setRailCollapsed(collapsed: boolean) {
  document.cookie = `${COOKIE}=${collapsed ? "collapsed" : "expanded"}; path=/; max-age=31536000; SameSite=Lax`;
  for (const changed of listeners) changed();
}

/** The shell's outer element, whose data-rail sets the rail's width. */
export function RailFrame({ children, ...props }: ComponentProps<"div">) {
  const collapsed = useRailCollapsed();
  return (
    // The script may have changed data-rail before React hydrates.
    <div {...props} data-rail={collapsed ? "collapsed" : "expanded"} suppressHydrationWarning>
      <script
        // Runs while the page is parsed; inert when React renders it in the browser.
        type={typeof window === "undefined" ? "text/javascript" : "text/plain"}
        suppressHydrationWarning
        dangerouslySetInnerHTML={{ __html: railScript }}
      />
      {children}
    </div>
  );
}
