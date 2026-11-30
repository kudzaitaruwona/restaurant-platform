import { describe, expect, it } from "vitest";
import {
  isTimeZone,
  parseRestaurantSettings,
  timezoneChoices,
  timeZoneOptions,
} from "./restaurant-settings";

const valid = {
  name: "Mama's Kitchen",
  contactPhone: "+263771234567",
  wifiName: "Mamas Guest",
  wifiPassword: "sadza-and-stew",
  currencyMode: "both",
  timezone: "Africa/Harare",
};

function parse(overrides: Record<string, string> = {}) {
  const form = new FormData();
  for (const [key, value] of Object.entries({ ...valid, ...overrides })) {
    form.set(key, value);
  }
  return parseRestaurantSettings(form);
}

describe("parseRestaurantSettings", () => {
  it("refuses a Wi-Fi password with no network name, by the name's field", () => {
    expect(parse({ wifiName: " ", wifiPassword: "sadza" })).toMatchObject({
      success: false,
      field: "wifiName",
      message: expect.stringContaining("Wi-Fi name"),
    });
  });

  it("accepts a Wi-Fi name without a password, and neither", () => {
    expect(parse({ wifiPassword: "" })).toMatchObject({ success: true });
    expect(parse({ wifiName: "", wifiPassword: "" })).toMatchObject({ success: true });
  });

  it("names the field a refusal is about", () => {
    expect(parse({ contactPhone: "abc" })).toMatchObject({ success: false, field: "contactPhone" });
    expect(parse({ name: "" })).toMatchObject({ success: false, field: "name" });
  });

  it("accepts a complete form", () => {
    expect(parse()).toEqual({ success: true, data: valid });
  });

  it("drops anything that isn't a setting, such as a smuggled restaurant id", () => {
    expect(parse({ restaurantId: "b", id: "b", slug: "taken" })).toEqual({
      success: true,
      data: valid,
    });
  });

  it("trims the name", () => {
    expect(parse({ name: "  Mama's  " })).toMatchObject({ data: { name: "Mama's" } });
  });

  it.each(["", "   ", "x".repeat(201)])("refuses the name %j", (name) => {
    expect(parse({ name })).toMatchObject({ success: false });
  });

  it("stores a blank optional field as nothing", () => {
    expect(
      parse({ contactPhone: " ", wifiName: "", wifiPassword: "" }),
    ).toMatchObject({
      data: { contactPhone: null, wifiName: null, wifiPassword: null },
    });
  });

  it.each([
    ["0771234567", "+263771234567"],
    ["077 123 4567", "+263771234567"],
    ["(077) 123-4567", "+263771234567"],
    ["771234567", "+263771234567"],
    ["263771234567", "+263771234567"],
    ["+27 82 123 4567", "+27821234567"],
    ["+263 77 123 4567", "+263771234567"],
    ["+263-77-123-4567", "+263771234567"],
    ["00263771234567", "+263771234567"],
    ["00 27 82 123 4567", "+27821234567"],
    ["+263 (0)77 123 4567", "+263771234567"],
    ["(+263) (0)77 123 4567", "+263771234567"],
    ["00263 (0) 77 123 4567", "+263771234567"],
    ["263 (0)77 123 4567", "+263771234567"],
    ["(0)77 123 4567", "+263771234567"],
    ["0242 123 456", "+263242123456"],
  ])("saves %j in E.164", (typed, stored) => {
    expect(parse({ contactPhone: typed })).toMatchObject({
      data: { contactPhone: stored },
    });
  });

  it.each([
    "07712345678901234", // too long
    "+063771234567", // no country code starts with 0
    "+2637712345678901", // 16 digits
    "+26377123abc",
    "+",
    "27821234567", // another country's, without its +
    "123",
    "0",
    "00",
    "077123",
    "024 212 345", // not a number to libphonenumber-js
    "()", // punctuation only is not blank (#143)
    "-",
    "+",
    "490104567", // begins like a +49 code: ask for the +
    "0263123456", // local, beginning as the code does: not given it twice (bookings' rule)
    "263772000",
  ])("refuses the phone number %j", (contactPhone) => {
    expect(parse({ contactPhone })).toMatchObject({ success: false });
  });

  it("keeps a Wi-Fi password exactly as typed: spaces can be part of it", () => {
    expect(parse({ wifiPassword: " two words " })).toMatchObject({
      data: { wifiPassword: " two words " },
    });
  });

  it.each(["usd_only", "zig_only", "usd_primary", "zig_primary", "both"])(
    "accepts the currency mode %s",
    (currencyMode) => {
      expect(parse({ currencyMode })).toMatchObject({ data: { currencyMode } });
    },
  );

  it("refuses an unknown currency mode", () => {
    expect(parse({ currencyMode: "gold" })).toMatchObject({ success: false });
  });

  // The parser checks a zone's shape only; isTimeZone is the one test of a name.
  it.each(["Africa/Johannesburg", "Europe/London", "UTC"])(
    "isTimeZone accepts the timezone %s",
    (timezone) => {
      expect(isTimeZone(timezone)).toBe(true);
    },
  );

  // Real names this runtime's list may leave out, so a restaurant can hold them.
  it.each([
    "Asia/Kolkata",
    "Europe/Kyiv",
    "US/Eastern",
    "Etc/UTC",
    "GMT",
    "Etc/GMT+2",
  ])("isTimeZone accepts the alias %s, which the list needn't have", (timezone) => {
    expect(isTimeZone(timezone)).toBe(true);
  });

  // Whether a changed name is real is decided on save, against what is stored.
  it.each(["Mars/Olympus", "africa/harare", "AFRICA/HARARE", "+02:00", "CAT", ""])(
    "doesn't take %j as a timezone",
    (timezone) => {
      expect(isTimeZone(timezone)).toBe(false);
    },
  );

  it.each(["", "x".repeat(101)])("refuses the timezone %j by shape", (timezone) => {
    expect(parse({ timezone })).toMatchObject({ success: false });
  });

  it("offers the default timezone", () => {
    expect(timezoneChoices()).toContain("Africa/Harare");
  });

  it("accepts every timezone it offers, whatever this runtime's list holds", () => {
    expect(timezoneChoices().filter((zone) => !isTimeZone(zone))).toEqual([]);
  });

  it("offers a stored timezone that isn't on the list, in order", () => {
    const options = timeZoneOptions("US/Eastern");
    expect(options).toContain("US/Eastern");
    expect(options).toEqual([...options].sort());
  });

  it("offers each timezone once, from the one list the New restaurant sheet shares", () => {
    expect(timeZoneOptions("Africa/Harare")).toBe(timezoneChoices());
    expect(timezoneChoices()).toBe(timezoneChoices());
  });

  it("refuses a form with a field missing, rather than blanking it", () => {
    const form = new FormData();
    form.set("name", "Mama's Kitchen");
    expect(parseRestaurantSettings(form)).toMatchObject({ success: false });
  });

  it("never repeats what was typed in the message", () => {
    const result = parse({
      wifiPassword: "secret-password".repeat(20),
      contactPhone: "secret-phone",
    });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toContain("secret-");
  });
});
