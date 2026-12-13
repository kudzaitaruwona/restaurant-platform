import { type ReactNode, Suspense } from "react";
import { PageRefresh } from "../page-refresh";
import { ActingAsAdminBanner } from "./acting-as-admin-banner";
import { RailFrame } from "./shell/rail-state";
import { StaffNav, StaffNavPlaceholder } from "./shell/staff-shell";

/**
 * The staff shell (S-41) around every /dashboard page: the acting-as-admin bar
 * across the top, the navigation sidebar (a top bar on phones), and the page.
 * The sidebar pushes the page: 240px, or 64px once collapsed (RailFrame).
 * The shell pads the page (20px 32px 32px; 12px 16px 24px on phones), so pages
 * don't add outer padding of their own. A page that wants dark, whatever the
 * system says, renders an element with data-page-theme="dark" (globals.css).
 */
export default function DashboardLayout({ children }: { children: ReactNode }) {
  return (
    <RailFrame
      data-staff-shell
      className="group/shell flex min-h-dvh flex-1 flex-col bg-page text-body text-ink [--admin-bar:0px] [--rail:240px] has-[[data-admin-bar]]:[--admin-bar:44px] data-[rail=collapsed]:[--rail:64px]"
    >
      <Suspense>
        <ActingAsAdminBanner />
      </Suspense>
      <div className="flex flex-1 flex-col md:grid md:grid-cols-[var(--rail)_minmax(0,1fr)] print:block">
        <Suspense fallback={<StaffNavPlaceholder />}>
          <StaffNav />
        </Suspense>
        <div className="flex min-w-0 flex-1 flex-col px-4 pt-3 pb-6 md:px-8 md:pt-5 md:pb-8 print:block print:p-0">
          <PageRefresh>{children}</PageRefresh>
        </div>
      </div>
    </RailFrame>
  );
}
