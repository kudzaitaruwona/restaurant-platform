import type { Metadata } from "next";
import { Suspense } from "react";
import { Dashboard } from "./dashboard";
import { PageSkeleton } from "./page-skeleton";

export const metadata: Metadata = { title: "Home" };

export default function DashboardPage() {
  return (
    <Suspense fallback={<PageSkeleton shape="home" />}>
      <Dashboard />
    </Suspense>
  );
}
