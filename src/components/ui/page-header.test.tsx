import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PageHeader } from "./page-header";

describe("PageHeader on a phone", () => {
  it("leaves a title the top bar shows to screen readers, taking no room", () => {
    expect(renderToStaticMarkup(<PageHeader title="Booking settings" />)).toMatch(/^<header class="[^"]*max-md:sr-only/);
  });

  it("keeps the actions and subtitle in sight", () => {
    const html = renderToStaticMarkup(<PageHeader title="Tables" subtitle="Six" actions={<button />} />);
    expect(html).toMatch(/<h1 class="[^"]*max-md:sr-only/);
    expect(html.match(/max-md:sr-only/g)).toHaveLength(1);
  });

  it("shows a title of its own", () => {
    expect(renderToStaticMarkup(<PageHeader title="Add booking" />)).not.toContain("sr-only");
  });
});
