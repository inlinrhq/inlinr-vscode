// Event pump → CLI subprocess. No network logic here — the `inlinr` binary
// owns auth, queue, and HTTP.

import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { detectAITool } from "./ai-detect";
import { CliExitError, spawnCli } from "./cli";
import { EditAccumulator } from "./edit-attribution";
import { editorId, editorVersion } from "./editor";
import { folderProjectName } from "./folder-project";
import {
  type GitContext,
  resolveGitContext,
  watchWorkspaceChanges,
} from "./git";
import { readPausedUntil } from "./pause";
import type { Reporter } from "./report";
import {
  categoryLabel,
  fetchToday,
  formatSeconds,
  updateFrom,
  updateLine,
} from "./today";

// Same file → at most 1 beat / 2 min, unless the kind of work changed: the
// time after a beat is of its kind, so a build of 3 s would else be stored as
// two minutes of building. The CLI's own limit works the same way.
const HEARTBEAT_THROTTLE_MS = 120_000;
// A task still running after this is a watcher or a server its author did not
// mark as one: VS Code puts any npm script named "watch" in the Build group.
const MAX_BUILD_MS = 10 * 60_000;
const SEND_BUFFER_MS = 30_000; // flush buffered beats to CLI every 30s
const STATUS_REFRESH_MS = 60_000; // pull today's total every 60s

type Category = "coding" | "debugging" | "building";
type ActivityOpts = { isWrite?: boolean; category?: Category };

/** What a beat is about: a document, a notebook, or only a folder. */
type Target = {
  uri: vscode.Uri;
  /** Beat without a file: the editor stands in for it. */
  noFile?: boolean;
  languageId?: string;
  lineCount?: number;
};

const NO_EDITS = {
  linesAdded: 0,
  linesDeleted: 0,
  aiLinesAdded: 0,
  aiLinesDeleted: 0,
};

const NOTEBOOK_CELL = "vscode-notebook-cell";

