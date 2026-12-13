"use client";

import { PencilLine } from "lucide-react";
import { RowMenuItem } from "@/components/ui/row-menu";

/** "Edit email" in a person's More menu: opens the form in their row. */
export function EditEmailItem({ details }: { details: string }) {
  return (
    <RowMenuItem
      icon={<PencilLine aria-hidden strokeWidth={1.75} />}
      onSelect={() => {
        const form = document.getElementById(details);
        if (!(form instanceof HTMLDetailsElement)) return;
        form.open = true;
        form.querySelector<HTMLInputElement>('input[name="email"]')?.focus();
      }}
    >
      Edit email
    </RowMenuItem>
  );
}
