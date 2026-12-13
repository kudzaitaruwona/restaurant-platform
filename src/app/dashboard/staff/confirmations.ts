import type { Confirmation } from "../action-form";

/**
 * What the staff screen asks before it changes a person (S-41's in-page
 * dialogs). Addressed to the reader when the row is theirs: demoting or
 * deactivating yourself locks you out of this very page.
 */
export function roleConfirmation(member: {
  displayName: string;
  role: "owner" | "staff";
  you: boolean;
}): Confirmation {
  if (member.role !== "owner") {
    return {
      title: `Make ${member.displayName} an owner?`,
      description:
        "They'll be able to manage the menu and prices, staff, tables and settings, including other owners.",
      confirmLabel: "Make owner",
      cancelLabel: "Keep as staff",
      tone: "primary",
    };
  }
  if (member.you) {
    return {
      title: "Make yourself staff?",
      description:
        "You'll lose access to staff management, the menu, tables and settings, including this page. Only another owner can make you an owner again.",
      confirmLabel: "Make me staff",
      cancelLabel: "Stay owner",
      tone: "danger",
    };
  }
  return {
    title: `Make ${member.displayName} staff?`,
    description:
      "They'll lose access to the menu and prices, staff, tables and settings. They keep the kitchen, floor and bookings.",
    confirmLabel: "Make staff",
    cancelLabel: "Keep as owner",
    tone: "primary",
  };
}

export function deactivateConfirmation(member: {
  displayName: string;
  you: boolean;
}): Confirmation {
  // What can and can't be undone (#90): sessions end now, the person can come back.
  return member.you
    ? {
        title: "Deactivate yourself?",
        description:
          "You'll be signed out at once and won't be able to sign in. Another owner can reactivate you later from this page.",
        confirmLabel: "Deactivate me",
        cancelLabel: "Keep active",
      }
    : {
        title: `Deactivate ${member.displayName}?`,
        description:
          "They'll be signed out at once and won't be able to sign in. You can reactivate them later from this page.",
        confirmLabel: "Deactivate",
        cancelLabel: "Keep active",
      };
}

/**
 * Reactivating (#90) follows adding's rules: a second owner login goes over the
 * standard plan's one, which is said and never blocked (S-26).
 */
export function reactivateConfirmation(member: {
  displayName: string;
  email: string;
  role: "owner" | "staff";
  goesOverOwnerLimit: boolean;
}): Confirmation {
  const signsIn = `They'll be able to sign in again with ${member.email}, as ${member.role === "owner" ? "an owner" : "staff"}.`;
  return {
    title: `Reactivate ${member.displayName}?`,
    description:
      member.role === "owner" && member.goesOverOwnerLimit
        ? `${signsIn} The standard plan includes one owner login. Reactivating another owner goes over that, but isn't blocked.`
        : signsIn,
    confirmLabel: "Reactivate",
    cancelLabel: "Keep deactivated",
    tone: "primary",
  };
}
