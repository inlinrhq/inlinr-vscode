import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Uri = { scheme: string; fsPath: string };
type Listener = (e: unknown) => void;

const h = vi.hoisted(() => {
  const listeners = new Map<string, (e: unknown) => void>();
  const on = (name: string) => (fn: (e: unknown) => void) => {
    listeners.set(name, fn);
    return { dispose() {} };
  };
  const events = (...names: string[]) =>
    Object.fromEntries(names.map((n) => [n, on(n)]));
  const file = (fsPath: string) => ({ scheme: "file", fsPath });
  const root = "/work/app";
  const folder = { uri: file(root) };
  return {
    listeners,
    sent: [] as Record<string, unknown>[],
    vscode: {
      Uri: {
        file,
        joinPath: (u: { fsPath: string }, name: string) =>
          file(`${u.fsPath}/${name}`),
      },
      StatusBarAlignment: { Left: 1 },
      TextDocumentChangeReason: { Undo: 1, Redo: 2 },
      MarkdownString: class {},
      env: { clipboard: { readText: async () => "" } },
      extensions: { getExtension: () => undefined },
      debug: events("onDidStartDebugSession", "onDidTerminateDebugSession"),
      tasks: events("onDidStartTask", "onDidEndTask"),
      window: {
        ...events(
          "onDidChangeTextEditorSelection",
          "onDidChangeTextEditorVisibleRanges",
          "onDidChangeActiveTextEditor",
          "onDidChangeWindowState",
          "onDidOpenTerminal",
          "onDidChangeActiveTerminal",
        ),
        tabGroups: events("onDidChangeTabs"),
        createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
        activeTextEditor: undefined as unknown,
        activeNotebookEditor: undefined as unknown,
      },
      workspace: {
        ...events(
          "onDidChangeTextDocument",
          "onDidSaveTextDocument",
          "onDidChangeNotebookDocument",
          "onDidSaveNotebookDocument",
          "onDidChangeWorkspaceFolders",
        ),
        workspaceFolders: [folder],
        // As VS Code does: a cell's own address belongs to no folder.
        getWorkspaceFolder: (u: { scheme: string; fsPath: string }) =>
          u.scheme === "file" && u.fsPath.startsWith(`${root}/`)
            ? folder
            : undefined,
        getConfiguration: () => ({ get: (_: string, d: unknown) => d }),
      },
    },
  };
});

vi.mock("vscode", () => h.vscode);
vi.mock("./editor", () => ({
  editorId: () => "vscode",
  editorVersion: () => "1.85.0",
}));
vi.mock("./git", () => ({
  resolveGitContext: async () => ({ remote: "git@x:a/b.git", branch: "main" }),
  watchWorkspaceChanges: () => {},
}));
vi.mock("./pause", () => ({ readPausedUntil: async () => null }));
vi.mock("./today", () => ({ fetchToday: async () => null }));
vi.mock("./cli", () => ({
  CliExitError: class extends Error {},
  spawnCli: async (_: string, first: never, rest: never[]) => {
    h.sent.push(first, ...rest);
  },
}));

const { Tracker } = await import("./tracker");

const fire = (name: string, e: unknown = {}) =>
  (h.listeners.get(name) as Listener)(e);
const doc = (uri: Uri, languageId = "typescript") => ({
  uri,
  languageId,
  lineCount: 10,
  fileName: uri.fsPath,
});
const file = (name: string) =>
  doc({ scheme: "file", fsPath: path.posix.join("/work/app", name) });
const open = (document: unknown) => {
  h.vscode.window.activeTextEditor = document
    ? { document, selection: { active: { line: 4, character: 2 } } }
    : undefined;
};
const task = (over: Record<string, unknown> = {}) => ({
  execution: { task: { group: { id: "build" }, isBackground: false, ...over } },
});

let tracker: InstanceType<typeof Tracker>;
beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  h.sent.length = 0;
  h.vscode.window.activeNotebookEditor = undefined;
  open(null);
  tracker = new Tracker("inlinr", { appendLine() {} } as never, () => {});
});
afterEach(() => {
  tracker.dispose();
  vi.useRealTimers();
});

const beats = async () => {
  await tracker.flushNow();
  return h.sent.map((b) => [b.entity, b.category]);
};

