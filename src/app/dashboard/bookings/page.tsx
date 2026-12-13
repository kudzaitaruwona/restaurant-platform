import type { Metadata } from "next";
import { Suspense } from "react";
import { BookingsScreen } from "./bookings-screen";
import { PageSkeleton } from "../page-skeleton";

export const metadata: Metadata = { title: "Bookings" };

export default function Page({ searchParams }: PageProps<"/dashboard/bookings">) {
  return (
    <main className="flex flex-col gap-5">
      <Suspense fallback={<PageSkeleton shape="list" />}>
        <BookingsScreen searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
