import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RailFrame, railScript, setRailCollapsed } from "@/app/dashboard/shell/rail-state";
import { StaffNavigation } from "@/app/dashboard/shell/staff-rail";

vi.mock("next/navigation", () => ({ usePathname: () => "/dashboard/floor" }));

const shell = () =>
  render(
    <RailFrame data-testid="shell">
      <StaffNavigation
        restaurantName="Msasa Grill"
        role="owner"
        person={{ name: "Tariro", detail: "Admin" }}
        session={null}
      />
      <button type="button">Seat</button>
    </RailFrame>,
  );
const toggle = () => screen.getByRole("button", { name: "Sidebar" });
const state = () => [screen.getByTestId("shell").dataset.rail, toggle().getAttribute("aria-expanded")];

beforeEach(() => {
  document.cookie = "staff_rail=; path=/; max-age=0";
});

describe("the staff sidebar (S-41)", () => {
  it("is expanded until its button collapses it, and the button expands it again", async () => {
    const user = userEvent.setup();
    shell();
    expect(state()).toEqual(["expanded", "true"]);

    await user.click(toggle());
    expect(state()).toEqual(["collapsed", "false"]);

    await user.click(toggle());
    expect(state()).toEqual(["expanded", "true"]);
  });

  it.each([false, true])("is not changed by hover, focus or a tap elsewhere (collapsed: %s)", async (collapsed) => {
    setRailCollapsed(collapsed);
    const user = userEvent.setup();
    shell();
    const before = state();
    const nav = screen.getByRole("navigation", { name: "Staff" });

    await user.hover(nav);
    await user.tab();
    await user.tab();
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Seat" }));
    await user.click(nav);
    await user.click(screen.getAllByRole("link", { name: "Kitchen" })[0]);

    expect(state()).toEqual(before);
  });

  it("remembers the choice when the shell is rendered again", async () => {
    const user = userEvent.setup();
    const first = shell();
    await user.click(toggle());
    first.unmount();

    shell();
    expect(state()).toEqual(["collapsed", "false"]);
  });

  it("sets a collapsed width from the cookie before React runs", () => {
    const parsed = () => {
      const parent = document.createElement("div");
      parent.dataset.rail = "expanded";
      new Function("document", railScript)({ cookie: document.cookie, currentScript: { parentElement: parent } });
      return parent.dataset.rail;
    };
    expect(parsed()).toBe("expanded");
    document.cookie = "other=1; path=/";
    setRailCollapsed(true);
    expect(parsed()).toBe("collapsed");
    setRailCollapsed(false);
    expect(parsed()).toBe("expanded");
  });

  it("is expanded in the server's HTML, with that script inside the shell", () => {
    setRailCollapsed(true);
    const html = renderToStaticMarkup(<RailFrame>page</RailFrame>);
    expect(html).toContain('data-rail="expanded"');
    expect(html).toContain("<script");
  });
});
