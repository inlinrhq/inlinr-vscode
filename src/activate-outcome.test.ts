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
    expect(
      activateOutcome(2, "flag provided but not defined: -no-open\n"),
    ).toEqual({ outcome: "failed", report: true });
  });

  it("leaves a panic to the CLI, which reported it with its stack", () => {
    expect(activateOutcome(2, "panic: boom\n\ngoroutine 1")).toEqual({
      outcome: "failed",
      report: false,
    });
  });

  it("reports a Go fatal error, which the CLI cannot recover", () => {
    expect(activateOutcome(2, "fatal error: out of memory")).toEqual({
      outcome: "failed",
      report: true,
    });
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
