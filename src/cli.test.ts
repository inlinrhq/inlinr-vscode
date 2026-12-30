import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OutputChannel } from "vscode";
import { type Beat, CliExitError, spawnCli } from "./cli";

const beat: Beat = { entity: "src/index.ts", time: 1734523920 };
/** More than a pipe holds, so the write is still going when the CLI exits. */
const extras: Beat[] = Array.from({ length: 5000 }, () => beat);
const out = { appendLine() {} } as unknown as OutputChannel;

// A shell script stands in for the CLI, so not on Windows.
describe.skipIf(process.platform === "win32")("spawnCli", () => {
  let dir: string;
  const cli = (body: string) => {
    const path = join(dir, `cli-${Math.random().toString(36).slice(2)}`);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "inlinr-cli-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("follows the exit code of a CLI that exits without reading the batch", async () => {
    await expect(
      spawnCli(cli("exit 0"), beat, extras, out),
    ).resolves.toBeUndefined();
    await expect(
      spawnCli(cli("echo no token >&2; exit 1"), beat, extras, out),
    ).rejects.toMatchObject({ name: CliExitError.name, exitCode: 1 });
  });

  it("says where the repositories are, and keeps the environment", async () => {
    const seen: string[] = [];
    const log = {
      appendLine: (l: string) => seen.push(l),
    } as unknown as OutputChannel;
    await expect(
      spawnCli(
        cli('echo "$INLINR_REPO_DIRS $HOME" >&2; exit 1'),
        beat,
        [],
        log,
        { "git@x:a/b.git": "/work/été app" },
      ),
    ).rejects.toThrow();
    expect(seen.join()).toContain(
      `{"git@x:a/b.git":"/work/été app"} ${process.env.HOME}`,
    );
  });

  it("rejects when the CLI is not there", async () => {
    await expect(
      spawnCli(join(dir, "missing"), beat, extras, out),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});
