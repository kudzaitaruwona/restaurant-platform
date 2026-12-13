import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { MenuScreen } from "./menu-screen";

vi.mock("@/lib/tenant", () => ({
  getTenantContext: async () => ({ restaurantId: "r", staffId: "s", role: "owner" }),
}));
vi.mock("@/lib/menu", () => ({
  getMenu: async () => ({
    categories: [],
    currencyMode: "both",
    menuToken: "token",
    pricing: { rate: null, usdStep: "0.01", zigStep: "10" },
    rateSetAt: null,
    timezone: "Africa/Harare",
  }),
}));
vi.mock("@/lib/specials", () => ({ listSpecials: async () => [] }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));

it("puts the side column beside the list by the room the page has, not the window's width", async () => {
  // The sidebar takes 240px of the window, so a viewport breakpoint squeezes the list.
  const html = renderToStaticMarkup(await MenuScreen());

  expect(html).toContain("@3xl:grid-cols-[minmax(0,1fr)_360px]");
  expect(html).not.toContain("lg:grid-cols-[minmax(0,1fr)_360px]");
});
