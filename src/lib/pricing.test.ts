import { describe, expect, it } from "vitest";
import {
  amountsDisplay,
  calculatedZigNote,
  effectiveUsd,
  effectiveZig,
  formatUsd,
  formatZig,
  priceDisplay,
  promotionDisplay,
  rateAge,
  rateAgeLabel,
  shownPrices,
  specialUsd,
  specialZig,
  sumAmounts,
  timesQuantity,
} from "./pricing";

const pricing = { rate: "26.2", zigStep: "10", usdStep: "0.01" };
const noRate = { ...pricing, rate: null };

describe("effectiveZig", () => {
  it("rounds a calculated price up to the step: $8 at 26.2 is ZiG 210", () => {
    expect(effectiveZig({ priceUsd: "8", priceZig: null }, pricing)).toEqual({
      amount: "210",
      source: "calculated",
    });
  });

  it("keeps a price that already sits on the step", () => {
    // 5 * 26 = 130, exactly.
    expect(
      effectiveZig({ priceUsd: "5", priceZig: null }, { ...pricing, rate: "26" }),
    ).toMatchObject({ amount: "130" });
  });

  it("goes up for the smallest overshoot", () => {
    // 100 * 26.01 = 2601 -> 2610
    expect(
      effectiveZig({ priceUsd: "100", priceZig: null }, { ...pricing, rate: "26.01" }),
    ).toMatchObject({ amount: "2610" });
  });

  it("is exact where floating point is not", () => {
    // 1.1 * 10 is 11.000000000000002 in floating point, which would round up.
    expect(
      effectiveZig(
        { priceUsd: "1.1", priceZig: null },
        { rate: "10", zigStep: "1", usdStep: "0.01" },
      ),
    ).toMatchObject({ amount: "11" });
  });

  it("uses the restaurant's step", () => {
    expect(
      effectiveZig({ priceUsd: "8", priceZig: null }, { ...pricing, zigStep: "50" }),
    ).toMatchObject({ amount: "250" });
    expect(
      effectiveZig({ priceUsd: "8", priceZig: null }, { ...pricing, zigStep: "0.5" }),
    ).toMatchObject({ amount: "210" });
  });

  it("prefers a fixed ZiG price, untouched by the rate", () => {
    expect(
      effectiveZig({ priceUsd: "8", priceZig: "200" }, pricing),
    ).toEqual({ amount: "200", source: "fixed" });
    expect(effectiveZig({ priceUsd: null, priceZig: "200" }, noRate)).toEqual({
      amount: "200",
      source: "fixed",
    });
  });

  it("has nothing to calculate from without a rate", () => {
    expect(effectiveZig({ priceUsd: "8", priceZig: null }, noRate)).toBeNull();
  });

  it("is free when the USD price is", () => {
    expect(effectiveZig({ priceUsd: "0", priceZig: null }, pricing)).toMatchObject({
      amount: "0",
    });
  });
});

describe("effectiveUsd", () => {
  it("is the USD price when there is one", () => {
    expect(effectiveUsd({ priceUsd: "8.50", priceZig: "300" }, pricing)).toBe("8.50");
  });

  it("rounds a calculated price up to the cent: ZiG 210 at 26.2 is $8.02", () => {
    // 210 / 26.2 = 8.0152...
    expect(effectiveUsd({ priceUsd: null, priceZig: "210" }, pricing)).toBe("8.02");
  });

  it("keeps an exact cent", () => {
    expect(
      effectiveUsd({ priceUsd: null, priceZig: "130" }, { ...pricing, rate: "26" }),
    ).toBe("5");
  });

  it("has nothing to calculate from without a rate", () => {
    expect(effectiveUsd({ priceUsd: null, priceZig: "210" }, noRate)).toBeNull();
  });
});

describe("formatting", () => {
  it.each([
    ["8", "$8.00"],
    ["8.5", "$8.50"],
    ["8.02", "$8.02"],
    ["0", "$0.00"],
    ["1250", "$1,250.00"],
  ])("shows USD %s as %s", (value, shown) => {
    expect(formatUsd(value)).toBe(shown);
  });

  it.each([
    ["210", "ZiG 210"],
    ["210.00", "ZiG 210"],
    ["1200", "ZiG 1,200"],
    ["0.50", "ZiG 0.5"],
  ])("shows ZiG %s as %s", (value, shown) => {
    expect(formatZig(value)).toBe(shown);
  });
});

