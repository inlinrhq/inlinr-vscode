// What a finished `inlinr activate` means for the person and for
// Admin → Errors. No `vscode` import, so the tests can call it.
//
// - 0: connected.
// - 1: the CLI failed and reports that itself (`activate` is among the
//   commands that report, inlinr-cli `internal/report/`). Reporting it here
//   too would count one failure twice.
// - 2: a flag the CLI refused: an old CLI meeting a newer extension, which
//   only this side can see.
// - null: stopped by a signal (the window closed while the browser approval
//   was waiting). Nothing failed.
// - anything else: a crash the CLI could not report.

export type ActivateOutcome = "connected" | "failed" | "stopped";

export function activateOutcome(code: number | null): {
  outcome: ActivateOutcome;
  report: boolean;
} {
  if (code === 0) return { outcome: "connected", report: false };
  if (code === null) return { outcome: "stopped", report: false };
  return { outcome: "failed", report: code !== 1 };
}
