import { describe, expect, it } from "vitest";
import { readPhone } from "@/lib/phone";

// #143: one phone rule from libphonenumber-js, for settings and bookings alike.
const read = (code: string, typed: string) => {
  const r = readPhone(code, typed);
  return r.kind === "number" ? r.e164 : r.kind === "blank" ? "blank" : r.problem;
};

describe("readPhone", () => {
  it.each([
    ["+263", "0772000102", "+263772000102"],
    ["+263", "772000102", "+263772000102"],
    ["+263", "263772000102", "+263772000102"],
    ["+263", "+263 (0)77 200 0102", "+263772000102"],
    ["+27", "0027821234567", "+27821234567"],
    ["+44", "07911 123456", "+447911123456"],
    ["+39", "06 1234 5678", "+390612345678"],
    ["+49", "030 123456", "+4930123456"],
  ])("reads %j typed %j as %j", (code, typed, want) => {
    expect(read(code, typed)).toBe(want);
  });

  // The issue's cases: typed without a +, they start with the chosen code.
  it.each([
    // The code typed out, and the rest alone a real number: read as the whole number.
    ["+39", "39 06 1234 5678", "+390612345678"],
    ["+49", "49 30 123456", "+4930123456"],
    // The six-digit countries' codes are not doubled.
    ["+298", "298 211234", "+298211234"],
    ["+298", "211234", "+298211234"],
    ["+299", "299 321234", "+299321234"],
    ["+299", "321234", "+299321234"],
    ["+376", "376 712345", "+376712345"],
    ["+376", "712345", "+376712345"],
    // Both readings give the same number: nothing to choose between.
    ["+1", "1 415 555 2671", "+14155552671"],
    ["+84", "84 84 123 4567", "+84841234567"],
    // Italy keeps its leading 0 (no trunk prefix), so 039 is Monza's area code, not a
    // dropped 0 before +39; the code typed out (+39 123 4567...) is not a number.
    ["+39", "039 123 4567", "+390391234567"],
    ["+39", "039 1234567", "+390391234567"],
    ["+39", "039 231 2345", "+390392312345"],
    ["+39", "0392312345", "+390392312345"],
  ])("places %j typed %j without a +: %j", (code, typed, want) => {
    expect(read(code, typed)).toBe(want);
  });

  it.each([
    // Both readings are real numbers: a short landline under +39 / +49 that begins like its code.
    ["+39", "390104567"],
    ["+39", "39 011 4567"],
    ["+49", "490104567"],
    ["+49", "49 011 4567"],
    // Neither is, but the code is at the front: ask rather than guess.
    ["+298", "298000456"],
    ["+299", "299000456"],
    ["+376", "376000456"],
    ["+84", "084 123 4567"], // +84841234567 or +841234567
    ["+55", "55 99123 4567"], // +5555991234567 or +55991234567
    // Another country's number, typed without its +.
    ["+263", "27821234567"],
    // Under +263, a number without a + whose digits begin 263 and could only be read with
    // the code twice: no Zimbabwean number begins 263, so it isn't given it twice (#88).
    ["+263", "263772000"],
    ["+263", "0263123456"],
    ["+263", "263263772000"],
    // A real number here only if a 0 the country doesn't drop were dropped: not guessed.
    ["+39", "0 347 123 4567"],
  ])("asks for a + and the country code: %j typed %j", (code, typed) => {
    expect(read(code, typed)).toBe("phoneCountry");
  });

  it.each(["", "   "])("reads %j as nothing typed", (typed) => {
    expect(read("+263", typed)).toBe("blank");
  });

  it.each(["()", "-", "+", " - ", "(  )", "+-"])("refuses the punctuation-only or empty-number input %j", (typed) => {
    expect(read("+263", typed)).toBe("phone");
  });

  it.each(["abc", "+26377123abc", "077 200 01x2", "0772000102;"])("refuses %j: not a number", (typed) => {
    expect(read("+263", typed)).toBe("phone");
  });

  it.each([
    ["0772000", "phoneShort"],
    ["0", "phoneShort"],
    ["00", "phoneShort"],
    ["+263 77 200", "phoneShort"],
    ["+1234567890123456", "phoneLong"],
    ["07712345678901234", "phoneLong"],
  ])("says why %j is refused", (typed, why) => {
    expect(read("+263", typed)).toBe(why);
  });

  it("asks for the country code when the box has none and the number needs it", () => {
    expect(read("abc", "0772000102")).toBe("phoneCountry");
    expect(read("abc", "+263772000102")).toBe("+263772000102");
  });

  it("only ever returns what the database CHECKs accept", () => {
    for (const typed of ["+290 2345", "+290 21234", "+683 4012", "+500 12345"]) {
      const r = readPhone("+263", typed);
      if (r.kind === "number") expect(r.e164).toMatch(/^[+][1-9][0-9]{7,14}$/);
    }
  });
});