describe("priceDisplay", () => {
  const both = { priceUsd: "8", priceZig: null };

  it("usd_only shows the dollar price alone", () => {
    expect(priceDisplay(both, "usd_only", pricing)).toEqual({ main: "$8.00" });
  });

  it("zig_only shows the ZiG price alone, calculated if need be", () => {
    expect(priceDisplay(both, "zig_only", pricing)).toEqual({ main: "ZiG 210" });
  });

  it("both puts them on one line", () => {
    expect(priceDisplay(both, "both", pricing)).toEqual({ main: "$8.00 · ZiG 210" });
  });

  it("usd_primary puts the ZiG price underneath", () => {
    expect(priceDisplay(both, "usd_primary", pricing)).toEqual({
      main: "$8.00",
      sub: "ZiG 210",
    });
  });

  it("zig_primary puts the dollar price underneath", () => {
    expect(priceDisplay(both, "zig_primary", pricing)).toEqual({
      main: "ZiG 210",
      sub: "$8.00",
    });
  });

  it("shows a ZiG-only item in dollars too, rounded up to the cent", () => {
    expect(
      priceDisplay({ priceUsd: null, priceZig: "210" }, "usd_only", pricing),
    ).toEqual({ main: "$8.02" });
  });

  it("never shows a computed ZiG price unrounded", () => {
    const { main } = priceDisplay({ priceUsd: "7.77", priceZig: null }, "zig_only", pricing);
    // 7.77 * 26.2 = 203.574 -> 210
    expect(main).toBe("ZiG 210");
  });

  it("falls back to what it has until a rate is set", () => {
    expect(priceDisplay(both, "zig_only", noRate)).toEqual({ main: "$8.00" });
    expect(priceDisplay(both, "both", noRate)).toEqual({ main: "$8.00" });
    expect(priceDisplay(both, "usd_primary", noRate)).toEqual({ main: "$8.00" });
    expect(
      priceDisplay({ priceUsd: null, priceZig: "210" }, "usd_only", noRate),
    ).toEqual({ main: "ZiG 210" });
  });
});

describe("calculatedZigNote", () => {
  it("is the editor's live hint", () => {
    expect(calculatedZigNote("8", pricing)).toBe("Calculated: ZiG 210 at rate 26.2");
  });

  it("asks for a rate when there is none", () => {
    expect(calculatedZigNote("8", noRate)).toBe(
      "Set the exchange rate to calculate the ZiG price.",
    );
  });

  it.each(["", " ", "abc", "-1", "8.555"])("says nothing for the price %j", (usd) => {
    expect(calculatedZigNote(usd, pricing)).toBeNull();
  });
});

describe("rateAge", () => {
  const now = new Date("2026-11-10T12:00:00Z");
  const ago = (days: number, extraHours = 0) =>
    new Date(now.getTime() - (days * 24 + extraHours) * 3_600_000);

  it("counts whole days", () => {
    expect(rateAge(ago(0, 5), now).days).toBe(0);
    expect(rateAge(ago(3, 23), now).days).toBe(3);
  });

  it("is stale only past seven days", () => {
    expect(rateAge(ago(7), now).stale).toBe(false);
    expect(rateAge(ago(7, 1), now).stale).toBe(true);
    expect(rateAge(ago(30), now).stale).toBe(true);
  });

  it("is not negative if the clocks disagree", () => {
    expect(rateAge(ago(-1), now)).toEqual({ days: 0, stale: false });
  });

  it.each([
    [0, "today"],
    [1, "1 day ago"],
    [5, "5 days ago"],
  ])("labels %i days as %s", (days, label) => {
    expect(rateAgeLabel(days)).toBe(label);
  });
});

