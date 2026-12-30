# inlinr for VS Code

**Time tracking for developers, with AI-tool attribution.** A modern, privacy-first alternative to WakaTime, built for freelancers who bill by the hour and devs who want to know how much of their code actually came from them.

## Why inlinr

- **AI tool attribution.** See exactly how much you coded with Copilot, Cursor, Claude Code, Codeium or Windsurf, per project and per week. Not just "AI time" in aggregate.
- **Freelance-native.** Hourly rates, client share links, invoice-ready reports are part of the core product, not an add-on.
- **Privacy-first.** Your source code never leaves your machine. The [Privacy](#privacy) section lists what is sent.
- **Works everywhere.** VS Code, Cursor, Windsurf, VSCodium. JetBrains and Neovim can send their time to inlinr through their WakaTime plugin, with two lines of config.

## How it works

The extension tracks your coding activity and sends lightweight heartbeats every ~2 minutes to [inlinr.com](https://inlinr.com). The dashboard shows you:

- Time per project, per day/week/month
- Breakdown by language, editor, and AI tool
- Billable hours with computed totals at your hourly rate
- Shareable read-only reports for your clients (PRO)

## Setup

1. Install the extension.
2. Click **Sign in** on the notification that asks to connect inlinr, or **inlinr - sign in** in the status bar, or run **inlinr: Sign in** from the command palette (`Cmd/Ctrl+Shift+P`). The notification comes back at most once a day until the machine is connected; **Don't ask again** stops it.
3. Your browser opens on a one-time approval page. Sign in with GitHub or by email.
4. You're done. The status bar updates with today's total within ~60 seconds.

When a newer version is out, the status bar's tooltip says so. If it fixes
tracking or privacy, the clock turns into a warning: click it to open the
extension's page and update.

The connection is the machine's, not the editor's: Cursor, Windsurf and the
inlinr plugin for Claude Code on the same machine use it too. If one of them is
already connected, there is nothing to sign in to. To stop tracking this
editor without signing the other plugins out, turn off `inlinr.enabled`;
**inlinr: Sign out** signs out the whole machine. **inlinr: Sign in** on a
machine already connected keeps its account; `inlinr activate --replace` in a
terminal moves the machine to another one.

### Requirements

Projects are keyed by their git `origin` remote. A folder with no git remote is tracked under its folder name instead (only the name is sent, never the path); turn `inlinr.trackFoldersWithoutGit` off to leave such folders out. The home folder, a drive's root and a folder holding several repositories are never tracked this way. A git worktree, in `.claude/worktrees/` or elsewhere, counts in its repository's project: its remote is read from the repository it belongs to. A folder with no remote at all in a temporary place (the system's temp folder, a scratchpad, `.claude/worktrees/`, a cache: an agent's or a quick test's) is tracked under one project, `scratch`, instead of its own name.

## Commands

| Command | What it does |
| --- | --- |
| `inlinr: Sign in` | Connects this machine to your inlinr account, approved in your browser. |
| `inlinr: Sign out` | Revokes this machine's token server-side and clears it locally. Every inlinr plugin on the machine shares it, so the Claude Code plugin is signed out too. |
| `inlinr: Open dashboard` | Opens [inlinr.com/dashboard](https://inlinr.com/dashboard) in your browser. |
| `inlinr: Doctor` | Prints config + server reachability for debugging. |
| `inlinr: Pause tracking` | Pauses tracking on the whole machine, for 30 minutes, an hour, two hours or until you resume. Nothing is tracked or sent meanwhile, from this editor or the Claude Code plugin, then or later. The status bar says so; click it to resume. |
| `inlinr: Resume tracking` | Ends a pause. |
| `inlinr: Toggle status bar` | Shows/hides the clock in the status bar. |

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| `inlinr.statusBarEnabled` | `true` | Show today's coding time in the status bar. |
| `inlinr.debug` | `false` | Write CLI logs to the inlinr output channel. |

## Privacy

These fields are sent to the server, per heartbeat:

- File path (relative to the workspace root), or the editor's name with no file open
- Kind of work: coding, debugging or building
- Language ID (from VS Code)
- The git remote's address, without a user or token written in it, or the folder's name when it has none
- Branch name
- Editor + plugin version
- Which AI assistant made an edit, when one was seen (never because it is installed)
- Whether the file was saved
- Total lines in the file, and the cursor's line and position (received, not stored)
- Lines added and removed since the last heartbeat, and how many of them an AI wrote
- Timestamp

Each time you connect the machine, its name, operating system, processor type
and editor are sent, so you can tell your devices apart. Every minute, the
status bar asks inlinr.com for today's total, with the machine's token and the
extension's version.

For a project whose dependencies you chose to follow on inlinr.com, the inlinr
CLI can send, once a day at most while you work on the default branch, or when
you run `inlinr sync-deps`: the path,
name, version, workspaces and dependencies of its `package.json` files, the
package list and catalogs of `pnpm-workspace.yaml`, and the installed version
of each direct dependency. Scripts and the rest of the files stay on your
machine. `deps_sync = false` turns it off.

When the extension or its CLI fails, it tells inlinr, once a day at most for
the same error: the step that failed, the error (its stack trace can be
included) with your home folder replaced by `~`, the version, operating system
and editor. No token, no file content. The extension's reports stop while VS
Code's telemetry is off (`telemetry.telemetryLevel`), the CLI's with
`error_reports = false`. Neither stops the tracking itself: `inlinr.enabled`
or **inlinr: Pause tracking** does.

`deps_sync` and `error_reports` go under `[behavior]` in
`~/.inlinr/config.toml`.

**What is never sent**: file contents, project names (other than what the git remote exposes, the folder's name when it has none, and the `package.json` names above), your keystrokes, your clipboard, any personal identifiers beyond the account you signed in with and the machine's name.

## Forks of VS Code

Cursor, Windsurf, VSCodium users: install from [Open VSX](https://open-vsx.org/extension/inlinr/inlinr-vscode) instead of the VS Code Marketplace. AI-tool attribution auto-detects the fork, with no extra config.

## Troubleshooting

- **Status bar still says "sign in" after signing in.** It polls every 60 s; give it a minute, or re-run **inlinr: Sign in**.
- **Dashboard shows no time.** Check that the file is inside a workspace folder: a file opened on its own, outside any folder, is not tracked. A folder with no git remote is tracked by its name unless `inlinr.trackFoldersWithoutGit` is off.
- **Hide file or branch names.** Add `hide_file_names = true` (files are sent as `HIDDEN.<ext>`, the language kept) or `hide_branch_names = true` under `[behavior]` in `~/.inlinr/config.toml`. The Claude Code plugin follows the same switches. They do not change the `package.json` paths sent for a project whose dependencies you follow; `deps_sync = false` stops those.
- **Anything else.** Run **inlinr: Doctor** and check the **inlinr** output channel (`View → Output → inlinr`). Enable `inlinr.debug` for verbose CLI logs.

## Links

- Dashboard: [inlinr.com](https://inlinr.com)
- Setup, step by step, and what the extension sends: [VS Code integration](https://inlinr.com/integrations/vscode), and its pages for [Cursor](https://inlinr.com/integrations/cursor) and [Windsurf](https://inlinr.com/integrations/windsurf)
- [How coding time is counted](https://inlinr.com/guides/how-coding-time-is-counted) from these heartbeats
- [How AI-written code is measured](https://inlinr.com/guides/measuring-ai-written-code), and why presence is not usage
- CLI: [github.com/inlinrhq/inlinr-cli](https://github.com/inlinrhq/inlinr-cli)
- Source: [github.com/inlinrhq/inlinr-vscode](https://github.com/inlinrhq/inlinr-vscode)

## License

BSD-3, see [LICENSE](LICENSE).

Heartbeat fields and CLI flag names follow the [WakaTime](https://github.com/wakatime/vscode-wakatime)
plugin convention, so porting an existing WakaTime editor plugin is mostly
mechanical. The compatibility is deliberate and it is a matter of interface.
