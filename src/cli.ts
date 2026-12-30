// Spawns `inlinr heartbeat` with the primary beat as argv and any extras as a
// JSON array on stdin (via --extra-heartbeats). This pattern is borrowed from
// WakaTime: one process launch per flush, regardless of beat count.

import { spawn } from "node:child_process";
import type { OutputChannel } from "vscode";

export type Beat = {
  entity: string;
  /** `app` when the beat is about no file; the server reads none as `file`. */
  type?: "app";
  time: number;
  /** One of the two: the remote, or the folder's name when it has none. */
  project_git_remote?: string;
  project?: string;
  branch?: string;
  language?: string;
  category?: string;
  is_write?: boolean;
  lineno?: number;
  cursorpos?: number;
  lines?: number;
  ai_tool?: string;
  lines_added?: number;
  lines_deleted?: number;
  ai_lines_added?: number;
  ai_lines_deleted?: number;
  editor?: string;
  editor_version?: string;
  plugin?: string;
};

/**
 * The CLI ran and exited non-zero. Exit 1 is a failure the CLI reports
 * itself; exit 2 is a flag or argument it refused, which only this side can
 * report (see report.ts).
 */
export class CliExitError extends Error {
  constructor(
    readonly exitCode: number | null,
    stderr: string,
  ) {
    const first = stderr.split(/\r?\n/)[0]?.trim();
    super(`inlinr exited ${exitCode}${first ? `: ${first}` : ""}`);
    this.name = "CliExitError";
  }
}

/**
 * `repoDirs`: each remote of the batch and a folder inside its repository,
 * from which the CLI sends the dependencies of a project that is followed.
 * Beats only carry relative paths. In a variable, which an older CLI ignores
 * where it would refuse a flag. It stays between the two programs.
 */
export function spawnCli(
  cliPath: string,
  primary: Beat,
  extras: Beat[],
  out: OutputChannel,
  repoDirs: Record<string, string> = {},
): Promise<void> {
  const args = buildArgs(primary);
  if (extras.length > 0) args.push("--extra-heartbeats");

  return new Promise((resolve, reject) => {
    const child = spawn(cliPath, ["heartbeat", ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, INLINR_REPO_DIRS: JSON.stringify(repoDirs) },
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else {
        out.appendLine(`[cli] exit ${code}: ${stderr.trim()}`);
        reject(new CliExitError(code, stderr));
      }
    });
    // A CLI that exits before reading the batch (paused, signed out) closes
    // the pipe: unheard, that EPIPE would be thrown in the extension host.
    // The exit code alone says what became of the batch.
    child.stdin.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code !== "EPIPE") out.appendLine(`[cli] stdin: ${err.message}`);
    });
    if (extras.length > 0) {
      child.stdin.write(JSON.stringify(extras));
    }
    child.stdin.end();
  });
}

function buildArgs(b: Beat): string[] {
  const a: string[] = ["--entity", b.entity, "--time", String(b.time)];
  if (b.type) a.push("--type", b.type);
  if (b.project_git_remote)
    a.push("--project-git-remote", b.project_git_remote);
  else if (b.project) a.push("--project", b.project);
  if (b.branch) a.push("--branch", b.branch);
  if (b.language) a.push("--language", b.language);
  if (b.category) a.push("--category", b.category);
  if (b.is_write) a.push("--write");
  if (b.lineno != null) a.push("--lineno", String(b.lineno));
  if (b.cursorpos != null) a.push("--cursorpos", String(b.cursorpos));
  if (b.lines != null) a.push("--lines-in-file", String(b.lines));
  if (b.ai_tool) a.push("--ai-tool", b.ai_tool);
  // Sent even when zero: "0 lines changed in this window" is a real
  // measurement, and omitting it would be indistinguishable from "the plugin
  // doesn't know how to count".
  if (b.lines_added != null) a.push("--lines-added", String(b.lines_added));
  if (b.lines_deleted != null)
    a.push("--lines-deleted", String(b.lines_deleted));
  if (b.ai_lines_added != null) {
    a.push("--ai-lines-added", String(b.ai_lines_added));
  }
  if (b.ai_lines_deleted != null) {
    a.push("--ai-lines-deleted", String(b.ai_lines_deleted));
  }
  if (b.editor) a.push("--editor", b.editor);
  if (b.editor_version) a.push("--editor-version", b.editor_version);
  if (b.plugin) a.push("--plugin", b.plugin);
  return a;
}
