// Resolves the git remote + current branch of a document. The remote URL is
// what the server uses to resolve `Project` rows, so without it we can't send
// heartbeats.
//
// Primary source is VS Code's built-in `vscode.git` extension. When it hasn't
// indexed the folder — which happens for `git worktree` checkouts opened
// directly, since their `.git` is a *file* pointing elsewhere — we fall back to
// reading the git directory ourselves. Without that fallback a worktree
// produced no remote at all, so its beats were dropped or (via an import) ended
// up as a phantom project named after the worktree folder.
//
// Results are cached per document folder for 60 s (git remote rarely changes,
// and this path is hit once per flush).

import * as path from "node:path";
import * as vscode from "vscode";
import { type GitContext, readGitContext } from "./git-fs";
import { withoutCredentials } from "./remote";

// Minimal type shim for the vscode.git API (version 1). The full surface lives
// in microsoft/vscode/extensions/git/src/api/git.d.ts — we only need a slice.
type Remote = {
  readonly name: string;
  readonly fetchUrl?: string;
  readonly pushUrl?: string;
};
type RepositoryState = {
  readonly remotes: readonly Remote[];
  readonly HEAD?: { readonly name?: string };
};
type Repository = {
  readonly rootUri: vscode.Uri;
  readonly state: RepositoryState;
};
type GitAPI = {
  readonly state: "uninitialized" | "initialized";
  readonly onDidChangeState: vscode.Event<"uninitialized" | "initialized">;
  getRepository(uri: vscode.Uri): Repository | null;
};
type GitExtension = {
  readonly enabled: boolean;
  getAPI(version: 1): GitAPI;
};

let apiPromise: Promise<GitAPI | null> | null = null;
// True while the git extension is still scanning: a fallback read then is a
// stopgap, not kept in the cache.
let apiPending = false;
// Set once a flush gave up waiting for the scan.
let waitedOut = false;
const TIMED_OUT = Symbol("timed out");

// How long a flush waits for the git extension to finish scanning before it
// reads the git directory itself. Its state can stay "uninitialized" for
// good (git missing, a folder it never opens), and a wait with no end held
// every flush behind it.
const API_WAIT_MS = 5_000;

async function loadGitAPI(): Promise<GitAPI | null> {
  const ext = vscode.extensions.getExtension<GitExtension>("vscode.git");
  if (!ext) return null;
  if (!ext.isActive) await ext.activate();
  // With `git.enabled` off, or no git on the machine, the extension has no
  // model and getAPI throws "Git model not found": the fallback reads .git.
  // Thrown, not returned, so the next flush asks again once git is on.
  if (!ext.exports.enabled) throw new Error("git is off");
  const api = ext.exports.getAPI(1);
  if (api.state === "initialized") return api;
  await new Promise<void>((resolve) => {
    const sub = api.onDidChangeState((state) => {
      if (state === "initialized") {
        sub.dispose();
        resolve();
      }
    });
  });
  return api;
}

export async function getGitAPI(): Promise<GitAPI | null> {
  if (!apiPromise) {
    // A failure is not kept: git can be turned on or installed while the
    // editor runs, and a rejected promise kept here failed every flush after.
    apiPending = true;
    waitedOut = false;
    const load: Promise<GitAPI | null> = loadGitAPI()
      .catch(() => {
        if (apiPromise === load) apiPromise = null;
        return null;
      })
      .finally(() => {
        if (apiPromise === load || apiPromise === null) apiPending = false;
      });
    apiPromise = load;
  }
  // Waited once already: a scan that outlasts the wait may never end, and
  // every flush waiting again would eat the 4 s a closing editor gives the
  // last one.
  const wait = waitedOut ? 0 : API_WAIT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), wait);
  });
  try {
    const result = await Promise.race([apiPromise, timeout]);
    if (result === TIMED_OUT) {
      waitedOut = true;
      return null;
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}

/** For tests: forget the git extension's API. */
export function resetGitAPI() {
  apiPromise = null;
  apiPending = false;
  waitedOut = false;
}

export type { GitContext };

const CACHE_TTL_MS = 60_000;
type CacheEntry = { value: GitContext; fetchedAt: number };
const cache = new Map<string, CacheEntry>();

export async function resolveGitContext(
  docUri: vscode.Uri,
): Promise<GitContext> {
  const folder = vscode.workspace.getWorkspaceFolder(docUri);
  if (!folder) return { remote: null, branch: null };

  // Keyed by the document's folder on disk, not the workspace folder: one
  // workspace folder can hold several repositories, and a key per workspace
  // folder gave every one of them the first remote resolved, for a minute.
  const dir = path.dirname(docUri.fsPath);
  const key = dir;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.value;
  }

  const api = await getGitAPI();
  try {
    const repo = api?.getRepository(docUri) ?? null;
    if (repo) {
      const origin =
        repo.state.remotes.find((r) => r.name === "origin") ??
        repo.state.remotes[0];
      const remote = origin?.fetchUrl ?? origin?.pushUrl ?? null;
      const branch = repo.state.HEAD?.name ?? null;
      if (remote) return rememberAndReturn(key, { remote, branch });
    }
  } catch {
    // VS Code's git failed on this file: the read below does without it.
  }

  // Fallback: read the git directory directly. Covers worktrees the git
  // extension hasn't indexed, and repos opened before it finished scanning.
  let fallback = readGitContext(dir);
  // A repository with no remote inside one that has a remote (a `git init`
  // scratch or fixture in a clone) counts as the outer one, as it did when
  // this read started at the workspace folder.
  if (!fallback.remote && dir !== folder.uri.fsPath) {
    const outer = readGitContext(folder.uri.fsPath);
    if (outer.remote) fallback = outer;
  }
  // No remote while the git extension still scans may only mean it has not
  // reached this repository yet: ask it again on the next flush.
  if (apiPending && !fallback.remote) return fallback;
  return rememberAndReturn(key, fallback);
}

function rememberAndReturn(key: string, found: GitContext): GitContext {
  const value = {
    ...found,
    remote: found.remote && withoutCredentials(found.remote),
  };
  const now = Date.now();
  // One entry per folder edited: drop the expired ones as new ones come.
  for (const [k, entry] of cache) {
    if (now - entry.fetchedAt >= CACHE_TTL_MS) cache.delete(k);
  }
  cache.set(key, { value, fetchedAt: now });
  return value;
}

// Invalidate cache when workspace folders change (rare, but avoids stale
// misses when the user closes+reopens a repo during a session).
export function watchWorkspaceChanges(subs: vscode.Disposable[]) {
  subs.push(vscode.workspace.onDidChangeWorkspaceFolders(() => cache.clear()));
}