describe("what counts as debugging and building", () => {
  it("sends a debug session started right after an edit", async () => {
    open(file("src/a.ts"));
    fire("onDidSaveTextDocument", file("src/a.ts"));
    vi.advanceTimersByTime(10_000);
    fire("onDidStartDebugSession", { id: "1" });
    expect(await beats()).toEqual([
      ["src/a.ts", "coding"],
      ["src/a.ts", "debugging"],
    ]);
  });

  it("stays debugging until the last session ends", async () => {
    open(file("src/a.ts"));
    fire("onDidStartDebugSession", { id: "1" });
    fire("onDidStartDebugSession", { id: "2" });
    fire("onDidTerminateDebugSession", { id: "1" });
    vi.advanceTimersByTime(130_000);
    fire("onDidChangeTextEditorSelection", {
      textEditor: { document: file("src/a.ts") },
    });
    fire("onDidTerminateDebugSession", { id: "2" });
    expect(await beats()).toEqual([
      ["src/a.ts", "debugging"],
      ["src/a.ts", "debugging"],
      ["src/a.ts", "coding"],
    ]);
  });

  it("is building while a build runs, not after", async () => {
    open(file("src/a.ts"));
    const build = task();
    fire("onDidStartTask", build);
    vi.advanceTimersByTime(130_000);
    fire("onDidSaveTextDocument", file("src/a.ts"));
    fire("onDidEndTask", build);
    expect(await beats()).toEqual([
      ["src/a.ts", "building"],
      ["src/a.ts", "building"],
      ["src/a.ts", "coding"],
    ]);
  });

  it("does not call a day of coding building for a watcher left on", async () => {
    open(file("src/a.ts"));
    fire("onDidStartTask", task({ isBackground: true }));
    fire("onDidStartTask", task({ group: undefined }));
    fire("onDidSaveTextDocument", file("src/a.ts"));
    expect(await beats()).toEqual([
      ["src/a.ts", "building"],
      ["src/a.ts", "coding"],
    ]);
  });
});

describe("notebooks", () => {
  const uri = { scheme: "file", fsPath: "/work/app/nb/a.ipynb" };
  const cell = doc(
    { scheme: "vscode-notebook-cell", fsPath: uri.fsPath },
    "python",
  );

  it("counts typing in a cell as the notebook's, with its lines", async () => {
    open(cell);
    fire("onDidChangeTextDocument", {
      document: cell,
      contentChanges: [
        {
          text: "a\n",
          rangeLength: 0,
          range: { start: { line: 0 }, end: { line: 0 } },
        },
      ],
    });
    await beats();
    expect(h.sent).toMatchObject([
      { entity: "nb/a.ipynb", language: "python", lines_added: 1 },
    ]);
    // The cell's cursor and length say nothing of the file.
    expect(h.sent[0]?.lines).toBeUndefined();
    expect(h.sent[0]?.lineno).toBeUndefined();
  });

  it("counts a save and a run, never output arriving by itself", async () => {
    const notebook = { uri };
    fire("onDidChangeNotebookDocument", {
      notebook,
      contentChanges: [],
      cellChanges: [{ outputs: [{}] }],
    });
    expect(await beats()).toEqual([]);
    fire("onDidChangeNotebookDocument", {
      notebook,
      contentChanges: [],
      cellChanges: [{ executionSummary: {} }],
    });
    fire("onDidSaveNotebookDocument", notebook);
    expect(await beats()).toEqual([
      ["nb/a.ipynb", "coding"],
      ["nb/a.ipynb", "coding"],
    ]);
  });
});

describe("with no file open", () => {
  it("gives the terminal and a debug session to the folder", async () => {
    fire("onDidOpenTerminal");
    fire("onDidStartDebugSession", { id: "1" });
    expect(await beats()).toEqual([
      ["vscode", "coding"],
      ["vscode", "debugging"],
    ]);
    expect(h.sent[0]).toMatchObject({
      type: "app",
      project_git_remote: "git@x:a/b.git",
    });
  });

  it("still ignores a file outside the workspace", async () => {
    fire(
      "onDidSaveTextDocument",
      doc({ scheme: "file", fsPath: "/etc/hosts" }),
    );
    expect(await beats()).toEqual([]);
  });
});