type BufferedBeat = {
  entity: string;
  type?: "app";
  time: number;
  docUri: vscode.Uri; // resolved to (project_git_remote, branch) at flush time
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

// The clipboard read is async and we need the answer synchronously inside the
// change handler, so we keep a short-lived copy. A stale clipboard only costs
// us one misclassified paste, which is the cheap direction to be wrong in.
const CLIPBOARD_REFRESH_MS = 2_000;

// Beats kept for a CLI that keeps failing (a missing binary, an antivirus
// lock): about a day of steady work. Past that the oldest go first.
const MAX_BUFFERED = 2_000;

// Repositories named to the CLI in one flush: they go in an environment
// variable, whose size Windows limits.
const MAX_REPO_DIRS = 20;

export class Tracker implements vscode.Disposable {
  private lastBeatAt = new Map<string, number>(); // file → ms
  private lastCategory: Category = "coding"; // of the last beat, any file
  private debugging = new Set<string>(); // ids of the sessions running
  private building = new Map<vscode.TaskExecution, number>(); // → start, ms
  private touchedNotebooks = new Set<string>(); // edited since their last save
  private buffer: BufferedBeat[] = [];
  private lastFlushAt = 0;
  private flushing: Promise<void> | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  private statusBar: vscode.StatusBarItem;
  private subs: vscode.Disposable[] = [];
  private edits = new EditAccumulator();
  private clipboard: string | null = null;
  private clipboardReadAt = 0;

  constructor(
    private cli: string,
    private out: vscode.OutputChannel,
    private report: Reporter,
  ) {
    this.statusBar = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Left,
      100,
    );
    this.statusBar.text = "$(clock) inlinr";
    this.statusBar.tooltip = "Today's coding time — click to open dashboard";
    this.statusBar.command = "inlinr.dashboard";
    this.refreshStatusBarVisibility();

    this.subs.push(
      // Document-level edits. Attribution happens here, on the raw change
      // event — by flush time the shape of the edit is long gone.
      vscode.workspace.onDidChangeTextDocument((e) => {
        this.onDocumentChange(e);
        this.onActivity(e.document);
      }),
      vscode.workspace.onDidSaveTextDocument((d) =>
        this.onActivity(d, { isWrite: true }),
      ),

      // Cursor / scroll / tab activity — signals presence without typing
      vscode.window.onDidChangeTextEditorSelection((e) =>
        this.onActivity(e.textEditor.document),
      ),
      vscode.window.onDidChangeTextEditorVisibleRanges((e) =>
        this.onActivity(e.textEditor.document),
      ),
      vscode.window.onDidChangeActiveTextEditor(
        (e) => e && this.onActivity(e.document),
      ),
      // A tab that only changed (its title, its unsaved dot) is nobody's move.
      vscode.window.tabGroups.onDidChangeTabs((e) => {
        if (e.opened.length > 0 || e.closed.length > 0)
          this.onActivityOnActive();
      }),

      // Window focus — user alt-tabs back into VS Code
      vscode.window.onDidChangeWindowState(
        (s) => s.focused && this.onActivityOnActive(),
      ),

      // Terminal activity — using the terminal inside VS Code still counts
      vscode.window.onDidOpenTerminal(() => this.onActivityOnActive()),
      vscode.window.onDidChangeActiveTerminal(() => this.onActivityOnActive()),

      // A debug session: "debugging" from its start to its end. An end sends
      // nothing, here and for tasks: it comes by itself, with nobody there.
      vscode.debug.onDidStartDebugSession((session) => {
        this.debugging.add(session.id);
        this.onActivityOnActive();
      }),
      vscode.debug.onDidTerminateDebugSession((session) => {
        this.debugging.delete(session.id);
      }),

      // A build or test task: "building" while it runs (MAX_BUILD_MS at
      // most). Any other only says it started.
      vscode.tasks.onDidStartTask(({ execution }) => {
        const { group, isBackground } = execution.task;
        const builds =
          group?.id === vscode.TaskGroup.Build.id ||
          group?.id === vscode.TaskGroup.Test.id;
        if (builds && !isBackground) this.building.set(execution, Date.now());
        this.onActivityOnActive({ category: "building" });
      }),
      vscode.tasks.onDidEndTask(({ execution }) => {
        this.building.delete(execution);
      }),

      // Notebooks (Jupyter): moving between cells, adding or removing one.
      // Typing comes through the text events above, as the cell's own
      // document. A cell that finishes or prints is the machine's work: a
      // "Run All" left overnight is no activity, nor are its auto-saves.
      vscode.window.onDidChangeNotebookEditorSelection((e) =>
        this.onNotebook(e.notebookEditor.notebook),
      ),
      vscode.workspace.onDidChangeNotebookDocument((e) => {
        if (e.contentChanges.length > 0) this.onNotebook(e.notebook);
      }),
      vscode.workspace.onDidSaveNotebookDocument((notebook) => {
        if (this.touchedNotebooks.delete(notebook.uri.fsPath))
          this.onActivity({ uri: notebook.uri }, { isWrite: true });
      }),
    );
    watchWorkspaceChanges(this.subs);

    this.timers.push(
      setInterval(
        () => void this.flushIfDue().catch((err) => this.flushFailed(err)),
        5_000,
      ),
    );

    // Kick off status bar refresh loop — first call immediate, then every 60s.
    void this.refreshStatusBarTotal();
    this.timers.push(
      setInterval(() => void this.refreshStatusBarTotal(), STATUS_REFRESH_MS),
    );
  }

  dispose() {
    for (const t of this.timers) clearInterval(t);
    for (const s of this.subs) s.dispose();
    this.statusBar.dispose();
  }

  toggleStatusBar() {
    const cfg = vscode.workspace.getConfiguration("inlinr");
    const next = !cfg.get<boolean>("statusBarEnabled", true);
    void cfg.update(
      "statusBarEnabled",
      next,
      vscode.ConfigurationTarget.Global,
    );
    this.refreshStatusBarVisibility();
  }

  private refreshStatusBarVisibility() {
    const enabled = vscode.workspace
      .getConfiguration("inlinr")
      .get<boolean>("statusBarEnabled", true);
    if (enabled) this.statusBar.show();
    else this.statusBar.hide();
  }

  async refreshStatusBarTotal() {
    // Paused on this machine: said first, and a click resumes.
    const until = await readPausedUntil();
    if (until) {
      this.statusBar.text = "$(debug-pause) inlinr paused";
      this.statusBar.tooltip = `Tracking paused on this machine${
        Number.isFinite(until)
          ? ` until ${new Date(until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
          : ""
      }: nothing is sent, from this editor or the Claude Code plugin. Click to resume.`;
      this.statusBar.command = "inlinr.resume";
      return;
    }
    const version = getPackageVersion();
    const res = await fetchToday(
      "https://inlinr.com",
      this.out,
      `vscode-inlinr/${version}`,
    );
    if (!res) {
      this.statusBar.text = "$(clock) inlinr - sign in";
      this.statusBar.tooltip = "Click to connect this device";
      this.statusBar.command = "inlinr.signIn";
      return;
    }
    const update = updateFrom(version, res.latest);
    // A missed fix loses time or sends too much: the clock gives way to a
    // warning and a click opens the extension's page, where Update is. A
    // plain new version only adds a line to the tooltip.
    const urgent = update !== null && update.fixes.length > 0;
    this.statusBar.command = urgent
      ? {
          title: "Update inlinr",
          command: "extension.open",
          arguments: ["inlinr.inlinr-vscode"],
        }
      : "inlinr.dashboard";
    this.statusBar.text = `$(${urgent ? "warning" : "clock"}) ${formatSeconds(res.seconds)}`;
    const top = res.top_projects
      .slice(0, 3)
      .map((p) => `- ${p.name} — ${formatSeconds(p.seconds)}`)
      .join("\n");
    const cats = res.by_category
      .slice(0, 5)
      .map((c) => `- ${categoryLabel(c.name)} — ${formatSeconds(c.seconds)}`)
      .join("\n");
    const parts = [
      `**Today on inlinr**`,
      `${formatSeconds(res.seconds)} coded · ${res.beats} beats`,
    ];
    if (top) parts.push(`**Top projects**`, top);
    if (cats) parts.push(`**Activity**`, cats);
    if (update) parts.push(`**${updateLine(update)}**`);
    parts.push(
      urgent ? "_Click to open the extension_" : "_Click to open dashboard_",
    );
    this.statusBar.tooltip = new vscode.MarkdownString(parts.join("\n\n"));
  }

  /**
   * Classify every document change as human- or AI-authored and bank the line
   * counts against the file, to be drained onto the next heartbeat.
   */
  private onDocumentChange(e: vscode.TextDocumentChangeEvent) {
    if (!fileOf(e.document.uri)) return;
    if (e.contentChanges.length === 0) return;
    void this.refreshClipboard();
    if (e.document.uri.scheme === NOTEBOOK_CELL)
      this.touchedNotebooks.add(e.document.uri.fsPath);

    this.edits.record(e.document.uri.fsPath, {
      changes: e.contentChanges.map((c) => ({
        insertedText: c.text,
        removedLineCount: c.range.end.line - c.range.start.line,
        removedCharCount: c.rangeLength,
      })),
      isUndoRedo:
        e.reason === vscode.TextDocumentChangeReason.Undo ||
        e.reason === vscode.TextDocumentChangeReason.Redo,
      clipboard: this.clipboard,
    });
  }

  /**
   * A failure before the CLI ran (finding a beat's project, building the
   * batch): the extension's own code, which only the output channel used
   * to see. The CLI's failures are handled inside the flush.
   */
  private flushFailed(err: unknown) {
    this.out.appendLine(`[tracker] ${err}`);
    this.report("flush", err);
  }

  /** Throttled clipboard snapshot — see CLIPBOARD_REFRESH_MS. */
  private async refreshClipboard() {
    const now = Date.now();
    if (now - this.clipboardReadAt < CLIPBOARD_REFRESH_MS) return;
    this.clipboardReadAt = now;
    try {
      this.clipboard = await vscode.env.clipboard.readText();
    } catch {
      this.clipboard = null;
    }
  }

  private onNotebook(notebook: vscode.NotebookDocument) {
    this.touchedNotebooks.add(notebook.uri.fsPath);
    this.onActivity({ uri: notebook.uri });
  }

  /**
   * Shortcut for events that don't carry a document (terminal, debug, tasks,
   * window focus): the open document, else the open notebook, else the
   * workspace folder. Working in the terminal with every file closed counts.
   */
  private onActivityOnActive(opts: ActivityOpts = {}) {
    const doc = vscode.window.activeTextEditor?.document;
    const notebook = vscode.window.activeNotebookEditor?.notebook;
    // A cell's address does not say that its notebook was never saved.
    const unsaved =
      doc?.uri.scheme === NOTEBOOK_CELL && notebook && !fileOf(notebook.uri);
    if (doc && fileOf(doc.uri) && !unsaved) return this.onActivity(doc, opts);
    if (notebook && fileOf(notebook.uri))
      return this.onActivity({ uri: notebook.uri }, opts);
    // The old side of a diff is no file, but says which folder is worked on.
    const folder =
      (doc &&
        vscode.workspace.getWorkspaceFolder(vscode.Uri.file(doc.uri.fsPath))) ??
      vscode.workspace.workspaceFolders?.[0];
    if (!folder) return;
    // A name inside the folder, since a project is looked up from the folder
    // a file is in. It is never sent.
    this.onActivity(
      { uri: vscode.Uri.joinPath(folder.uri, "workspace"), noFile: true },
      opts,
    );
  }

  private isBuilding(now: number): boolean {
    for (const startedAt of this.building.values())
      if (now - startedAt < MAX_BUILD_MS) return true;
    return false;
  }

  private onActivity(target: Target, opts: ActivityOpts = {}) {
    const uri = fileOf(target.uri);
    if (!uri) return;
    // Off for this editor only: signing out would stop every inlinr plugin
    // on the machine, since they share one connection.
    if (!vscode.workspace.getConfiguration("inlinr").get("enabled", true))
      return;

    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) return;

    const isWrite = opts.isWrite ?? false;
    const now = Date.now();
    const category: Category =
      this.debugging.size > 0
        ? "debugging"
        : this.isBuilding(now)
          ? "building"
          : (opts.category ?? "coding");
    const entity = uri.fsPath;
    const last = this.lastBeatAt.get(entity) ?? 0;
    const early = !isWrite && now - last < HEARTBEAT_THROTTLE_MS;
    if (early && this.lastCategory === category) return;
    this.lastBeatAt.set(entity, now);
    this.lastCategory = category;

    // Drain the edits banked since this file's last beat, so each beat
    // carries the work done in its own window rather than a running total. An
    // early beat leaves them to the next one: a CLI older than 0.8.2 drops it.
    const banked = this.edits.peek(entity);
    const edits = early ? NO_EDITS : this.edits.drain(entity);
    // Its cursor and length are a cell's, not the file's.
    const cell = target.uri.scheme === NOTEBOOK_CELL;
    const cursor =
      target.languageId && !cell
        ? vscode.window.activeTextEditor?.selection.active
        : undefined;

    const beat: BufferedBeat = {
      // From the folder, with "/" between folders on every system: the
      // same file then reads the same from Windows, macOS and the Claude
      // Code plugin.
      entity: target.noFile
        ? editorId()
        : (path.relative(folder.uri.fsPath, entity) || path.basename(entity))
            .split(path.sep)
            .join("/"),
      type: target.noFile ? "app" : undefined,
      time: now / 1000,
      docUri: uri,
      language: target.languageId || undefined,
      category,
      is_write: isWrite,
      lineno: cursor && cursor.line + 1,
      cursorpos: cursor?.character,
      lines: cell ? undefined : target.lineCount,
      ai_tool: detectAITool(banked) ?? undefined,
      lines_added: edits.linesAdded,
      lines_deleted: edits.linesDeleted,
      ai_lines_added: edits.aiLinesAdded,
      ai_lines_deleted: edits.aiLinesDeleted,
      editor: editorId(),
      editor_version: editorVersion(),
      plugin: `vscode-inlinr/${getPackageVersion()}`,
    };

    this.buffer.push(beat);
    if (isWrite)
      void this.flushIfDue(true).catch((err) => this.flushFailed(err));
  }

  /**
   * Send whatever is buffered now: VS Code is closing, and beats left in
   * memory would be gone with it.
   */
  async flushNow(): Promise<void> {
    await this.flushing;
    await this.flushIfDue(true);
  }

  private async flushIfDue(force = false) {
    // One CLI at a time: a second flush would send beats the first may yet
    // put back.
    if (this.flushing) return;
    const now = Date.now();
    if (!force && now - this.lastFlushAt < SEND_BUFFER_MS) return;
    if (this.buffer.length === 0) return;
    this.lastFlushAt = now;
    this.flushing = this.flush().finally(() => {
      this.flushing = null;
    });
    await this.flushing;
  }

  private async flush() {
    const pending = this.buffer;
    this.buffer = [];

    // Resolve git context per document (cached per folder inside
    // resolveGitContext). A folder with no git remote is sent by its name
    // (folder-project.ts), unless the setting says not to.
    const byName = vscode.workspace
      .getConfiguration("inlinr")
      .get<boolean>("trackFoldersWithoutGit", true);
    // Once per folder and flush: it lists the folder's children.
    const names = new Map<string, string | null>();
    const folderName = (fsPath: string) => {
      if (!names.has(fsPath)) {
        names.set(fsPath, folderProjectName(fsPath, os.homedir()));
      }
      return names.get(fsPath) ?? null;
    };
    const resolved = await Promise.all(
      pending.map(async (b) => {
        let ctx: GitContext;
        let project: string | null;
        try {
          ctx = await resolveGitContext(b.docUri);
          const folder = vscode.workspace.getWorkspaceFolder(b.docUri);
          project =
            !ctx.remote && byName && folder
              ? folderName(folder.uri.fsPath)
              : null;
        } catch (err) {
          // This beat alone is lost, not the batch. Not kept for later: a
          // pause is the CLI's to apply, and a beat that waits here could
          // be sent once the pause ends.
          this.flushFailed(err);
          return null;
        }
        if (!ctx.remote && !project) return null;
        return {
          entity: b.entity,
          type: b.type,
          time: b.time,
          project_git_remote: ctx.remote ?? undefined,
          project: project ?? undefined,
          branch: ctx.branch ?? undefined,
          language: b.language,
          category: b.category,
          is_write: b.is_write,
          lineno: b.lineno,
          cursorpos: b.cursorpos,
          lines: b.lines,
          ai_tool: b.ai_tool,
          lines_added: b.lines_added,
          lines_deleted: b.lines_deleted,
          ai_lines_added: b.ai_lines_added,
          ai_lines_deleted: b.ai_lines_deleted,
          editor: b.editor,
          editor_version: b.editor_version,
          plugin: b.plugin,
        };
      }),
    );

    // Where each repository is, by its latest beat.
    const dirs = new Map<string, string>();
    pending.forEach((b, i) => {
      const remote = resolved[i]?.project_git_remote;
      if (remote) dirs.set(remote, path.dirname(b.docUri.fsPath));
    });
    const repoDirs = Object.fromEntries([...dirs].slice(0, MAX_REPO_DIRS));

    const sendable = resolved.filter(
      (b): b is NonNullable<typeof b> => b !== null,
    );
    if (sendable.length === 0) {
      this.out.appendLine("[tracker] skip: no project on any buffered beat");
      return;
    }

    // A beat with a remote goes first when there is one: a CLI older than
    // `--project` refuses a primary beat without a remote, and would take the
    // whole flush down with it until it upgrades.
    sendable.sort(
      (a, b) => Number(!a.project_git_remote) - Number(!b.project_git_remote),
    );
    const [primary, ...rest] = sendable;
    if (!primary) return;

    try {
      await spawnCli(this.cli, primary, rest, this.out, repoDirs);
    } catch (err) {
      // Back in the buffer for the next flush: the server stores a beat
      // sent twice only once, so a CLI that had queued them before failing
      // costs nothing.
      const kept = pending.filter((_, i) => resolved[i] !== null);
      this.buffer = [...kept, ...this.buffer].slice(-MAX_BUFFERED);
      this.out.appendLine(
        `[tracker] cli failed, ${kept.length} beats kept for the next try: ${err}`,
      );
      // Exit 1 is the CLI's own failure, which it reports itself.
      if (!(err instanceof CliExitError && err.exitCode === 1)) {
        this.report("heartbeat", err);
      }
    }
  }
}

/** The file on disk behind a document, a notebook or one of its cells. */
function fileOf(uri: vscode.Uri): vscode.Uri | null {
  if (uri.scheme === "file") return uri;
  return uri.scheme === NOTEBOOK_CELL ? vscode.Uri.file(uri.fsPath) : null;
}

function getPackageVersion(): string {
  try {
    const ext = vscode.extensions.getExtension("inlinr.inlinr-vscode");
    return ext?.packageJSON?.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}