describe("special prices (spec 00 precedence)", () => {
  const stew = { priceUsd: "8", priceZig: null };
  const fixedZig = { priceUsd: "8", priceZig: "250" };
  const badge = { priceUsd: null, priceZig: null };

  it("a special USD price discounts both currencies, even beside a fixed ZiG price", () => {
    const special = { priceUsd: "6", priceZig: null };
    // 6 * 26.2 = 157.2 -> 160, not the item's fixed 250.
    expect(specialZig(fixedZig, special, pricing)).toEqual({
      amount: "160",
      source: "calculated",
    });
    expect(specialUsd(fixedZig, special, pricing)).toBe("6");
  });

  it("a special ZiG price wins over a special USD price for ZiG, and sets USD from the rate", () => {
    const special = { priceUsd: "6", priceZig: "150" };
    expect(specialZig(stew, special, pricing)).toEqual({ amount: "150", source: "fixed" });
    expect(specialUsd(stew, special, pricing)).toBe("6");
  });

  it("a special ZiG price alone sets USD rounded up to the USD step", () => {
    // 150 / 26.2 = 5.7251..., up to 5.73
    expect(specialUsd(stew, { priceUsd: null, priceZig: "150" }, pricing)).toBe("5.73");
    expect(specialUsd(stew, { priceUsd: null, priceZig: "150" }, { ...pricing, usdStep: "0.5" })).toBe("6");
  });

  it("is exact where floating point is not", () => {
    // 1.1 * 10 is 11.000000000000002 in floating point, which would round up to 12.
    expect(
      specialZig(stew, { priceUsd: "1.1", priceZig: null }, { ...pricing, rate: "10", zigStep: "1" }),
    ).toMatchObject({ amount: "11" });
  });

  it("a badge-only special keeps the normal price in both currencies", () => {
    expect(specialZig(fixedZig, badge, pricing)).toEqual({ amount: "250", source: "fixed" });
    expect(specialUsd(fixedZig, badge, pricing)).toBe("8");
    expect(specialZig(stew, badge, pricing)).toEqual({ amount: "210", source: "calculated" });
  });

  it("with no rate, a currency that needs one falls back to the normal price", () => {
    expect(specialZig({ priceUsd: "8", priceZig: "250" }, { priceUsd: "6", priceZig: null }, noRate)).toEqual({
      amount: "250",
      source: "fixed",
    });
    expect(specialUsd({ priceUsd: "8", priceZig: null }, { priceUsd: null, priceZig: "150" }, noRate)).toBe("8");
    expect(specialZig(stew, { priceUsd: "6", priceZig: null }, noRate)).toBeNull();
  });

  it("works for an item that has only a ZiG price", () => {
    const zigOnly = { priceUsd: null, priceZig: "250" };
    const special = { priceUsd: "6", priceZig: null };
    expect(specialUsd(zigOnly, special, pricing)).toBe("6");
    expect(specialZig(zigOnly, special, pricing)).toMatchObject({ amount: "160" });
  });
});

describe("promotionDisplay", () => {
  const stew = { priceUsd: "8", priceZig: null };

  it("strikes the normal price next to the special one", () => {
    expect(
      promotionDisplay(stew, { priceUsd: "6", priceZig: null }, "usd_only", pricing),
    ).toEqual({ main: { was: "$8.00", now: "$6.00" } });
  });

  it("strikes each line that changed, under usd_primary", () => {
    expect(
      promotionDisplay(stew, { priceUsd: "6", priceZig: null }, "usd_primary", pricing),
    ).toEqual({
      main: { was: "$8.00", now: "$6.00" },
      sub: { was: "ZiG 210", now: "ZiG 160" },
    });
  });

  it("under both, the one line is struck whole", () => {
    expect(
      promotionDisplay(stew, { priceUsd: "6", priceZig: null }, "both", pricing),
    ).toEqual({ main: { was: "$8.00 · ZiG 210", now: "$6.00 · ZiG 160" } });
  });

  it("strikes nothing for a badge-only special", () => {
    expect(
      promotionDisplay(stew, { priceUsd: null, priceZig: null }, "usd_primary", pricing),
    ).toEqual({ main: { now: "$8.00" }, sub: { now: "ZiG 210" } });
  });

  it("a ZiG discount strikes the dollar price too: it discounts both", () => {
    // 200 / 26.2 = 7.6336, up to 7.64
    const fixed = { priceUsd: "8", priceZig: "250" };
    expect(
      promotionDisplay(fixed, { priceUsd: null, priceZig: "200" }, "usd_primary", pricing),
    ).toEqual({ main: { was: "$8.00", now: "$7.64" }, sub: { was: "ZiG 250", now: "ZiG 200" } });
  });

  it("with no rate, shows what can be worked out and strikes only that", () => {
    // A ZiG special on a USD item cannot be turned into USD without a rate.
    expect(
      promotionDisplay(stew, { priceUsd: null, priceZig: "150" }, "usd_primary", noRate),
    ).toEqual({ main: { now: "$8.00" }, sub: { now: "ZiG 150" } });
  });

  describe("with no rate, a line is struck only against its own currency", () => {
    const zigOnly = { priceUsd: null, priceZig: "250" };
    const usdSpecial = { priceUsd: "6", priceZig: null };
    const zigSpecial = { priceUsd: null, priceZig: "150" };

    it("a USD special on a ZiG-only item strikes nothing under usd_primary", () => {
      // There is no normal USD price to strike, and the ZiG price didn't change.
      expect(promotionDisplay(zigOnly, usdSpecial, "usd_primary", noRate)).toEqual({
        main: { now: "$6.00" },
        sub: { now: "ZiG 250" },
      });
    });

    it("a ZiG special on a USD-only item strikes nothing under zig_primary", () => {
      expect(promotionDisplay(stew, zigSpecial, "zig_primary", noRate)).toEqual({
        main: { now: "ZiG 150" },
        sub: { now: "$8.00" },
      });
    });

    it("strikes nothing in a single-currency mode showing a price with no normal one", () => {
      expect(promotionDisplay(zigOnly, usdSpecial, "usd_only", noRate)).toEqual({
        main: { now: "$6.00" },
      });
      expect(promotionDisplay(stew, zigSpecial, "zig_only", noRate)).toEqual({
        main: { now: "ZiG 150" },
      });
    });

    it("under both, the line isn't struck when neither currency changed", () => {
      expect(promotionDisplay(zigOnly, usdSpecial, "both", noRate)).toEqual({
        main: { now: "$6.00 · ZiG 250" },
      });
    });

    it("under both, one changed currency still strikes the line whole", () => {
      const fixed = { priceUsd: "8", priceZig: "250" };
      expect(promotionDisplay(fixed, usdSpecial, "both", noRate)).toEqual({
        main: { was: "$8.00 · ZiG 250", now: "$6.00 · ZiG 250" },
      });
    });

    it("strikes the fallback line when the special changes that currency", () => {
      expect(promotionDisplay(zigOnly, zigSpecial, "usd_only", noRate)).toEqual({
        main: { was: "ZiG 250", now: "ZiG 150" },
      });
    });

    it("strikes only the changed line when both currencies are known", () => {
      const fixed = { priceUsd: "8", priceZig: "250" };
      expect(promotionDisplay(fixed, usdSpecial, "usd_primary", noRate)).toEqual({
        main: { was: "$8.00", now: "$6.00" },
        sub: { now: "ZiG 250" },
      });
    });
  });
});

