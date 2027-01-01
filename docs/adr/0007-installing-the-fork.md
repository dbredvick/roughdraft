# 0007: Installing the Fork and Teaching Agents to Plan in It

## Context

HTML plan review lived only in checkouts of this fork. Using it meant cloning, `pnpm setup` and a command named after a worktree, and no agent knew to plan in HTML. A review tool gets used when it is already installed and the agent reaches for it unasked.

## Decision

### 1. A GitHub release, installed by one script

Every push to the fork's `main` packs the workspace and publishes it as a GitHub release. `install.sh` downloads the latest one and installs it as a global npm package, so `roughdraft` lands wherever Node's own commands are. Running it again updates.

- The package is named `@dbredvick/roughdraft` and marked private. It is never published. With upstream's name, `npm update -g` could replace the fork with upstream's version.
- Its dependencies are inside the tarball. `scripts/pack-fork.mjs` copies them out of the workspace install, so they are the versions in `pnpm-lock.yaml` that the checks ran against. An install needs GitHub, not the npm registry.
- One job builds, tests and packs with read-only access. A second one, which runs none of the repository's code or dependencies, compares checksums and publishes those files. Actions are pinned to commits.
- `build-info.json` records the commit. `roughdraft --version` prints it, and the update check compares it with the latest release. The upstream check, which recommends `npm i -g roughdraft@latest`, would have removed the fork.
- It reports success only after a new login shell has run the command. Where npm's global folder belongs to root, it installs to `~/.local` and adds that to the PATH in `~/.zprofile` or bash's equivalent. If a new shell still can't run it, it fails, says what to add, and leaves the agent skill out.
- If upstream's npm version is there, it is set aside and comes back when the new one doesn't install.
- The installer stops a running server, since that process would keep serving the old version.

Installing straight from git was the alternative. npm can't build a pnpm workspace on install, and it would compile the app on every machine.

### 2. One skill for both agents, and nothing in the user's own instructions

`roughdraft agent-setup --install` writes `packages/skill/SKILL.md` to `~/.claude/skills` and `~/.agents/skills` (which Codex reads). It never edits `CLAUDE.md` or `AGENTS.md`, and it leaves a skill of the same name alone if Roughdraft didn't write it. Its own copies say so in the frontmatter. A link to a file that isn't there is left alone too.

The skill is called `plans-and-options-in-roughdraft` because Codex leaves out every skill's description once a user has a lot of them. The name is then all it has to go on: under a name that only said "plan", Codex answered a request for options in chat.

### 3. A review outlives the command waiting for it

Reviews take minutes to hours, and agents' shell commands get cut off. So:

- The server sends whitespace every 30 seconds while a command waits. Node's `fetch` gives up after five minutes without a response, which used to end every longer review.
- The command prints a line every minute while it waits. Codex has to poll it, and gave up on a silent one after a few minutes.
- A command that goes away stops counting as a waiting agent. Before, the reviewer was told "sent" when nobody had received anything.
- The reviewer can send without an agent waiting. Every review is stored as `saved` and becomes `sent` once the response for that round has gone out to a command that is still connected, so one that dies while receiving it loses nothing.
- The page stays locked until the agent opens the next round, so `roughdraft watch` always returns the submitted review rather than wait for one that can't come. `roughdraft open` returns it too if no command has received it. If the page or a thread has changed since, the agent has already acted on it, so `open` starts the next round as usual.

### 4. Open documents listen over a WebSocket

Each open document kept two event streams going, and browsers allow a site six HTTP/1.1 connections across all its tabs. The third plan someone had open never loaded. Agents that plan in HTML by default leave more tabs open than that, so the app now reads the same streams through a WebSocket, which browsers count separately (`packages/server/src/live-events.ts`). The server accepts one only from its own pages. The HTTP endpoints are unchanged, and the app falls back to them where WebSockets don't get through.

## What This Explicitly Does Not Mean

- Markdown handoffs are not stored. Their comments are in the file, so an agent that missed the event reads it there.
- The fork makes no claim on the `roughdraft` name on npm and sends nothing upstream.
