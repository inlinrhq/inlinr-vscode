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
    repoDirs: {} as Record<string, string>,
    resolve: undefined as unknown as (uri: { fsPath: string }) => unknown,
    reported: [] as string[],
    vscode: {
      Uri: {
        file,
        joinPath: (u: { fsPath: string }, name: string) =>
          file(`${u.fsPath}/${name}`),
      },
      TaskGroup: { Build: { id: "build" }, Test: { id: "test" } },
      StatusBarAlignment: { Left: 1 },
      TextDocumentChangeReason: { Undo: 1, Redo: 2 },
      MarkdownString: class {},
      env: { clipboard: { readText: async () => "" } },
      extensions: { getExtension: (): unknown => undefined },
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
          "onDidChangeNotebookEditorSelection",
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
  resolveGitContext: async (uri: Uri) => h.resolve(uri),
  watchWorkspaceChanges: () => {},
}));
vi.mock("./pause", () => ({ readPausedUntil: async () => null }));
vi.mock("./today", () => ({ fetchToday: async () => null }));
vi.mock("./cli", () => ({
  CliExitError: class extends Error {},
  spawnCli: async (
    _: string,
    first: never,
    rest: never[],
    _out: unknown,
    repoDirs: Record<string, string>,
  ) => {
    h.sent.push(first, ...rest);
    h.repoDirs = repoDirs;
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
  h.reported.length = 0;
  h.resolve = () => ({ remote: "git@x:a/b.git", branch: "main" });
  h.vscode.window.activeNotebookEditor = undefined;
  open(null);
  tracker = new Tracker("inlinr", { appendLine() {} } as never, (context) =>
    h.reported.push(context),
  );
});
afterEach(() => {
  tracker.dispose();
  vi.useRealTimers();
});

const move = (name: string) =>
  fire("onDidChangeTextEditorSelection", {
    textEditor: { document: file(name) },
  });
const type = (document: ReturnType<typeof doc>) =>
  fire("onDidChangeTextDocument", {
    document,
    contentChanges: [
      {
        text: "a\n",
        rangeLength: 0,
        range: { start: { line: 0 }, end: { line: 0 } },
      },
    ],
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
    move("src/a.ts");
    fire("onDidTerminateDebugSession", { id: "2" });
    move("src/a.ts");
    expect(await beats()).toEqual([
      ["src/a.ts", "debugging"],
      ["src/a.ts", "debugging"],
      ["src/a.ts", "coding"],
    ]);
  });

  it("is building while a build runs, and coding again right after", async () => {
    open(file("src/a.ts"));
    fire("onDidSaveTextDocument", file("src/a.ts"));
    const build = task();
    vi.advanceTimersByTime(1_000);
    fire("onDidStartTask", build);
    vi.advanceTimersByTime(3_000);
    fire("onDidEndTask", build);
    vi.advanceTimersByTime(1_000);
    move("src/a.ts");
    move("src/a.ts");
    await beats();
    expect(h.sent.map((b) => [b.category, Number(b.time) % 100])).toEqual([
      ["coding", 0],
      ["building", 1],
      ["coding", 5],
    ]);
  });

  it("is coding again after a build when another file comes next", async () => {
    open(file("src/a.ts"));
    move("src/a.ts");
    open(file("src/b.ts"));
    const build = task();
    fire("onDidStartTask", build);
    vi.advanceTimersByTime(3_000);
    fire("onDidEndTask", build);
    move("src/a.ts");
    move("src/a.ts");
    expect(await beats()).toEqual([
      ["src/a.ts", "coding"],
      ["src/b.ts", "building"],
      ["src/a.ts", "coding"],
    ]);
  });

  it("sends nothing when a build ends by itself", async () => {
    open(file("src/a.ts"));
    const build = task();
    fire("onDidStartTask", build);
    vi.advanceTimersByTime(8 * 60_000);
    fire("onDidEndTask", build);
    expect(await beats()).toEqual([["src/a.ts", "building"]]);
  });

  it("does not call a day of coding building for a watcher left on", async () => {
    open(file("src/a.ts"));
    fire("onDidStartTask", task({ isBackground: true }));
    fire("onDidStartTask", task({ group: undefined }));
    fire("onDidSaveTextDocument", file("src/a.ts"));
    // As VS Code gives `npm: watch`: the Build group, not in the background.
    fire("onDidStartTask", task());
    vi.advanceTimersByTime(11 * 60_000);
    move("src/a.ts");
    expect(await beats()).toEqual([
      ["src/a.ts", "building"],
      ["src/a.ts", "coding"],
      ["src/a.ts", "building"],
      ["src/a.ts", "coding"],
    ]);
  });

  it("leaves the lines to a beat every CLI takes", async () => {
    const a = file("src/a.ts");
    open(a);
    fire("onDidSaveTextDocument", a);
    type(a);
    fire("onDidStartDebugSession", { id: "1" });
    vi.advanceTimersByTime(130_000);
    move("src/a.ts");
    await beats();
    expect(h.sent.map((b) => b.lines_added)).toEqual([0, 0, 1]);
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
    type(cell);
    await beats();
    expect(h.sent).toMatchObject([
      { entity: "nb/a.ipynb", language: "python", lines_added: 1 },
    ]);
    // The cell's cursor and length say nothing of the file.
    expect(h.sent[0]?.lines).toBeUndefined();
    expect(h.sent[0]?.lineno).toBeUndefined();
  });

  it("counts moving between cells and a save after it", async () => {
    const notebook = { uri };
    fire("onDidChangeNotebookEditorSelection", {
      notebookEditor: { notebook },
    });
    fire("onDidSaveNotebookDocument", notebook);
    expect(await beats()).toEqual([
      ["nb/a.ipynb", "coding"],
      ["nb/a.ipynb", "coding"],
    ]);
  });

  it("counts nothing of a run left alone, nor its auto-saves", async () => {
    const notebook = { uri };
    fire("onDidChangeNotebookDocument", {
      notebook,
      contentChanges: [],
      cellChanges: [{ executionSummary: {}, metadata: {}, outputs: [{}] }],
    });
    fire("onDidSaveNotebookDocument", notebook);
    expect(await beats()).toEqual([]);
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

  it("ignores a tab whose title changes by itself", async () => {
    fire("onDidChangeTabs", { opened: [], closed: [], changed: [{}] });
    expect(await beats()).toEqual([]);
    fire("onDidChangeTabs", { opened: [{}], closed: [], changed: [] });
    expect(await beats()).toEqual([["vscode", "coding"]]);
  });

  it("gives an untitled notebook's activity to the folder", async () => {
    h.vscode.window.activeNotebookEditor = {
      notebook: { uri: { scheme: "untitled", fsPath: "Untitled-1.ipynb" } },
    };
    open(doc({ scheme: "vscode-notebook-cell", fsPath: "/Untitled-1.ipynb" }));
    fire("onDidOpenTerminal");
    expect(await beats()).toEqual([["vscode", "coding"]]);
  });

  it("still ignores a file outside the workspace", async () => {
    fire(
      "onDidSaveTextDocument",
      doc({ scheme: "file", fsPath: "/etc/hosts" }),
    );
    expect(await beats()).toEqual([]);
  });
});

describe("where the batch's repositories are", () => {
  it("names a folder for each one, a folder with no remote apart", async () => {
    h.resolve = ({ fsPath }) => ({
      remote: fsPath.includes("/plain/")
        ? null
        : `git@x:${fsPath.split("/")[3]}.git`,
      branch: "main",
    });
    for (const name of ["api/src/a.ts", "web/b.ts", "plain/c.ts", "api/d.ts"])
      move(name);
    await tracker.flushNow();
    expect(h.repoDirs).toEqual({
      "git@x:api.git": "/work/app/api",
      "git@x:web.git": "/work/app/web",
    });
  });
});

describe("when a beat's project cannot be looked up", () => {
  it("reports it and sends the other files' beats", async () => {
    const works = h.resolve;
    h.resolve = (uri) => {
      if (uri.fsPath.endsWith("a.ts")) throw new Error("no");
      return works(uri);
    };
    type(file("a.ts"));
    type(file("b.ts"));
    expect(await beats()).toEqual([["b.ts", "coding"]]);
    expect(h.reported).toEqual(["flush"]);

    // Not kept: it could have been recorded during a pause.
    h.resolve = works;
    expect(await beats()).toEqual([["b.ts", "coding"]]);
  });

  // The real lookup, against each way VS Code's git fails.
  const broken = () => {
    throw new Error("Git model not found");
  };
  it.each([
    ["is turned off", { enabled: false, getAPI: broken }, 0],
    ["has no model", { enabled: true, getAPI: broken }, 1],
    [
      "fails on the file",
      {
        enabled: true,
        getAPI: () => ({ state: "initialized", getRepository: broken }),
      },
      1,
    ],
  ])(
    "still sends the beat when VS Code's git %s",
    async (name, exports, asked) => {
      const git = await vi.importActual<typeof import("./git")>("./git");
      git.resetGitAPI();
      const getAPI = vi.fn(exports.getAPI);
      h.vscode.extensions.getExtension = () => ({
        isActive: true,
        exports: { ...exports, getAPI },
      });
      h.resolve = (uri) => git.resolveGitContext(uri as never);
      // A folder per case: the lookup keeps each folder's answer for a minute.
      const entity = `${name}/a.ts`;
      type(file(entity));
      expect(await beats()).toEqual([[entity, "coding"]]);
      expect(h.sent[0]?.project).toBe("app");
      expect(h.reported).toEqual([]);
      expect(getAPI).toHaveBeenCalledTimes(asked);
    },
  );
});
