import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Field, Input } from "./input";

const field = (error?: string) =>
  renderToStaticMarkup(
    <Field label="Name" error={error} errorId="name-error">
      <Input name="name" aria-describedby={error && "name-error"} />
    </Field>,
  );

describe("Field", () => {
  it("keeps a refusal out of the label, so it describes the control and doesn't name it", () => {
    const html = field("Enter a name.");
    const [label] = /<label[\s\S]*<\/label>/.exec(html)!;
    expect(label).not.toContain("Enter a name.");
    expect(html).toMatch(/<span id="name-error" role="alert"[^>]*>Enter a name\.<\/span>/);
  });

  it("wraps the label the same way with and without a refusal, so the control isn't remounted", () => {
    const [before] = /^.*?<input/.exec(field())!;
    expect(field("Enter a name.").startsWith(before)).toBe(true);
    expect(field()).not.toContain("role=\"alert\"");
  });
});

describe("Field's hint", () => {
  const hinted = (hint?: string, control = <Input name="phone" aria-describedby="phone-error" />) =>
    renderToStaticMarkup(
      <Field label="Phone" hint={hint}>
        {control}
      </Field>,
    );

  it("describes the control instead of naming it", () => {
    const html = hinted("Guests see it.");
    const [label] = /<label[\s\S]*<\/label>/.exec(html)!;
    expect(label).not.toContain("Guests see it.");
    const [, id] = /<span id="([^"]+)"[^>]*>Guests see it\./.exec(html)!;
    expect(html).toContain(`aria-describedby="phone-error ${id}"`);
  });

  it("reaches a control inside a wrapper", () => {
    const html = hinted("Guests see it.", <span><input name="slug" /></span>);
    expect(html).toMatch(/<span><input aria-describedby="[^"]+" name="slug"/);
  });

  it("keeps the same wrapping while a passed hint is empty, so the control isn't remounted", () => {
    expect(hinted(undefined)).toMatch(/^<div[^>]*><label/);
    expect(hinted(undefined)).toContain('aria-describedby="phone-error"');
  });

  it("is a bare label without a hint or a refusal", () => {
    expect(renderToStaticMarkup(<Field label="Phone"><Input /></Field>)).toMatch(/^<label/);
  });
});
