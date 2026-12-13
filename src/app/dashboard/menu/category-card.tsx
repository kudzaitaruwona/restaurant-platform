import type { ReactNode } from "react";
import { cardClassName } from "@/components/ui/card";
import { cn } from "@/lib/utils";

/**
 * One category of the menu editor (S-41): a card whose head holds the reorder
 * controls (owners), the name and the item count; for owners, the editor
 * (rename, archive) folded under it; then the item rows.
 * Server-friendly, so the sortable list and the staff list draw the same card.
 */
export function CategoryCard({
  controls,
  head,
  editor,
  dragging = false,
  id,
  children,
}: {
  controls?: ReactNode;
  head: ReactNode;
  /** A <details> whose summary sits in the head's right corner. */
  editor?: ReactNode;
  dragging?: boolean;
  /** The anchor the editor's jump links point at. */
  id?: string;
  children: ReactNode;
}) {
  return (
    <section id={id} className={cn(cardClassName, "relative scroll-mt-20 overflow-hidden", dragging && "opacity-50")}>
      <div
        className={cn(
          "flex items-center gap-1 border-b border-line py-2 pr-3 pl-1.5 sm:pr-4",
          editor && "pr-14 sm:pr-14",
        )}
      >
        {controls}
        <div className={cn("min-w-0 flex-1", !controls && "pl-2.5")}>{head}</div>
      </div>
      {editor}
      {children}
    </section>
  );
}
