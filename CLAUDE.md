# inlinr-vscode

> **Reprise de session** — sur le poste local, lis d'abord `../PROGRESS.md` (racine du
> workspace, absent d'un clone seul) : il tient l'état d'avancement du chantier en cours, la
> prochaine action, et couvre les quatre dépôts (inlinr-web, inlinr-cli, inlinr-vscode,
> inlinr-claude-code). Mets-le à jour après chaque modification.

> **Règles communes** : elles viennent avec le kit commun (plugin du compte
> Claude de Thibault : `socle:rules`, `socle:traps`) ; ce qui est propre à ce
> dépôt (releases, appels au réseau, clés et relecture) est dans [docs/regles.md](docs/regles.md).
> Ce fichier gagne en cas d'écart.

VS Code (and Cursor / Windsurf / other forks) extension for inlinr.

Thin event pump: editor events → buffer → spawn `inlinr heartbeat`. The CLI owns auth and sends every beat: no heartbeat network code here. The extension itself calls the network in three places: the CLI download (`dependencies.ts`), today's total (`today.ts`, which sends `?plugin=vscode-inlinr/<version>` and reads back `latest`: the newest version and the fixes this one lacks) and its own error reports (`report.ts`).

The token is the machine's (`[auth] device_token` in `~/.inlinr/config.toml`),
shared with the Claude Code plugin: signing in or out from either does it for
both. `today.ts` reads it there, else from `~/.inlinr/claude-code.json` (a
Claude Code plugin before 0.7.0), as the CLI does.

Sibling repos:
- `inlinrhq/inlinr-cli` — the binary this extension spawns. The CLI arg spec must stay in sync.
- `inlinrhq/inlinr-web` — server, owns the heartbeat wire format + Device flow.

## Tech

- TypeScript strict
- esbuild for bundling (no webpack)
- vitest for unit tests
- `@vscode/vsce` for packaging + marketplace publishing
- Biome 2.5.6 for format + lint (2 spaces, double quotes); CI runs `biome ci .`

## Layout

```
src/
  extension.ts       # activate() — registers commands + tracker
  tracker.ts        # event listeners, throttle, buffer, flush
  cli.ts            # spawn inlinr with flags + stdin JSON for extras
  editor.ts         # which fork hosts us, and on which VS Code build
  ai-detect.ts      # names the assistant, only when an AI edit was observed
  edit-attribution.ts # human vs AI classification + per-file line counters
  git-fs.ts         # reads .git directly (worktree fallback), no vscode import
  remote.ts         # a git remote without the user or token written in it (same rule as inlinr-web, the CLI and the Claude Code plugin)
  folder-project.ts # a folder with no git remote: its name as the project
  temporary.ts      # a folder with no remote in a temp, scratchpad or worktree folder: one `scratch` project (same rule as inlinr-claude-code)
  dependencies.ts   # CLI download + SHA256 verify
  commands.ts       # signIn / signOut / dashboard / doctor handlers
  activate-outcome.ts # what an `inlinr activate` exit means, and whether to report it
  connect-prompt.ts # asks an unconnected machine to sign in at startup (once a day at most)
  report.ts         # sends the extension's own failures to Admin → Errors
  release-key.ts    # release signature + SHA256 check of the CLI download
  pause.ts          # the machine's pause, read from config.toml for the status bar
```

## Key constants

- `HEARTBEAT_THROTTLE_MS = 120_000` — same file → at most 1 beat / 2 min, unless the category changed since the last beat of any file (matches CLI `heartbeat_rate_limit_seconds`).
- `SEND_BUFFER_MS = 30_000` — flush buffered beats to CLI every 30 s.
- These match WakaTime's defaults; change only with a matching server-side test.

## First-run binary download

`dependencies.ensureCli` fetches `inlinr-{os}-{arch}{.exe}` from
`github.com/inlinrhq/inlinr-cli/releases/latest/download/`, checks that
`SHA256SUMS.txt.sig` signs the manifest with the release key in
`release-key.ts` (the same public key as inlinr-cli's
`internal/release/release-key.pub.pem`), then the SHA256 against the manifest
(a binary missing from it is refused), and writes to `ctx.globalStorageUri`.
The latest CLI release must be signed before an extension carrying this
check ships, or first runs cannot install the CLI.

`dependencies.scheduleAutoUpgrade` then keeps it current: it spawns
`inlinr upgrade` **60 s after activation** and every 4 h after that. The CLI
no-ops when already on the latest version, so calling unconditionally is cheap.
Failures are logged to the output channel and never surfaced as UI.

That 60-second first check is what makes the release rule below survivable —
it is the window during which a freshly-updated extension can still be talking
to the previous CLI.

## AI tool detection

**Presence is not usage.** `detectAITool()` names a tool only when
`edit-attribution.ts` saw a generated edit in the current window. Copilot
activates at VS Code startup whether or not you use it, so the old
"installed-and-active" rule marked every beat `copilot` and never detected
anything else.

- `edit-attribution.ts` classifies each `onDidChangeTextDocument`: one atomic
  insert of ≥2 lines or ≥80 chars that isn't the clipboard → AI; anything else
  (single chars, deletions, multi-cursor, format-on-save, undo/redo) → human.
  Conservative on purpose — over-reporting AI would flatter the headline number.
- `installedAiTool()` only *names* the tool once that evidence exists.
- `editor` and `aiTool` are independent: `editor=cursor, aiTool=null` is a
  normal beat (a person typing in Cursor).

