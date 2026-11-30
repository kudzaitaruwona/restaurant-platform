import { describe, expect, it } from "vitest";
import {
  deactivateConfirmation,
  reactivateConfirmation,
  roleConfirmation,
} from "./confirmations";

describe("the staff screen's confirmations", () => {
  it("tells you that demoting yourself costs you access", () => {
    const c = roleConfirmation({ displayName: "Tendai", role: "owner", you: true });
    expect(c.title).toBe("Make yourself staff?");
    expect(c.description).toMatch(/You'll lose access/);
    expect(c.tone).toBe("danger");
  });

  it("confirms role changes on others, both ways", () => {
    expect(roleConfirmation({ displayName: "Rudo", role: "staff", you: false }).title).toBe(
      "Make Rudo an owner?",
    );
    const demote = roleConfirmation({ displayName: "Rudo", role: "owner", you: false });
    expect(demote.title).toBe("Make Rudo staff?");
    expect(demote.description).toMatch(/^They'll lose access/);
  });

  it("says deactivating signs the person out at once and can be undone here (#90)", () => {
    expect(deactivateConfirmation({ displayName: "Tendai", you: true }).description).toBe(
      "You'll be signed out at once and won't be able to sign in. Another owner can reactivate you later from this page.",
    );
    expect(deactivateConfirmation({ displayName: "Rudo", you: false }).description).toBe(
      "They'll be signed out at once and won't be able to sign in. You can reactivate them later from this page.",
    );
  });

  it("asks before reactivating, saying who signs in again and as what (#90)", () => {
    const c = reactivateConfirmation({
      displayName: "Rudo",
      email: "rudo@example.test",
      role: "staff",
      goesOverOwnerLimit: false,
    });
    expect(c.title).toBe("Reactivate Rudo?");
    expect(c.description).toBe("They'll be able to sign in again with rudo@example.test, as staff.");
    expect(c.confirmLabel).toBe("Reactivate");
    expect(c.tone).toBe("primary");
  });

  it("notes the soft limit when reactivating an owner would go over it, without blocking (S-26)", () => {
    const over = reactivateConfirmation({
      displayName: "Rudo",
      email: "rudo@example.test",
      role: "owner",
      goesOverOwnerLimit: true,
    });
    expect(over.description).toBe(
      "They'll be able to sign in again with rudo@example.test, as an owner. The standard plan includes one owner login. Reactivating another owner goes over that, but isn't blocked.",
    );
    const first = reactivateConfirmation({
      displayName: "Rudo",
      email: "rudo@example.test",
      role: "owner",
      goesOverOwnerLimit: false,
    });
    expect(first.description).not.toMatch(/standard plan/);
  });
});
