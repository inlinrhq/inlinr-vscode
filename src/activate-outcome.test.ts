import { describe, expect, it } from "vitest";
import { activateOutcome } from "./activate-outcome";

describe("activateOutcome", () => {
  it("connected on exit 0, nothing to report", () => {
    expect(activateOutcome(0)).toEqual({ outcome: "connected", report: false });
  });

  it("leaves exit 1 to the CLI, which reports it itself", () => {
    expect(activateOutcome(1)).toEqual({ outcome: "failed", report: false });
  });

  it("reports exit 2: a flag an older CLI refused", () => {
    expect(activateOutcome(2)).toEqual({ outcome: "failed", report: true });
  });

  it("reports any other exit, a crash the CLI could not report", () => {
    expect(activateOutcome(3)).toEqual({ outcome: "failed", report: true });
  });

  it("says nothing when a signal stopped it (the window closed)", () => {
    expect(activateOutcome(null)).toEqual({
      outcome: "stopped",
      report: false,
    });
  });
});
