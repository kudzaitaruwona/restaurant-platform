import "server-only";
import { parsePhoneNumberFromString, validatePhoneNumberLength } from "libphonenumber-js/min";

/**
 * The one phone rule, for restaurant settings and bookings alike (#143). The
 * national-length table it replaces was hand-made and wrong for some landlines.
 * libphonenumber-js (min metadata) is imported here only, which is server-only, so
 * none of it reaches a client bundle.
 *
 * A number typed with + or 00 is read as international. One typed without them is
 * read two ways when it begins with the chosen country code (after any leading
 * zeros): as a national number (the code is part of it) or as the whole international
 * number (the code was typed out). It is accepted only when the readings that are
 * real numbers are all the same number; when they differ or none is, it is refused
 * with a request for + and the country code, and is never rewritten, because a
 * message and its manage link must not go to a guessed number.
 */

export type PhoneProblem = "phone" | "phoneShort" | "phoneLong" | "phoneCountry";

export const phoneProblemMessages = {
  phoneLong: "That number looks too long. Check the digits and the country code.",
  phoneCountry:
    "We can't tell which country that number is in. Enter it in full, starting with + and the country code.",
  phoneShort: "That number looks too short. Check the digits and the country code.",
} as const;

/** The digits of a country code typed as 263, +263 or 00263; null when it isn't one. */
export function codeDigits(countryCode: string) {
  const match = /^(?:\+|00)?([1-9][0-9]{0,3})$/.exec(countryCode.replace(/[\s().-]/g, ""));
  return match ? match[1] : null;
}

/** What bookings_guest_phone_e164 accepts, and so what every stored number must be. */
export const E164 = /^[+][1-9][0-9]{7,14}$/;

export type PhoneReading =
  /** Nothing typed (spaces only): the caller decides whether that is allowed. */
  | { kind: "blank" }
  | { kind: "number"; e164: string }
  | { kind: "refused"; problem: PhoneProblem };

type Candidate = { e164: string } | { problem: PhoneProblem };

/** A candidate international number: E.164 if it is a real number, else why not. */
function check(international: string): Candidate {
  const parsed = parsePhoneNumberFromString(international);
  if (parsed?.isValid() && E164.test(parsed.number)) return { e164: parsed.number };
  const length = validatePhoneNumberLength(international);
  const digits = international.replace(/\D/g, "").length;
  if (length === "TOO_SHORT" || digits < 8) return { problem: "phoneShort" };
  if (length === "TOO_LONG" || digits > 15) return { problem: "phoneLong" };
  // Valid for its country but under the 8 digits the database check allows.
  if (parsed?.isValid()) return { problem: "phoneShort" };
  return { problem: "phone" };
}

/** `typed` read in the country of `countryCode` (263, +263 or 00263) when it says none of its own. */
export function readPhone(countryCode: string, typed: string): PhoneReading {
  const text = typed.trim();
  if (text === "") return { kind: "blank" };
  // Letters, and punctuation-only input like "()", are never a number.
  if (/[^0-9\s().+-]/.test(text) || !/[0-9]/.test(text)) return { kind: "refused", problem: "phone" };
  if (/^(?:\+|00)/.test(text)) {
    const result = check(text.replace(/^00/, "+"));
    return "e164" in result ? { kind: "number", e164: result.e164 } : { kind: "refused", problem: result.problem };
  }
  const code = codeDigits(countryCode);
  if (code === null) return { kind: "refused", problem: "phoneCountry" };

  const digits = text.replace(/\D/g, "");
  const significant = digits.replace(/^0+/, "");
  // The library's reading in the chosen country follows that country's own trunk rules
  // (Italy keeps its leading 0). A 0 dropped only by us, which the library wouldn't
  // drop, is never a number to accept: it only says why the input was refused.
  const parsed = parsePhoneNumberFromString(text, { defaultCallingCode: code });
  const dropped = check(`+${code}${digits.replace(/^0/, "")}`);
  const national: Candidate = parsed?.isValid()
    ? check(parsed.number)
    : { problem: "e164" in dropped ? "phoneCountry" : dropped.problem };

  if (!significant.startsWith(code)) {
    if ("e164" in national) return { kind: "number", e164: national.e164 };
    // Not a number here, but a real one in another country: ask for its + and code.
    const whole = significant === "" ? undefined : check(`+${significant}`);
    if (whole !== undefined && "e164" in whole) return { kind: "refused", problem: "phoneCountry" };
    return { kind: "refused", problem: national.problem };
  }

  // It begins with the code, so it reads two ways: national (the code is part of it;
  // read with the code kept too, as the library itself drops a code it finds at the
  // front when that makes the number fit) or the whole number with the code typed out.
  const numbers = new Set(
    [national, check(`+${code}${digits}`), check(`+${significant}`)].flatMap((c) => ("e164" in c ? [c.e164] : [])),
  );
  // Two different numbers, or none: only the guest knows which was meant.
  if (numbers.size !== 1) return { kind: "refused", problem: "phoneCountry" };
  const [e164] = numbers;
  // No Zimbabwean number begins 263, so one typed without a + isn't given the code twice (#88).
  if (code === "263" && e164.startsWith("+263263")) return { kind: "refused", problem: "phoneCountry" };
  return { kind: "number", e164 };
}
