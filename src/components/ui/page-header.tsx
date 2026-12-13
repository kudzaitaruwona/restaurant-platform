import type { ReactNode } from "react";
import { navItems } from "@/app/dashboard/shell/nav";
import { cn } from "@/lib/utils";

/** The names the phone's top bar shows, from the staff shell's navigation. */
const topBarTitles: ReadonlySet<ReactNode> = new Set(navItems.map(({ label }) => label));

/**
 * The top of a staff page (S-41): a 24px semibold title, an optional quiet
 * subtitle, and the page's actions on the right (the primary one last). On a
 * phone the actions wrap under the title. A title the shell's top bar already
 * shows there ("Tables") is only for screen readers below 768px, and with nothing
 * else in it the header takes no room. Server-friendly.
 */
export function PageHeader({
  title,
  subtitle,
  actions,
  className,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  const inTopBar = topBarTitles.has(title);
  return (
    <header
      className={cn(
        "flex min-h-12 flex-wrap items-center justify-between gap-x-4 gap-y-3",
        inTopBar && !subtitle && !actions && "max-md:sr-only",
        inTopBar && !subtitle && actions && "max-md:justify-end",
        className,
      )}
    >
      <div className={cn("flex min-w-0 flex-col gap-1", inTopBar && !subtitle && "max-md:sr-only")}>
        <h1
          className={cn(
            "text-heading font-semibold tracking-[-0.01em] text-ink",
            inTopBar && subtitle && "max-md:sr-only",
          )}
        >
          {title}
        </h1>
        {subtitle && <p className="text-body text-ink-2">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}