The mapped value is one of the six editor assistants of the wire enum:
`copilot` · `cursor` · `claude-code` · `codeium` · `windsurf` · `aider`.

Token counts are **not** the extension's job: the Claude Code plugin (`inlinrhq/inlinr-claude-code`) reads them from its transcripts.

## Editor identification

Cursor, Windsurf and Insiders run **this exact extension** — we publish to
OpenVSX for that reason — so `plugin` is `vscode-inlinr/<v>` in all of them and
can never tell them apart. `editor` is the only field that can, and it comes
from `vscode.env.appName`.

Both the activation path (`Device.editor`) and the heartbeat path
(`Heartbeat.editor`) call **`editorId()` from `editor.ts`**. They used to each
have their own copy, and the copies drifted: the heartbeat one only knew about
Cursor, so a Windsurf user registered a device as `windsurf` and then sent beats
labelled `vscode` forever after. Any editor breakdown built on beats counted
Windsurf at zero. Never re-inline this check.

`editorVersion()` returns `vscode.version`, which inside a fork is the
**embedded VS Code build**, not the fork's release — Cursor and Windsurf don't
publish theirs to extensions. Report it as a VS Code baseline; labelling it
"Cursor 1.99.3" would be wrong.

## Error reports

`report.ts` sends what the CLI cannot report itself to
`POST https://inlinr.com/api/v1/plugin-errors` (Admin → Errors): the CLI
download, a launch that fails (`ENOENT`, an antivirus `EPERM`) and an exit 2
(`CliExitError`, a flag the CLI does not know: the release-order mistake
below), for heartbeats and for Sign in (`activate-outcome.ts`: any exit but
0, 1, a signal and a Go panic, which the CLI reports itself). Exit 1 is left to the CLI, which reports its own
failures, `activate` included. No
network, no report; the same error once a day (`globalState`); home folder
becomes `~`. Off when `vscode.env.isTelemetryEnabled` is false, and in a
development host.

## Commands

```
inlinr: Sign in            # spawn `inlinr activate --editor <id>`
inlinr: Sign out           # spawn `inlinr signout` (revokes the device token)
inlinr: Open dashboard     # browser → https://inlinr.com/dashboard
inlinr: Doctor             # spawn `inlinr doctor`
inlinr: Pause tracking     # spawn `inlinr pause [--for 30m|1h|2h]`: the whole machine
inlinr: Resume tracking    # spawn `inlinr resume`
inlinr: Toggle status bar  # hide/show the clock item
```

## What's missing / TODO

This list previously named four items — git remote resolution, sign out, status
bar time, CLI auto-upgrade — that had all been built. A TODO list describing
finished work is worse than no list: it sends the next reader off to implement
something twice. Delete entries here when they ship.

- **Nothing is code-signed.** Same as `inlinr-cli`: the release workflow
  packages and publishes, it does not sign. Said plainly because this file used
  to claim the workflow signed the `.vsix`, and it never has.

## Marketplaces

- VS Code Marketplace: `vsce publish` (publisher: `inlinr`).
- OpenVSX: `ovsx publish` — required for Cursor + Windsurf users (they don't have Marketplace access).
- Release workflow: a merge to main that changes `package.json`'s version to
  one with no tag yet (or a `vX.Y.Z` tag pushed by hand) → GitHub Actions tags
  the merged commit, packages the `.vsix` and uploads it to both marketplaces + the GitHub Release. **No signing step exists.**
- Both marketplaces index asynchronously: a green workflow means the package was
  accepted, not that the new version is being served yet. Query
  `open-vsx.org/api/inlinr/inlinr-vscode` and the Marketplace `extensionquery`
  API before claiming a release is live.

### Release order — CLI first, always

When a change adds a **new CLI flag**, `inlinr-cli` must be released *before*
this extension. `cmd/inlinr/heartbeat.go` builds its FlagSet with
`flag.ExitOnError`, so an unrecognised flag makes the binary exit 2 immediately;
an extension that reaches an older CLI cannot send anything until the
auto-upgrade catches up. The tracker keeps failed beats in memory (up to 2,000)
and retries them, but they are lost if VS Code closes before that.

Shipping the other way round is silent — nothing errors in CI, users just lose
tracked time.

---

## Contract (sync with `inlinrhq/inlinr-cli` + `inlinrhq/inlinr-web`)

### CLI invocation (this repo → `inlinr` binary)

```sh
inlinr heartbeat \
  --entity <path> \
  --time <unix_float> \
  (--project-git-remote <url> | --project <folder name>) \
  [--branch <name>] \
  [--language <id>] \
  [--type app] \
  [--category coding|debugging|building] \
  [--write] \
  [--lineno <n>] [--cursorpos <n>] [--lines-in-file <n>] \
  [--ai-tool copilot|cursor|claude-code|codeium|windsurf|aider] \
  [--editor vscode|cursor|windsurf|vscode-insiders] \
  [--editor-version 1.99.3] \
  [--plugin vscode-inlinr/0.1.0] \
  [--extra-heartbeats]    # flag → reads JSON array of Beat from stdin
```

`--type app` goes with no file open: the entity is then the editor's id.

### AI tool enum

`copilot` · `cursor` · `claude-code` · `codeium` · `windsurf` · `aider` ·
`codex` · `gemini-cli` · `opencode` (server: `src/lib/ai/tools.ts` in
inlinr-web). This extension only sends the first six; the last three are
terminal assistants the Claude Code plugin reads. Anything else → omit the flag.
