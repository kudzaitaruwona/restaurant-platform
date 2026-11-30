import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignInForm } from "@/app/login/sign-in-form";
import { SIGN_IN_EXPIRY_SECONDS } from "@/lib/auth/sign-in-expiry";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
}));

const KEY = "sign-in-code:staff";
const form = (audience: "staff" | "admin" = "staff") =>
  render(
    <SignInForm
      audience={audience}
      destination="/dashboard"
      page="/login"
    />,
  );
const stored = (key = KEY) => window.sessionStorage.getItem(key);
const NOW = new Date("2026-12-01T10:00:00Z").getTime();

let respond: () => Response;
beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  respond = () => new Response("{}", { status: 200 });
  vi.stubGlobal("fetch", vi.fn(async () => respond()));
});
afterEach(() => vi.useRealTimers());

async function askForCode(email = "tendai@example.test") {
  const user = userEvent.setup();
  const view = form();
  await user.type(screen.getByLabelText("Email"), email);
  await user.click(screen.getByRole("button", { name: "Email me a code instead" }));
  await screen.findByLabelText("Code");
  return { user, view };
}

describe("keeping the code step across a refresh (#133)", () => {
  it("stores only the email and its expiry, in sessionStorage, once a code is sent", async () => {
    await askForCode();
    const value = JSON.parse(stored()!);
    expect(Object.keys(value).sort()).toEqual(["email", "expiresAt"]);
    expect(value.email).toBe("tendai@example.test");
    const lifetime = value.expiresAt - Date.now();
    expect(lifetime).toBeGreaterThan((SIGN_IN_EXPIRY_SECONDS - 5) * 1000);
    expect(lifetime).toBeLessThanOrEqual(SIGN_IN_EXPIRY_SECONDS * 1000);
    expect(window.localStorage.length).toBe(0);
    expect(document.cookie).toBe("");
  });

  it("stores nothing when the code could not be sent", async () => {
    respond = () => Response.json({ code: "x" }, { status: 500 });
    const user = userEvent.setup();
    form();
    await user.type(screen.getByLabelText("Email"), "tendai@example.test");
    await user.click(screen.getByRole("button", { name: "Email me a code instead" }));
    await screen.findByRole("alert");
    expect(stored()).toBeNull();
  });

  it("a refresh within the code's lifetime returns to the code step, with no new send", async () => {
    const { view } = await askForCode();
    view.unmount();
    vi.mocked(fetch).mockClear();
    form();
    expect(await screen.findByLabelText("Code")).toBeTruthy();
    expect(screen.getByText("tendai@example.test")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Use a different email" })).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("'Use a different email' clears it, and a refresh then starts at the email step", async () => {
    const { user, view } = await askForCode();
    await user.click(screen.getByRole("button", { name: "Use a different email" }));
    expect(stored()).toBeNull();
    view.unmount();
    form();
    expect(await screen.findByLabelText("Email")).toBeTruthy();
    expect(screen.queryByLabelText("Code")).toBeNull();
  });

  it("an expired entry is removed and not restored", () => {
    window.sessionStorage.setItem(
      KEY,
      JSON.stringify({ email: "tendai@example.test", expiresAt: Date.now() - 1 }),
    );
    form();
    expect(screen.getByLabelText("Email")).toBeTruthy();
    expect(stored()).toBeNull();
  });

  it("is removed when the code runs out while the page stays open", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["setTimeout", "clearTimeout", "Date"] });
    window.sessionStorage.setItem(
      KEY,
      JSON.stringify({ email: "tendai@example.test", expiresAt: NOW + 5000 }),
    );
    form();
    expect(screen.getByLabelText("Code")).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(5001);
    });
    expect(stored()).toBeNull();
  });

  it("is removed after a successful sign-in", async () => {
    const { user } = await askForCode();
    const input = screen.getByLabelText("Code");
    await user.type(input, "123456");
    await waitFor(() => expect(stored()).toBeNull());
  });

  it("is kept after a wrong code", async () => {
    const { user } = await askForCode();
    respond = () => Response.json({ code: "INVALID_OTP" }, { status: 400 });
    await user.type(screen.getByLabelText("Code"), "123456");
    await screen.findByRole("alert");
    expect(stored()).not.toBeNull();
  });

  it("a new code restarts the clock", async () => {
    window.sessionStorage.setItem(
      KEY,
      JSON.stringify({ email: "tendai@example.test", expiresAt: Date.now() + 60_000 }),
    );
    form();
    // Resend is available at once after a refresh: the pause is not stored.
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Send a new code/ }));
    await waitFor(() =>
      expect(JSON.parse(stored()!).expiresAt - Date.now()).toBeGreaterThan(300_000),
    );
  });

  it("ignores malformed or foreign entries", () => {
    window.sessionStorage.setItem(KEY, "not json");
    form();
    expect(screen.getByLabelText("Email")).toBeTruthy();
    expect(stored()).toBeNull();
  });

  it("keeps the staff and admin sign-ins apart", async () => {
    window.sessionStorage.setItem(
      "sign-in-code:admin",
      JSON.stringify({ email: "admin@example.test", expiresAt: Date.now() + 60_000 }),
    );
    form("staff");
    expect(screen.getByLabelText("Email")).toBeTruthy();
  });

  it("the admin form restores its own step", async () => {
    window.sessionStorage.setItem(
      "sign-in-code:admin",
      JSON.stringify({ email: "admin@example.test", expiresAt: Date.now() + 60_000 }),
    );
    form("admin");
    expect(await screen.findByLabelText("Code")).toBeTruthy();
  });
});

describe("a resent code and the old timer", () => {
  it("the first code's expiry does not remove the new code's email", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["setTimeout", "clearTimeout", "Date"] });
    window.sessionStorage.setItem(
      KEY,
      JSON.stringify({ email: "tendai@example.test", expiresAt: NOW + 5000 }),
    );
    form();
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    // Resend (the button is live at once after a refresh).
    await act(async () => {
      screen.getByRole("button", { name: /Send a new code/ }).click();
    });
    await act(async () => {
      vi.advanceTimersByTime(6000);
    });
    expect(stored()).not.toBeNull();
  });
});
