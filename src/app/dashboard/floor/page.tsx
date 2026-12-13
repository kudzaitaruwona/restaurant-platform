import type { Metadata } from "next";
import { Suspense } from "react";
import { FloorScreen } from "./floor-screen";
import { PageSkeleton } from "../page-skeleton";

export const metadata: Metadata = { title: "Floor" };

export default function Page() {
  return (
    <main className="flex min-h-full flex-col gap-5">
      <Suspense fallback={<PageSkeleton shape="floor" />}>
        <FloorScreen />
      </Suspense>
    </main>
  );
}
