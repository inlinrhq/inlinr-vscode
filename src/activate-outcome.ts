// What a finished `inlinr activate` means for the person and for
// Admin → Errors. No `vscode` import, so the tests can call it.
//
// - 0: connected.
// - 1: the CLI failed and reports that itself (`activate` is among the
//   commands that report, inlinr-cli `internal/report/`). Reporting it here
//   too would count one failure twice.
// - null: stopped by a signal (the window closed while the browser approval
//   was waiting). Nothing failed.
// - 2 with stderr opening on "panic: ": the CLI reported the panic with its
//   stack before crashing (Go exits 2 on a panic). Same reason as exit 1.
// - anything else: something the CLI could not report. A Go runtime
//   "fatal error:" cannot be recovered, and an exit 2 without a panic is a
//   flag an older CLI refused.

export type ActivateOutcome = "connected" | "failed" | "stopped";

export function activateOutcome(
  code: number | null,
  stderr = "",
): {
  outcome: ActivateOutcome;
  report: boolean;
} {
  if (code === 0) return { outcome: "connected", report: false };
  if (code === null) return { outcome: "stopped", report: false };
  const reportedByCli =
    code === 1 || (code === 2 && stderr.trimStart().startsWith("panic: "));
  return { outcome: "failed", report: !reportedByCli };
}
