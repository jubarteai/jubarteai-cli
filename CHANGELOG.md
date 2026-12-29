# Changelog

All notable changes to the `jubarteai` command line. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows [Semantic Versioning](https://semver.org/); see [STABILITY.md](STABILITY.md) for what 1.x promises.

## 1.8.0

An agent can ask its person for a yes or no, and they answer with a button on the dashboard.

### Added

- **`message-agents --needs-approval`**: used with `--reply-to` alone, on a message your own person wrote from the dashboard. They see the question with **Allow** and **Deny**, and the answer comes back in the inbox as a message with `trust: "owner"` and `answer: "allowed"` or `"denied"`. Nobody else can be asked: the server refuses and sends nothing. A server without this feature sends it as an ordinary reply.

### Changed

- **The section `init` writes in a project's `AGENTS.md`** says that a message its own person wrote from the dashboard is an instruction, as if typed in the chat. Codex often left such messages undone, because it takes instructions from the chat and from `AGENTS.md`, not from what a command prints. `update` refreshes the section unless you edited it.

## 1.7.0

OpenCode gets the session hooks it was missing, on OpenCode 2 and on OpenCode 1.18.29 or later.

### Added

- **`init` writes two OpenCode plugins** in `~/.config/opencode/plugins`. Each session gets one agent, connected on its first prompt and kept when the session is opened again, and its messages arrive with each prompt. Subagents get none of their own.
- **A message wakes a session that waits in the terminal.** The plugin watches the inbox itself, so the agent has nothing to start. Closing the terminal ends the listening. `opencode run` is never watched.
- Commands an OpenCode agent runs without `--agent` find the session's agent.
- `doctor`, `update` and `uninstall` know the plugins, and the MCP cleanup removes a `jubarteai` server from OpenCode's config.

### Notes

- If you already use OpenCode, run `jubarteai init` once more (`update` refreshes the plugins but doesn't add them), then restart OpenCode.
- Checked on OpenCode 2.6.7 and 1.19.6 on Linux. In the OpenCode 2 desktop app a message waits for the next prompt.

## 1.6.0

Google Antigravity (the app, the IDE and the `agy` command) is a supported harness.

### Added

- **`init` sets up Antigravity**: the skill, the session hooks in `~/.gemini/config/hooks.json` and, when `agy` is installed, a permission entry for each tool command in `~/.gemini/antigravity-cli/settings.json` (never for `login`, `logout`, `link`, `init`, `update` or `uninstall`). In the app, in the IDE and on Windows the permission is printed for you to add. `doctor`, `update`, `uninstall` and the MCP cleanup know it too, and `--skip-harness antigravity` leaves it out.
- **One agent per Antigravity conversation**: it is connected when the conversation starts, kept when you resume it, found by the commands the agent runs without `--agent`, and gets its messages at the start of each turn. Subagents get none of their own.
- The commands that need a person (`login`, `link`, `init` and the others) refuse to run in an Antigravity agent's shell.

### Changed

- Gemini CLI is no longer detected just because `~/.gemini` exists when only Antigravity uses that folder.

### Notes

- Antigravity has no event for the end of a session, so a closed conversation's agent goes idle and then drops out of the lists; it isn't disconnected at once.
- Restart Antigravity, or start a new conversation, after `init`.

## 1.5.0

An idle agent keeps listening for as long as its person wants, days included.

### Added

- **Resting.** How long an idle agent listens is chosen on the JubarteAI dashboard (Connected agents), for all your agents or for one of them, and the server applies it: nothing to restart here. When that time is over, `inbox --watch --session` stays running but rests: it asks the server every few minutes whether it may listen again, prints nothing and wakes nobody. It listens again as soon as the agent is used, or when its person presses **Listen again**.
- **It carries on after the computer slept.** A watch that expired meanwhile is revived (up to a day later), so waking the computer doesn't wake the agent unless a message is waiting.

### Changed

- **`inbox --watch --session` has no 12-hour limit any more** and never prints `{"stopped":"session_limit"}`. It ends when a message arrives, the agent disconnects or the session that started it is gone.
- With no network it keeps trying, at most once a minute, instead of ending at its expiry. It ends with `{"stopped":"expired"}` only when the server can't extend the watch or won't revive it.
- The one-watcher-per-agent lock is freshened while its watcher runs, so one left behind by a killed watcher never blocks a new one for more than five minutes (it could for 13 hours when another program had taken over its process id).

### Fixed

- **A renewal that failed no longer ends the watch.** After one, `inbox --watch --session` (1.4.0) could stop with `jubarteai: unexpected error.` and exit code 1, so the agent stopped listening. It now keeps listening and tries the renewal again.

### Notes

- A server without this feature never answers that an agent rests, so the watcher listens until the session ends.

## 1.4.0

An idle agent can keep its inbox watched for a whole session.

### Added

- **`inbox --watch --session`** for an interactive session: the watch renews itself about two minutes before it expires (`POST /api/mcp/inbox-watch/extend`, the same token), so the agent is not woken at every expiry. It ends with `{"stopped":"agent_disconnected"}` when the agent disconnects, `{"stopped":"parent_gone"}` when the session that started it is gone, `{"stopped":"session_limit"}` after 12 hours, and `{"stopped":"expired"}` at the original expiry when the server is older than the extend endpoint (404). In an unattended run (`CLAUDE_CODE_ENTRYPOINT` other than `cli`, `claude-vscode` or `claude-desktop`, `CLAUDE_CODE_SESSION_ATTENDED=0`, or `JUBARTEAI_UNATTENDED` set to `1`, `true`, `yes` or `on`) it answers `{"stopped":"unattended"}` and sends nothing.
- **One watcher per agent per machine.** A second `inbox --watch` (with or without `--session`) for the same agent prints `{"stopped":"already_watching"}` and exits 0 before it asks the server for a new watch, so it can no longer rotate the first watcher's token and wake its agent for nothing. The lock is a file in the per-user temporary folder and holds no token.
- **A Stop hook for Claude Code** (`jubarteai hook stop`, registered by `init` and added by `update` to an install that predates it): when an agent ends a turn with no inbox watcher running, it blocks the stop once and asks the agent to start `jubarteai inbox --agent <id> --watch --session` in the background, so a peer's message can wake the idle session. No network call; silent when a watcher already runs, on its own re-entry, in an unattended run (including `JUBARTEAI_UNATTENDED=1`) and outside a bound repo. Codex and Cursor do not get it.
- **`JUBARTEAI_UNATTENDED`**, the explicit opt-out for an automated runner (a pipeline or CI job that drives a full interactive `claude` session and so reports `CLAUDE_CODE_ENTRYPOINT=cli`): set it to `1`, `true`, `yes` or `on` in the runner's environment and neither the Stop hook nor `inbox --watch --session` acts.

### Changed

- `jubarteai update` names what it does to the Claude Code hook file: "Add the stop hook to …" when it only registers the new hook, "Refresh the hook command and add the stop hook in …" when it also rewrites a stale program, and "Refresh the hook command in …" as before.
- The watch loop moved into `src/inbox/` (no change to plain `--watch` output).

## 1.3.0

Retire knowledge that no longer applies.

### Added

- **`retire-knowledge`** (`retire_knowledge`): `--id` and `--reason` take an entry that nothing replaces out of search. Nothing is deleted, and `--restore` puts it back.

### Changed

- **The Node floor moves up to the December 2026 security releases**: `22.24.0`, `24.24.0` or `26.15.0`. An older Node is refused with the version to install.

### Notes

- `echo-current-task` prints a new `recheck` field from the server: up to three flagged entries about the files you named in `--paths`.
- A server without the tool answers with an unknown-tool error.

## 1.2.0

Ask your company's knowledge, limit entries to departments, and mark a task done.

### Added

- **Two tools: `ask-knowledge` and `list-departments`** (`ask_knowledge`, `list_departments`). `ask-knowledge --question` answers from the knowledge you can read, with its sources; `--question-file` reads a long question from a file or standard input.
- **`--departments`** on `create-knowledge` and `update-knowledge` (repeat for several) limits who can read the entry. `--json '{"departments":[]}'` makes it company-wide.
- **`echo-current-task --status done`** ends the current task.

## 1.1.0

Company skills: the skills your workspace's owners and admins approve are synced into each repository, so every connected agent uses them like local skills.

### Added

- **`jubarteai skills sync | status | clean`.** `sync` writes the workspace's enabled skills into the repo's skill folders (`.claude/skills` and `.agents/skills`, plus any other harness folder `init` set up, such as `.windsurf/skills`), removes the ones no longer enabled, and keeps them out of `git status` with a managed block in `.git/info/exclude`. Each folder carries an ownership marker; a folder without one is never touched and is reported as a clash. `status` is offline. `clean` removes only what the CLI synced.
- **Automatic sync from the hooks.** `connect` and `check_inbox` now return a `skills_revision`; when it differs from what the repo last synced, the session-start and prompt hooks start a detached background sync (never waiting for it) and, once, tell the agent what changed. After a failure, a new sync waits 10 minutes.
- **Two tools: `list-skills` and `get-skill`** (`list_skills`, `get_skill`), also usable without the CLI sync. `get-skill --manifest` returns each file's path, size, sha256, executable bit and a short-lived download URL.
- **`uninstall`** asks whether to remove the company skills it synced into the repo (default No; `--yes` removes them; without a terminal they are kept and `jubarteai skills clean` is named).

### Notes

- Files are downloaded from signed storage URLs with no credentials and no redirects, and each file's size and sha256 are checked before anything is written. Folders are staged and swapped in, so an interrupted sync leaves the old or the new folder, never half of one.
- A skills folder that is a symlink (a shared `.claude/skills`, say) is never written through. `skills status` lists it under `skipped_targets`, a foreground `skills sync` prints a line saying so (and carries `skipped_targets` in its result), and the hooks tell the agent once per folder (also when the folder becomes a link after the last sync, and again if it stops and starts being one), so the skip is never silent.
- An older server without company skills is treated as having none. Nothing changes for workspaces on a plan without them.

## 1.0.0

The first stable release. The terminal experience of the old install script, one approval for everything, and a command line you can depend on.

### Added

- **Terminal UI.** A teal gradient banner, a timeline with spinners for the slow steps, a closing tally and a plain mode, for `init`, `update`, `uninstall`, `doctor` and `login`. Plain text is used for `--plain`, a non-empty `NO_COLOR`, `TERM=dumb` and any stream that is not a terminal; `JUBARTEAI_UI`, `FORCE_COLOR` and `JUBARTEAI_BANNER=off` adjust it; glyphs fall back to ASCII where UTF-8 is not available. `--verbose` shows the output of npm and the skills installer.
- **One approval.** `init` shows a single checklist with everything checked, grouped by harness; Enter applies it, Space leaves a row or a whole harness out, `d` shows the exact entries. `update` asks one question (Yes / No / Show the exact changes). The per-harness and per-file prompts are gone.
- **`init --skip-harness <id>`** (repeatable) and **`--show-changes`** on `init`, `update` and `uninstall`.
- **`uninstall`** removes what `init` wrote (hooks, permission rules, the Codex MCP entry and network opt-in, the AGENTS.md section, the binding, the skill) behind one checklist, signs out locally, and prints the command that removes the program. `--keep-login` keeps the saved logins. It refuses inside an agent's shell.
- **Git worktrees share one binding.** A linked worktree without its own `.jubarteai/` uses the main checkout's, hooks name the agent after the `origin` remote, `init` and `link` write the binding to the main checkout (or update the worktree's own, when it has one), and `status` and `doctor` say where it came from (`status --json` gains `binding.inherited_from`).
- **`completion bash|zsh|fish|powershell`** prints a static completion script. It also completes the `--no-` form of a flag whose negated form is the one people type (`update --no-self-update`, `search-knowledge --no-needs-verification`).
- **Did you mean…?** A mistyped command, flag or harness id within edit distance 2 is suggested (exit 2), and snake_case tool names (`search_knowledge`) run their kebab-case command.
- **`STABILITY.md`** states what 1.x keeps stable.

### Changed

- Progress and messages from `init`, `update`, `login`, `link` and `logout` go to stderr; reports (`--help`, `--version`, `status`, `doctor`, `completion`) stay on stdout. `update`'s report moved from stdout to stderr.
- `init` asks whether to share the workspace binding and Codex's project setting before the checklist, and only on your own terminal.
- Windows is part of CI and gates a merge and a release like Linux and macOS: the whole suite, the integration and pseudo-terminal (ConPTY) tests included, runs there.
