import type { Metadata } from "next";
import { Suspense } from "react";
import { KitchenScreen } from "./kitchen-screen";
import { PageSkeleton } from "../page-skeleton";

export const metadata: Metadata = { title: "Kitchen" };

export default function Page() {
  return (
    <main data-page-theme="dark" className="flex flex-1 flex-col">
      <Suspense fallback={<PageSkeleton shape="columns" label="Loading the board…" />}>
        <KitchenScreen />
      </Suspense>
    </main>
  );
}
