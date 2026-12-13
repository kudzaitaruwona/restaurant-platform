"use client";

import { useEffect, useRef, useState } from "react";
import { calculatedZigNote, type Pricing } from "@/lib/pricing";
import { Field, inputClassName } from "../field";

/**
 * The USD and ZiG price fields of the item form, with the value a blank ZiG
 * field would get (spec 02 › Items). Calculated in the browser with the same
 * module the public page uses, so the two can't disagree. `saved` is the item
 * being edited: the add form has none.
 */
export function ItemPriceFields({
  pricing,
  saved,
}: {
  pricing: Pricing;
  saved?: { priceUsd: string | null; priceZig: string | null };
}) {
  const savedUsd = saved?.priceUsd ?? "";
  const [usd, setUsd] = useState(savedUsd);
  const anchor = useRef<HTMLDivElement>(null);

  // ActionForm resets the form after a save, which React doesn't see.
  useEffect(() => {
    const form = anchor.current?.closest("form");
    const clear = () => setUsd(savedUsd);
    form?.addEventListener("reset", clear);
    return () => form?.removeEventListener("reset", clear);
  }, [savedUsd]);

  const note = calculatedZigNote(usd, pricing);

  return (
    <div ref={anchor} className="grid gap-4 @md:grid-cols-2 @md:items-start">
      <Field label="Price (USD)">
        <input
          name="priceUsd"
          inputMode="decimal"
          value={usd}
          onChange={(event) => setUsd(event.target.value)}
          className={`${inputClassName} tabular-nums`}
        />
      </Field>
      <Field
        label="Price (ZiG)"
        hint={
          <>
            Leave blank to calculate it.{note && <span role="status"> {note}</span>}
          </>
        }
      >
        <input
          name="priceZig"
          inputMode="decimal"
          defaultValue={saved?.priceZig ?? ""}
          className={`${inputClassName} tabular-nums`}
        />
      </Field>
    </div>
  );
}
