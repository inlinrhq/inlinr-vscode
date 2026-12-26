import { afterEach, describe, expect, it, vi } from "vitest";

const vscodeMock = vi.hoisted(() => ({
  extensions: { getExtension: vi.fn() },
  workspace: { getWorkspaceFolder: vi.fn() },
}));

vi.mock("vscode", () => vscodeMock);

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getGitAPI, resetGitAPI, resolveGitContext } from "./git";

function gitExtension(exports: Record<string, unknown>) {
  return { isActive: true, activate: vi.fn(), exports };
}

afterEach(() => {
  resetGitAPI();
  vscodeMock.extensions.getExtension.mockReset();
  vscodeMock.workspace.getWorkspaceFolder.mockReset();
  vi.useRealTimers();
});

describe("getGitAPI", () => {
  it("gives the API once the git extension has scanned", async () => {
    const api = { state: "initialized" };
    vscodeMock.extensions.getExtension.mockReturnValue(
      gitExtension({ enabled: true, getAPI: () => api }),
    );
    expect(await getGitAPI()).toBe(api);
  });

  it("gives null when git is turned off, without asking for the API", async () => {
    const getAPI = vi.fn(() => {
      throw new Error("Git model not found");
    });
    vscodeMock.extensions.getExtension.mockReturnValue(
      gitExtension({ enabled: false, getAPI }),
    );
    expect(await getGitAPI()).toBeNull();
    expect(getAPI).not.toHaveBeenCalled();
  });

  it("asks again once git is turned on", async () => {
    const api = { state: "initialized" };
    const exports = { enabled: false, getAPI: () => api };
    vscodeMock.extensions.getExtension.mockReturnValue(gitExtension(exports));
    expect(await getGitAPI()).toBeNull();
    exports.enabled = true;
    expect(await getGitAPI()).toBe(api);
  });

  it("shares one load between concurrent flushes", async () => {
    const api = { state: "initialized" };
    vscodeMock.extensions.getExtension.mockReturnValue(
      gitExtension({ enabled: true, getAPI: () => api }),
    );
    const [a, b] = await Promise.all([getGitAPI(), getGitAPI()]);
    expect(a).toBe(api);
    expect(b).toBe(api);
    expect(vscodeMock.extensions.getExtension).toHaveBeenCalledTimes(1);
  });

  it("uses a scan that ends after the wait on the next flush", async () => {
    vi.useFakeTimers();
    let finish: (state: string) => void = () => {};
    const api = {
      state: "uninitialized",
      onDidChangeState: (cb: (state: string) => void) => {
        finish = cb;
        return { dispose() {} };
      },
    };
    vscodeMock.extensions.getExtension.mockReturnValue(
      gitExtension({ enabled: true, getAPI: () => api }),
    );
    const first = getGitAPI();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await first).toBeNull();
    finish("initialized");
    expect(await getGitAPI()).toBe(api);
  });

  it("gives null on a throw, and asks again on the next flush", async () => {
    const api = { state: "initialized" };
    const getAPI = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("Git model not found");
      })
      .mockReturnValue(api);
    vscodeMock.extensions.getExtension.mockReturnValue(
      gitExtension({ enabled: true, getAPI }),
    );
    expect(await getGitAPI()).toBeNull();
    expect(await getGitAPI()).toBe(api);
  });

  it("stops waiting for a scan that never ends", async () => {
    vi.useFakeTimers();
    const api = {
      state: "uninitialized",
      onDidChangeState: () => ({ dispose() {} }),
    };
    vscodeMock.extensions.getExtension.mockReturnValue(
      gitExtension({ enabled: true, getAPI: () => api }),
    );
    const pending = getGitAPI();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toBeNull();
    // The next flush does not wait the 5 s again.
    const next = getGitAPI();
    await vi.advanceTimersByTimeAsync(0);
    expect(await next).toBeNull();
  });
});

describe("resolveGitContext", () => {
  it("leaves out the token of a remote the git extension gives", async () => {
    const repo = {
      state: {
        remotes: [
          {
            name: "origin",
            fetchUrl: "https://me:s3cret@github.com/acme/app.git",
          },
        ],
        HEAD: { name: "main" },
      },
    };
    vscodeMock.extensions.getExtension.mockReturnValue(
      gitExtension({
        enabled: true,
        getAPI: () => ({ state: "initialized", getRepository: () => repo }),
      }),
    );
    vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({
      uri: { fsPath: "/w", toString: () => "/w" },
    });
    const doc = { fsPath: "/w/token/a.ts" } as never;
    expect(await resolveGitContext(doc)).toEqual({
      remote: "https://github.com/acme/app.git",
      branch: "main",
    });
  });

  it("gives a repository with no remote the one around it", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "inlinr-nested-"));
    try {
      fs.mkdirSync(path.join(root, ".git"), { recursive: true });
      fs.writeFileSync(
        path.join(root, ".git", "config"),
        `[remote "origin"]\n\turl = git@github.com:acme/app.git\n`,
      );
      fs.writeFileSync(
        path.join(root, ".git", "HEAD"),
        "ref: refs/heads/main\n",
      );
      const inner = path.join(root, "fixtures", "repo", ".git");
      fs.mkdirSync(inner, { recursive: true });
      fs.writeFileSync(path.join(inner, "config"), "[core]\n");
      fs.writeFileSync(path.join(inner, "HEAD"), "ref: refs/heads/main\n");
      vscodeMock.extensions.getExtension.mockReturnValue(
        gitExtension({ enabled: false }),
      );
      vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({
        uri: { fsPath: root, toString: () => root },
      });
      const doc = {
        fsPath: path.join(root, "fixtures", "repo", "a.ts"),
      } as never;
      expect((await resolveGitContext(doc)).remote).toBe(
        "git@github.com:acme/app.git",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("gives each repository of one workspace folder its own remote", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "inlinr-multi-"));
    try {
      for (const name of ["a", "b"]) {
        const git = path.join(root, name, ".git");
        fs.mkdirSync(git, { recursive: true });
        fs.writeFileSync(
          path.join(git, "config"),
          `[remote "origin"]\n\turl = git@github.com:acme/${name}.git\n`,
        );
        fs.writeFileSync(path.join(git, "HEAD"), "ref: refs/heads/main\n");
      }
      // Git off in the editor: both go through the .git fallback.
      vscodeMock.extensions.getExtension.mockReturnValue(
        gitExtension({ enabled: false }),
      );
      vscodeMock.workspace.getWorkspaceFolder.mockReturnValue({
        uri: { fsPath: root, toString: () => root },
      });
      const doc = (name: string) =>
        ({ fsPath: path.join(root, name, "index.ts") }) as never;
      expect((await resolveGitContext(doc("a"))).remote).toBe(
        "git@github.com:acme/a.git",
      );
      expect((await resolveGitContext(doc("b"))).remote).toBe(
        "git@github.com:acme/b.git",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
