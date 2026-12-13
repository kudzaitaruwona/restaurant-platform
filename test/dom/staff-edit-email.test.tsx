import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { EditEmailItem } from "@/app/dashboard/staff/edit-email-item";

describe("Edit email in a person's More menu", () => {
  it("opens the form in their row and puts the cursor in it", async () => {
    render(
      <>
        <EditEmailItem details="email-1" />
        <details id="email-1">
          <summary>Edit email</summary>
          <input name="email" aria-label="New email" />
        </details>
      </>,
    );

    await userEvent.click(screen.getByRole("menuitem", { name: "Edit email" }));

    expect(document.querySelector("details")?.open).toBe(true);
    expect(document.activeElement).toBe(screen.getByLabelText("New email"));
  });
});
