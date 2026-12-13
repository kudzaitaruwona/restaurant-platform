"use client";

import { useEffect, useRef } from "react";
import { Select } from "@/components/ui/input";

/**
 * The category choice of an add form that clears itself after each save
 * (`resetOnSuccess`). A form's reset puts a select back on its first option, so
 * adding five dishes to Drinks meant choosing Drinks five times (#113). This
 * puts the choice back after the reset. Without JavaScript it's a plain select.
 */
export function RememberedCategorySelect({
  categories,
}: {
  categories: { id: string; name: string }[];
}) {
  const wrapper = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const select = wrapper.current?.querySelector("select");
    const form = select?.form;
    if (!select || !form) return;
    // `reset` fires before the controls go back, so read the choice now and put it back after.
    const keep = () => {
      const chosen = select.value;
      queueMicrotask(() => {
        if (chosen) select.value = chosen;
      });
    };
    form.addEventListener("reset", keep);
    return () => form.removeEventListener("reset", keep);
  }, []);

  return (
    <span ref={wrapper} className="contents">
      <Select name="categoryId">
        {categories.map((category) => (
          <option key={category.id} value={category.id}>
            {category.name}
          </option>
        ))}
      </Select>
    </span>
  );
}
