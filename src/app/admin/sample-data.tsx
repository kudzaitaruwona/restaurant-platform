"use client";

import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Field, Input } from "@/components/ui/input";
import { Notice } from "@/components/ui/notice";
import { settleSave } from "@/lib/save-refresh";
import { announceSend } from "../dashboard/refusals";
import { currentPage, useRefresh, useSaySaved } from "../page-refresh";

/**
 * "Add sample data" on a restaurant with no menu and no tables (S-51): says what
 * will be added, takes a contact phone for one that has none, then posts. The
 * route refuses a restaurant that has anything, whatever this screen showed.
 */
export function SampleData({
  restaurantId,
  restaurantName,
  rate,
}: {
  restaurantId: string;
  restaurantName: string;
  rate: string;
}) {
  const refresh = useRefresh();
  const saySaved = useSaySaved();
  const section = useRef<HTMLElement>(null);
  const phone = () => section.current?.querySelector<HTMLInputElement>('input[name="contactPhone"]');
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  // `pending` before it has rendered: a second press posts nothing.
  const sending = useRef(false);

  async function add() {
    if (sending.current) return;
    sending.current = true;
    announceSend(Symbol("sample-data"));
    setPending(true);
    setError(undefined);
    try {
      const body = new FormData();
      body.set("contactPhone", phone()?.value ?? "");
      const response = await fetch(`/api/admin/restaurants/${restaurantId}/sample-data`, {
        method: "POST",
        body,
      });
      const answer = await response.json().catch(() => undefined);
      if (!response.ok) {
        setError(answer?.error ?? "That didn't work. Try again.");
        if (answer?.field === "contactPhone") phone()?.focus();
        return;
      }
      setOpen(false);
      await settleSave({
        form: section.current!,
        saved: { message: `Sample data added to ${restaurantName}.` },
        refresh,
        page: currentPage,
        inForm: (what) => what && saySaved(what),
        onPage: saySaved,
      });
    } catch {
      setError("That didn't work. Try again.");
    } finally {
      sending.current = false;
      setPending(false);
    }
  }

  return (
    <section ref={section} className="flex flex-col items-start gap-3 border-t border-line p-4 md:px-5">
      <h4 className="text-caption font-medium text-ink-2">Sample data</h4>
      <p className="max-w-2xl text-caption text-ink-2">
        Fill this empty restaurant with an example menu, tables and booking hours.
      </p>
      <Button
        type="button"
        variant="secondary"
        size="compact"
        onClick={() => {
          setError(undefined);
          setOpen(true);
        }}
      >
        Add sample data
      </Button>
      <ConfirmDialog
        open={open}
        title={`Add sample data to ${restaurantName}?`}
        description={
          <>
            <p>This adds, and shows to customers straight away:</p>
            <ul className="mt-2 list-disc pl-5">
              <li>3 menu categories with 10 priced items, one of them sold out</li>
              <li>6 tables with their own QR codes</li>
              <li>Lunch and dinner hours every day, if none are set, and online booking on</li>
              <li>2 example bookings with no phone numbers, so nobody is messaged</li>
              <li>
                A made-up rate of {rate} ZiG to the dollar, if ZiG prices are shown and no rate is
                set. Change it before real use.
              </li>
            </ul>
            <p className="mt-2">There is no one-step undo.</p>
          </>
        }
        confirmLabel="Add sample data"
        tone="primary"
        pending={pending}
        onConfirm={add}
        onCancel={() => setOpen(false)}
      >
        <div className="flex flex-col gap-3">
          <Field
            label="Contact phone"
            hint="Needed for booking if the restaurant has none. A number already saved is kept."
          >
            <Input
              name="contactPhone"
              type="tel"
              autoComplete="off"
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void add();
                }
              }}
            />
          </Field>
          {error && (
            <Notice role="alert" tone="danger">
              {error}
            </Notice>
          )}
        </div>
      </ConfirmDialog>
    </section>
  );
}