describe("a bill's amounts (#102)", () => {
  it("multiplies a unit price by a quantity and sums exactly, with no floating point", () => {
    expect(timesQuantity("8", 3)).toBe("24");
    expect(timesQuantity("0.10", 3)).toBe("0.3");
    expect(sumAmounts(["0.1", "0.2", "8"])).toBe("8.3");
    expect(sumAmounts(["210", "10.5"])).toBe("220.5");
    expect(sumAmounts([])).toBe("0");
  });

  it("shows amounts as a currency mode lays them out, falling back when one is missing", () => {
    const both = { usd: "8", zig: "210" };
    expect(amountsDisplay(both, "usd_only")).toEqual({ main: "$8.00" });
    expect(amountsDisplay(both, "zig_only")).toEqual({ main: "ZiG 210" });
    expect(amountsDisplay(both, "usd_primary")).toEqual({ main: "$8.00", sub: "ZiG 210" });
    expect(amountsDisplay(both, "zig_primary")).toEqual({ main: "ZiG 210", sub: "$8.00" });
    expect(amountsDisplay(both, "both")).toEqual({ main: "$8.00 · ZiG 210" });
    expect(amountsDisplay({ usd: null, zig: "210" }, "usd_only")).toEqual({ main: "ZiG 210" });
  });
});

describe("shownPrices: every price a guest is shown, as an order sends it back (#96)", () => {
  const both = { usd: "8", zig: "210" };

  it.each([
    ["both", "$8.00 · ZiG 210"],
    ["usd_primary", "$8.00 · ZiG 210"],
    ["zig_primary", "$8.00 · ZiG 210"],
    ["usd_only", "$8.00"],
    ["zig_only", "ZiG 210"],
  ] as const)("under %s, dollars first whatever the layout", (mode, shown) => {
    expect(shownPrices(both, mode)).toBe(shown);
  });

  it("falls back to the currency that can be worked out, as the menu does", () => {
    expect(shownPrices({ usd: "8", zig: null }, "zig_only")).toBe("$8.00");
    expect(shownPrices({ usd: null, zig: "210" }, "usd_only")).toBe("ZiG 210");
    expect(shownPrices({ usd: "8", zig: null }, "both")).toBe("$8.00");
  });
});
