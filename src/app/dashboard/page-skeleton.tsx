import { cn } from "@/lib/utils";

const block = "rounded-card bg-surface-2 motion-safe:animate-pulse";

/** The shapes a staff screen arrives in, so it doesn't jump from a line of text to a full page. */
const shapes = {
  home: ["grid gap-3 sm:grid-cols-3", 3, "h-20"],
  floor: ["grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4", 6, "h-36"],
  columns: ["grid gap-3 md:grid-cols-3", 3, "h-48"],
  list: ["flex flex-col gap-3", 4, "h-20"],
} as const;

export function PageSkeleton({
  shape,
  label = "Loading…",
}: {
  shape: keyof typeof shapes;
  /** What screen readers hear in place of the blocks. */
  label?: string;
}) {
  const [layout, count, height] = shapes[shape];
  return (
    <div role="status" className="flex flex-col gap-5">
      <span className="sr-only">{label}</span>
      <span aria-hidden className={cn(block, "h-8 w-40")} />
      <div aria-hidden className={layout}>
        {Array.from({ length: count }, (_, index) => (
          <span key={index} className={cn(block, height)} />
        ))}
      </div>
    </div>
  );
}
