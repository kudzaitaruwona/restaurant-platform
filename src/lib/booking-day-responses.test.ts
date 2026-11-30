import { describe, expect, it } from "vitest";
import { bookingActionResponse } from "./booking-day-responses";

const answer = async (response: Response) => ({ status: response.status, ...(await response.json()) });

describe("Seat or No-show before its window opens (#106)", () => {
  it.each([
    ["Seat", "seated", "18:00", "Seat isn't possible yet: this booking can be seated from 18:00."],
    [
      "No-show",
      "no_show",
      "19:00 on Mon 21 Dec",
      "No-show isn't possible yet: this booking can be marked as a no-show from 19:00 on Mon 21 Dec.",
    ],
  ] as const)("%s is a 409 saying when it opens", async (action, to, from, error) => {
    const response = bookingActionResponse(
      { outcome: "too_early", to, from },
      new Request("http://localhost/"),
      action,
    );

    expect(await answer(response)).toEqual({ status: 409, error });
  });
});
