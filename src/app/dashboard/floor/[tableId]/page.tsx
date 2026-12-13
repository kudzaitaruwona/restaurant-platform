import type { Metadata } from "next";
import { Suspense } from "react";
import { TableDetailScreen } from "../table-detail-screen";
import { PageSkeleton } from "../../page-skeleton";

export const metadata: Metadata = { title: "Table" };

async function Detail({ params }: { params: Promise<{ tableId: string }> }) {
  return <TableDetailScreen tableId={(await params).tableId} />;
}

export default function Page({ params }: PageProps<"/dashboard/floor/[tableId]">) {
  return (
    <main className="flex flex-1 flex-col">
      <Suspense fallback={<PageSkeleton shape="list" />}>
        <Detail params={params} />
      </Suspense>
    </main>
  );
}
