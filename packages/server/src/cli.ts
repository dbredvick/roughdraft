import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  type RfmDiagnostic,
  validateRoughdraftMarkdown,
} from "@roughdraft/rfm";
import { installAgentSkills } from "./agent-setup.js";
import { withCommandLock } from "./file-lock.js";
import {
  describeVersion,
  INSTALL_COMMAND,
  readBuildInfo,
} from "./build-info.js";
import {
  addHtmlReviewReply,
  formatHtmlFeedbackForTerminal,
  HtmlReviewFileError,
  isHtmlArtifactPath,
  setHtmlReviewThreadStatus,
  updateHtmlReview,
} from "./html-review.js";
import {
  formatMarkdownFeedbackForTerminal,
  replyInMarkdownFile,
  resolveInMarkdownFile,
  withMarkdownFileLock,
} from "./markdown-review.js";
import { MAX_TIMER_MS, type ReviewCompletedEvent } from "./review-events.js";
import { escapeTerminalControls } from "./terminal-text.js";
import {
  ROUGHDRAFT_BIND_HOST,
  ROUGHDRAFT_DEFAULT_PORT,
  ROUGHDRAFT_LOOPBACK_HOSTS,
  ROUGHDRAFT_PUBLIC_HOST,
} from "./network.js";
import { findAvailablePort } from "./ports.js";
import { resolveUpdateStatus, type UpdateStatus } from "./update-status.js";

const ROUGHDRAFT_FLAVORED_MARKDOWN_SPEC_URL =
  "https://roughdraft.md/spec/roughdraft-flavored-markdown.md";
const AGENT_SETUP_PROMPT = `Install Roughdraft for me by running \`${INSTALL_COMMAND}\`, then read the plans-and-options-in-roughdraft skill it adds and use it when I ask for a plan.`;
const STATUS_PATH = "/api/status";
const STATUS_TIMEOUT_MS = 750;
const SERVER_WAIT_ATTEMPTS = 40;
const SERVER_WAIT_DELAY_MS = 150;
const PROCESS_WAIT_ATTEMPTS = 20;
const PROCESS_WAIT_DELAY_MS = 150;
const USAGE_ERROR = 2;
const KNOWN_COMMANDS = [
  "open",
  "start",
  "status",
  "stop",
  "watch",
  "reply",
  "resolve",
  "mcp",
  "doctor",
  "help",
  "agent-setup",
  "criticmarkup",
] as const;

export interface RoughdraftServerState {
  port: number;
  pid: number;
  startedAt: string;
  url: string;
}

interface StatusPayload {
  backend?: string;
  pid?: number;
  projectDir?: string;
  serverRoot?: string;
  port?: number;
}

interface DevFrontendState {
  apiPort: number | null;
  appPort: number;
  mode?: "full-dev" | "preview-web";
  repoRoot: string;
  startedAt: string;
  url: string;
}

interface LiveDevFrontend {
  frontendUrl: string;
  apiUrl: string | null;
}

export interface SpawnedServer {
  pid: number;
}

export interface CliDependencies {
  env: NodeJS.ProcessEnv;
  cwd: string;
  fetchImpl: typeof fetch;
  findAvailablePortImpl: typeof findAvailablePort;
  sleepImpl: (ms: number) => Promise<void>;
  spawnServerProcess: (options: {
    port: number;
    projectDir: string;
  }) => Promise<SpawnedServer> | SpawnedServer;
  isProcessRunning: (pid: number) => boolean;
  isServerProcess: (pid: number) => boolean;
  stopProcess: (pid: number) => Promise<void>;
  openUrl: (url: string) => OpenMode;
  resolveUpdateStatus: () => Promise<UpdateStatus>;
  log: (message: string) => void;
  error: (message: string) => void;
}

type OpenMode =
  | "browser"
  | "chrome-app"
  | "disabled"
  | "existing-window"
  | "none";

interface EnsureRunningResult {
  server: {
    port: number;
    url: string;
    tracked: boolean;
    pid: number | null;
    startedAt: string | null;
  };
  reused: boolean;
  portChanged: boolean;
}

interface ResolvedTargetPath {
  projectDir: string;
  openPath: string;
}

interface ReusableServer {
  port: number;
  url: string;
  tracked: boolean;
  pid: number | null;
  startedAt: string | null;
}

type KnownCommand = (typeof KNOWN_COMMANDS)[number];

interface ParsedGlobalFlags {
  help: boolean;
  json: boolean;
  noColor: boolean;
  version: boolean;
}

interface ParsedCli {
  command: string | null;
  global: ParsedGlobalFlags;
  rest: string[];
}

interface ParsedCommandOptions {
  all: boolean;
  batchWindowSeconds: number;
  help: boolean;
  json: boolean;
  noOpen: boolean;
  noWatch: boolean;
  printUrl: boolean;
  port?: string;
  replay: boolean;
  stateDir?: string;
  stateFile?: string;
  timeoutSeconds?: number;
  watch: boolean;
  positionals: string[];
}

interface ParsedWatchOptions {
  batchWindowSeconds: number;
  help: boolean;
  json: boolean;
  positionals: string[];
  replay: boolean;
  serverUrl?: string;
  stateDir?: string;
  stateFile?: string;
  timeoutSeconds?: number;
}

const currentServerRoot = path.resolve(
  fileURLToPath(new URL("../../..", import.meta.url)),
);
const serverEntryPath = fileURLToPath(new URL("./child.js", import.meta.url));

function readPackageVersion(): string {
  try {
    const packageJsonPath = path.join(currentServerRoot, "package.json");
    const parsed = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {}

  return "0.0.0";
}

function emitJson(log: (message: string) => void, value: unknown) {
  log(JSON.stringify(value, null, 2));
}

function parseGlobalArgs(args: string[]): ParsedCli {
  const global: ParsedGlobalFlags = {
    help: false,
    json: false,
    noColor: false,
    version: false,
  };
  const rest = [...args];
  const commandParts: string[] = [];

  while (rest.length > 0) {
    const arg = rest.shift();
    if (!arg) break;

    if (arg === "--") {
      commandParts.push(...rest);
      break;
    }

    if (arg === "-h" || arg === "--help") {
      global.help = true;
      continue;
    }

    if (arg === "--version") {
      global.version = true;
      continue;
    }

    if (arg === "--json") {
      global.json = true;
      continue;
    }

    if (arg === "--no-color") {
      global.noColor = true;
      continue;
    }

    if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    }

    commandParts.push(arg, ...rest);
    break;
  }

  const [command, ...commandRest] = commandParts;
  return {
    command: command ?? null,
    global,
    rest: commandRest,
  };
}

function takeFlagValue(
  args: string[],
  index: number,
  flag: string,
): { value: string; nextIndex: number } {
  const value = args[index + 1];
  if (!value || value.startsWith("-")) {
    throw new Error(`${flag} requires a value.`);
  }

  return { value, nextIndex: index + 1 };
}

function parseCommandOptions(
  args: string[],
  options: {
    allowAll?: boolean;
    allowOpen?: boolean;
    allowPort?: boolean;
    allowWatch?: boolean;
  },
): ParsedCommandOptions {
  const parsed: ParsedCommandOptions = {
    all: false,
    batchWindowSeconds: 0.25,
    help: false,
    json: false,
    noOpen: false,
    noWatch: false,
    positionals: [],
    printUrl: false,
    replay: false,
    watch: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === "--") {
      parsed.positionals.push(...args.slice(index + 1));
      break;
    }

    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
      continue;
    }

    if (arg === "--json") {
      parsed.json = true;
      continue;
    }

    if (arg === "--all") {
      if (!options.allowAll) throw new Error(`Unknown flag: ${arg}`);
      parsed.all = true;
      continue;
    }

    if (arg === "--no-open") {
      if (!options.allowOpen) throw new Error(`Unknown flag: ${arg}`);
      parsed.noOpen = true;
      continue;
    }

    if (arg === "--print-url") {
      if (!options.allowOpen) throw new Error(`Unknown flag: ${arg}`);
      parsed.printUrl = true;
      parsed.noOpen = true;
      continue;
    }

    if (arg === "--watch") {
      if (!options.allowWatch) throw new Error(`Unknown flag: ${arg}`);
      parsed.watch = true;
      continue;
    }

    if (arg === "--no-watch") {
      if (!options.allowWatch) throw new Error(`Unknown flag: ${arg}`);
      parsed.noWatch = true;
      continue;
    }

    if (arg === "--replay") {
      if (!options.allowWatch) throw new Error(`Unknown flag: ${arg}`);
      parsed.replay = true;
      continue;
    }

    if (arg === "--timeout") {
      if (!options.allowWatch) throw new Error(`Unknown flag: ${arg}`);
      const next = takeFlagValue(args, index, arg);
      parsed.timeoutSeconds = parsePositiveNumber(next.value, arg);
      index = next.nextIndex;
      continue;
    }

    if (arg.startsWith("--timeout=")) {
      if (!options.allowWatch) throw new Error(`Unknown flag: --timeout`);
      parsed.timeoutSeconds = parsePositiveNumber(
        arg.slice("--timeout=".length),
        "--timeout",
      );
      continue;
    }

    if (arg === "--batch-window") {
      if (!options.allowWatch) throw new Error(`Unknown flag: ${arg}`);
      const next = takeFlagValue(args, index, arg);
      parsed.batchWindowSeconds = parsePositiveNumber(next.value, arg);
      index = next.nextIndex;
      continue;
    }

    if (arg.startsWith("--batch-window=")) {
      if (!options.allowWatch) throw new Error(`Unknown flag: --batch-window`);
      parsed.batchWindowSeconds = parsePositiveNumber(
        arg.slice("--batch-window=".length),
        "--batch-window",
      );
      continue;
    }

    if (arg === "--port") {
      if (!options.allowPort) throw new Error(`Unknown flag: ${arg}`);
      const next = takeFlagValue(args, index, arg);
      parsed.port = next.value;
      index = next.nextIndex;
      continue;
    }

    if (arg.startsWith("--port=")) {
      if (!options.allowPort) throw new Error(`Unknown flag: --port`);
      parsed.port = arg.slice("--port=".length);
      continue;
    }

    if (arg === "--state-file") {
      const next = takeFlagValue(args, index, arg);
      parsed.stateFile = next.value;
      index = next.nextIndex;
      continue;
    }

    if (arg.startsWith("--state-file=")) {
      parsed.stateFile = arg.slice("--state-file=".length);
      continue;
    }

    if (arg === "--state-dir") {
      const next = takeFlagValue(args, index, arg);
      parsed.stateDir = next.value;
      index = next.nextIndex;
      continue;
    }

    if (arg.startsWith("--state-dir=")) {
      parsed.stateDir = arg.slice("--state-dir=".length);
      continue;
    }

    if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    }

    parsed.positionals.push(arg);
  }

  return parsed;
}

function applyCliEnvOverrides(
  deps: CliDependencies,
  options: ParsedCommandOptions,
): CliDependencies {
  return {
    ...deps,
    env: {
      ...deps.env,
      ...(options.port ? { ROUGHDRAFT_PORT: options.port } : {}),
      ...(options.stateDir ? { ROUGHDRAFT_STATE_DIR: options.stateDir } : {}),
      ...(options.stateFile
        ? { ROUGHDRAFT_STATE_FILE: options.stateFile }
        : {}),
    },
  };
}

function parseWatchOptions(args: string[]): ParsedWatchOptions {
  const parsed: ParsedWatchOptions = {
    batchWindowSeconds: 0.25,
    help: false,
    json: false,
    positionals: [],
    replay: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === "--") {
      parsed.positionals.push(...args.slice(index + 1));
      break;
    }

    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
      continue;
    }

    if (arg === "--json") {
      parsed.json = true;
      continue;
    }

    if (arg === "--replay") {
      parsed.replay = true;
      continue;
    }

    if (arg === "--timeout") {
      const next = takeFlagValue(args, index, arg);
      parsed.timeoutSeconds = parsePositiveNumber(next.value, arg);
      index = next.nextIndex;
      continue;
    }

    if (arg.startsWith("--timeout=")) {
      parsed.timeoutSeconds = parsePositiveNumber(
        arg.slice("--timeout=".length),
        "--timeout",
      );
      continue;
    }

    if (arg === "--batch-window") {
      const next = takeFlagValue(args, index, arg);
      parsed.batchWindowSeconds = parsePositiveNumber(next.value, arg);
      index = next.nextIndex;
      continue;
    }

    if (arg.startsWith("--batch-window=")) {
      parsed.batchWindowSeconds = parsePositiveNumber(
        arg.slice("--batch-window=".length),
        "--batch-window",
      );
      continue;
    }

    if (arg === "--state-file") {
      const next = takeFlagValue(args, index, arg);
      parsed.stateFile = next.value;
      index = next.nextIndex;
      continue;
    }

    if (arg.startsWith("--state-file=")) {
      parsed.stateFile = arg.slice("--state-file=".length);
      continue;
    }

    if (arg === "--state-dir") {
      const next = takeFlagValue(args, index, arg);
      parsed.stateDir = next.value;
      index = next.nextIndex;
      continue;
    }

    if (arg.startsWith("--state-dir=")) {
      parsed.stateDir = arg.slice("--state-dir=".length);
      continue;
    }

    if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    }

    parsed.positionals.push(arg);
  }

  return parsed;
}

function parsePositiveNumber(value: string, flag: string): number {
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${flag} must be a positive number.`);
  }
  return parsed;
}

function applyWatchEnvOverrides(
  deps: CliDependencies,
  options: ParsedWatchOptions,
): CliDependencies {
  return {
    ...deps,
    env: {
      ...deps.env,
      ...(options.stateDir ? { ROUGHDRAFT_STATE_DIR: options.stateDir } : {}),
      ...(options.stateFile
        ? { ROUGHDRAFT_STATE_FILE: options.stateFile }
        : {}),
    },
  };
}

function isKnownCommand(value: string): value is KnownCommand {
  return (KNOWN_COMMANDS as readonly string[]).includes(value);
}

function isPathLikeInput(value: string): boolean {
  return (
    isReviewableFilePath(value) ||
    value.startsWith(".") ||
    value.startsWith("/") ||
    value.startsWith("~") ||
    /^[a-zA-Z]:[\\/]/.test(value) ||
    value.includes("/") ||
    value.includes("\\")
  );
}

function levenshteinDistance(a: string, b: string): number {
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  const current = Array.from({ length: b.length + 1 }, () => 0);

  for (let aIndex = 1; aIndex <= a.length; aIndex += 1) {
    current[0] = aIndex;
    for (let bIndex = 1; bIndex <= b.length; bIndex += 1) {
      current[bIndex] = Math.min(
        previous[bIndex] + 1,
        current[bIndex - 1] + 1,
        previous[bIndex - 1] + (a[aIndex - 1] === b[bIndex - 1] ? 0 : 1),
      );
    }
    previous.splice(0, previous.length, ...current);
  }

  return previous[b.length] ?? 0;
}

function suggestCommand(command: string): string | null {
  const suggestion = KNOWN_COMMANDS.map((candidate) => ({
    candidate,
    distance: levenshteinDistance(command, candidate),
  })).sort((left, right) => left.distance - right.distance)[0];

  return suggestion && suggestion.distance <= 3 ? suggestion.candidate : null;
}

type SpawnSyncCommand = typeof spawnSync;
type OpenDetachedCommand = typeof openDetached;

function hasChromeAppMode(
  platform: NodeJS.Platform = process.platform,
  spawnSyncCommand: SpawnSyncCommand = spawnSync,
) {
  if (platform !== "darwin") return false;
  return (
    spawnSyncCommand("open", ["-Ra", "Google Chrome"], {
      stdio: "ignore",
    }).status === 0
  );
}

function openDetached(command: string, args: string[]) {
  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
}

function resolveDefaultBrowserBundleId(
  platform: NodeJS.Platform = process.platform,
  spawnSyncCommand: SpawnSyncCommand = spawnSync,
): string | null {
  if (platform !== "darwin") return null;

  const result = spawnSyncCommand(
    "plutil",
    [
      "-extract",
      "LSHandlers",
      "json",
      "-o",
      "-",
      path.join(
        os.homedir(),
        "Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist",
      ),
    ],
    {
      encoding: "utf8",
      windowsHide: true,
    },
  );

  if (result.status !== 0) return null;

  try {
    const handlers = JSON.parse(result.stdout) as Array<{
      LSHandlerRoleAll?: string;
      LSHandlerURLScheme?: string;
    }>;
    return (
      handlers
        .find((handler) => handler.LSHandlerURLScheme === "http")
        ?.LSHandlerRoleAll?.trim()
        .toLowerCase() ?? null
    );
  } catch {
    return null;
  }
}

function isChromeBundleId(bundleId: string | null): boolean {
  return bundleId === "com.google.chrome";
}

export function createDefaultOpenUrl({
  env = process.env,
  platform = process.platform,
  spawnSyncCommand = spawnSync,
  openDetachedCommand = openDetached,
}: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  spawnSyncCommand?: SpawnSyncCommand;
  openDetachedCommand?: OpenDetachedCommand;
} = {}): (url: string) => OpenMode {
  return (url: string) => {
    if (env.ROUGHDRAFT_NO_OPEN === "1") {
      return "disabled";
    }

    if (
      isChromeBundleId(
        resolveDefaultBrowserBundleId(platform, spawnSyncCommand),
      )
    ) {
      if (hasChromeAppMode(platform, spawnSyncCommand)) {
        openDetachedCommand("open", [
          "-na",
          "Google Chrome",
          "--args",
          `--app=${url}`,
        ]);
        return "chrome-app";
      }
    }

    if (platform === "darwin") {
      openDetachedCommand("open", [url]);
      return "browser";
    }

    if (platform === "linux") {
      openDetachedCommand("xdg-open", [url]);
      return "browser";
    }

    if (platform === "win32") {
      openDetachedCommand("cmd", ["/c", "start", "", url]);
      return "browser";
    }

    return "none";
  };
}

function defaultOpenUrl(url: string): OpenMode {
  return createDefaultOpenUrl()(url);
}

function defaultIsProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

/** Recognizes a server that is too busy to answer by the file it runs. */
function defaultIsServerProcess(pid: number): boolean {
  const { stdout } = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
    encoding: "utf8",
  });
  return stdout?.includes(serverEntryPath) ?? false;
}

async function defaultStopProcess(pid: number): Promise<void> {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }

  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH") {
      throw error;
    }
    return;
  }

  for (let attempt = 0; attempt < PROCESS_WAIT_ATTEMPTS; attempt += 1) {
    if (!defaultIsProcessRunning(pid)) {
      return;
    }
    await sleep(PROCESS_WAIT_DELAY_MS);
  }

  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH") {
      throw error;
    }
  }
}

function defaultSpawnServerProcess(options: {
  port: number;
  projectDir: string;
}): SpawnedServer {
  const child = spawn(
    process.execPath,
    [
      serverEntryPath,
      "--port",
      String(options.port),
      "--project-dir",
      options.projectDir,
    ],
    {
      cwd: options.projectDir,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: process.env,
    },
  );

  child.unref();

  if (!child.pid) {
    throw new Error("Failed to start Roughdraft in the background.");
  }

  return { pid: child.pid };
}

export function createCliDependencies(
  overrides: Partial<CliDependencies> = {},
): CliDependencies {
  const fetchImpl = overrides.fetchImpl ?? fetch;

  return {
    env: overrides.env ?? process.env,
    cwd: overrides.cwd ?? process.cwd(),
    fetchImpl,
    findAvailablePortImpl: overrides.findAvailablePortImpl ?? findAvailablePort,
    sleepImpl: overrides.sleepImpl ?? ((ms) => sleep(ms)),
    spawnServerProcess:
      overrides.spawnServerProcess ?? defaultSpawnServerProcess,
    isProcessRunning: overrides.isProcessRunning ?? defaultIsProcessRunning,
    isServerProcess: overrides.isServerProcess ?? defaultIsServerProcess,
    stopProcess: overrides.stopProcess ?? defaultStopProcess,
    openUrl: overrides.openUrl ?? defaultOpenUrl,
    resolveUpdateStatus:
      overrides.resolveUpdateStatus ??
      (() => resolveUpdateStatus({ fetchImpl })),
    log: overrides.log ?? ((message) => console.log(message)),
    error: overrides.error ?? ((message) => console.error(message)),
  };
}

async function printUpdateNoticeIfAvailable(deps: CliDependencies) {
  try {
    const updateStatus = await deps.resolveUpdateStatus();
    if (!updateStatus.updateAvailable) return;

    deps.log(
      `Roughdraft update available: ${updateStatus.currentVersion} -> ${updateStatus.latestVersion}. Run \`${updateStatus.updateCommand}\` to update.`,
    );
  } catch {}
}

function printHelp(log: (message: string) => void) {
  log(
    "Roughdraft lets you review local Markdown and HTML files with your AI agent.",
  );
  log("");
  log("Usage:");
  log("  roughdraft [flags] <command> [args]");
  log("  roughdraft <path>");
  log("");
  log("Commands:");
  log(
    "  open <path>        Open a Markdown or HTML file and wait for the review to finish",
  );
  log("  start              Start or reuse the background server");
  log("  status             Show server status");
  log("  stop               Stop the managed background server");
  log("  watch <path>       Wait for a Done Reviewing event");
  log("  reply <path> <id> <message>  Reply to a comment");
  log("  resolve <path> <id>          Resolve a comment");
  log("  mcp                Start the experimental stdio MCP server");
  log("  doctor [path]      Diagnose setup or validate Markdown");
  log("  help agent         Print the agent setup prompt");
  log("  help criticmarkup  Show CriticMarkup examples");
  log("  help html          Explain HTML review and feedback");
  log("  help plan          How to write a plan as an HTML artifact");
  log(
    "  agent-setup        Print the setup prompt, or --install the planning skill",
  );
  log("  criticmarkup       Show CriticMarkup examples");
  log("");
  log("Flags:");
  log("  -h, --help         Show help");
  log("  --version          Print version");
  log("  --json             Print JSON for supported commands");
  log("  --no-color         Disable color");
  log("");
  log("Examples:");
  log("  roughdraft open ./draft.md");
  log("  roughdraft open ./draft.md --print-url");
  log("  roughdraft open ./draft.md --json");
  log("  roughdraft open ./draft.md --no-watch");
  log("  roughdraft open ./report.html");
  log("  roughdraft watch ./draft.md --json");
  log("  roughdraft status --json");
  log("");
  log(
    "Agent setup: `roughdraft agent-setup --install` teaches Claude Code and Codex to plan here.",
  );
}

function printCommandHelp(
  command: KnownCommand,
  log: (message: string) => void,
) {
  if (command === "open") {
    log("Usage:");
    log(
      "  roughdraft open <path> [--no-open] [--no-watch] [--print-url] [--port <port>]",
    );
    log("");
    log(
      "Opens one Markdown or HTML file, waits for the review to finish, then prints the open feedback. Starts Roughdraft if needed.",
    );
    log(
      "In HTML, you can pin comments to parts of the page. See `roughdraft help html`.",
    );
    log("");
    log("Flags:");
    log(
      "  --no-open            Start/reuse the server without opening a browser",
    );
    log(
      "  --print-url          Print only the document URL and do not open it",
    );
    log("  --no-watch           Open the file without waiting");
    log("  --timeout <seconds>  Maximum watch time; omitted means no timeout");
    log("  --replay             Allow watch to return retained older events");
    log("  --json               Print machine-readable output");
    log("  --port <port>        Preferred server port");
    log("  --state-file <path>  Server state file");
    log("  --state-dir <dir>    Directory containing server.json");
    log("");
    log("Environment variables:");
    log(
      "  ROUGHDRAFT_HOST       Route open through a hosted Roughdraft instance",
    );
    log("                        (remote mode). The CLI registers a session,");
    log("                        opens an SSE channel, and writes save events");
    log("                        back to disk.");
    log(
      "  ROUGHDRAFT_TOKEN      Bearer token sent on remote-document requests.",
    );
    log("                        Required when the hosted server binds to a");
    log("                        non-loopback host. Must match the value the");
    log("                        hosted server was started with.");
    log("  ROUGHDRAFT_NO_OPEN    Set to 1 to suppress browser launch.");
    log("  ROUGHDRAFT_BIND_HOST  Comma-separated bind hosts for the hosted");
    log(
      "                        server (default: loopback). Set to 0.0.0.0 or",
    );
    log("                        a Tailscale interface to expose remotely.");
    log("                        Requires ROUGHDRAFT_TOKEN.");
    return;
  }

  if (command === "start") {
    log("Usage:");
    log("  roughdraft start [--port <port>] [--json]");
    log("");
    log("Starts or reuses the background Roughdraft server.");
    log("");
    log("Flags:");
    log("  --json               Print machine-readable output");
    log("  --port <port>        Preferred server port");
    log("  --state-file <path>  Server state file");
    log("  --state-dir <dir>    Directory containing server.json");
    return;
  }

  if (command === "status") {
    log("Usage:");
    log("  roughdraft status [--json]");
    log("");
    log("Shows whether Roughdraft is running.");
    log("");
    log("Flags:");
    log("  --json               Print machine-readable output");
    log("  --state-file <path>  Server state file");
    log("  --state-dir <dir>    Directory containing server.json");
    return;
  }

  if (command === "stop") {
    log("Usage:");
    log("  roughdraft stop [--all]");
    log("");
    log("Stops the managed background Roughdraft server.");
    log("");
    log("Flags:");
    log(
      "  --all                Also stop a confidently detected unmanaged server",
    );
    log("  --state-file <path>  Server state file");
    log("  --state-dir <dir>    Directory containing server.json");
    return;
  }

  if (command === "watch") {
    log("Usage:");
    log("  roughdraft watch <path> [--json] [--timeout <seconds>]");
    log("");
    log(
      "Waits for the reviewer to finish a Markdown or HTML review, then prints the open feedback.",
    );
    log("");
    log("Flags:");
    log("  --json                    Print machine-readable output");
    log(
      "  --timeout <seconds>       Maximum wait time; omitted means no timeout",
    );
    log(
      "  --batch-window <seconds>  Small event batching window, default 0.25",
    );
    log(
      "  --replay                  Return retained older events if available",
    );
    log("  --state-file <path>       Server state file");
    log("  --state-dir <dir>         Directory containing server.json");
    return;
  }

  if (command === "reply" || command === "resolve") {
    log("Usage:");
    log("  roughdraft reply <file> <comment-id> <message> [--by <name>]");
    log(
      "  roughdraft resolve <file> <comment-id> [--summary <text>] [--by <name>]",
    );
    log("");
    log(
      "Reply to or resolve a comment thread in a Markdown or HTML file. If the",
    );
    log("file is open in Roughdraft, the reviewer sees it straight away.");
    log("");
    log("Examples:");
    log(
      '  roughdraft reply plan.md c1 "Moved the launch to Friday." --by Claude',
    );
    log('  roughdraft resolve plan.md c1 --summary "Launch is now Friday"');
    log("");
    log("Markdown:");
    log("  Both write to the .md file and leave the document's text alone.");
    log("  They work on suggested changes (s1) and on overall comments, which");
    log("  exist only in the YAML at the end of the file. Reply before you");
    log("  resolve: a resolved thread takes no replies until it's reopened.");
    log("");
    log("HTML:");
    log(
      "  Both write to the review file beside it (file.html.roughdraft.json).",
    );
    log("");
    log("Flags:");
    log(
      "  --by <name>          Who is writing, e.g. Claude or Codex (default AI)",
    );
    log(
      "  --summary <text>     One line on what changed, shown with the resolution",
    );
    log(
      "                       (Markdown keeps this, but not who resolved it)",
    );
    log("  --json               Print machine-readable output");
    return;
  }

  if (command === "mcp") {
    log("Usage:");
    log("  roughdraft mcp");
    log("");
    log("Starts Roughdraft's experimental stdio MCP server.");
    return;
  }

  if (command === "doctor") {
    log("Usage:");
    log("  roughdraft doctor [path] [--json]");
    log("");
    log(
      "Diagnoses local Roughdraft setup and server state, or validates one Markdown file.",
    );
    log("");
    log("Flags:");
    log("  --json               Print machine-readable output");
    log("  --state-file <path>  Server state file");
    log("  --state-dir <dir>    Directory containing server.json");
    return;
  }

  if (command === "help") {
    printHelp(log);
    return;
  }

  if (command === "agent-setup") {
    printAgentHelp(log);
    return;
  }

  printCriticMarkupHelp(log);
}

function printAgentHelp(log: (message: string) => void) {
  log("To set up your coding agent, paste this into it:");
  log("");
  log(AGENT_SETUP_PROMPT);
  log("");
  log(
    "Already installed? `roughdraft agent-setup --install` adds the planning skill",
  );
  log(
    "for Claude Code and Codex. It doesn't edit your CLAUDE.md or AGENTS.md.",
  );
}

function printHtmlArtifactHelp(log: (message: string) => void) {
  log("HTML artifacts:");
  log("  roughdraft open /absolute/path/to/report.html");
  log("");
  log("  Roughdraft renders the page with its CSS and scripts in a sandboxed");
  log(
    "  frame. Choose Comment or press C, then click where to leave a pin, or",
  );
  log("  drag across the words a comment is about. Selecting words outside");
  log("  comment mode offers a Comment button too.");
  log("  Writing a plan? Run `roughdraft help plan` first.");
  log("");
  log("Where the comments live:");
  log("  report.html.roughdraft.json, next to the artifact. Roughdraft never");
  log("  edits the .html file, so you can rewrite the artifact freely.");
  log("");
  log("When the review is complete:");
  log(
    "  Click Send review (or Approve if you have no open comments) to finish.",
  );
  log("  The waiting `roughdraft open` command prints the open threads.");
  log('    c1  <h3> "Stream it from the server"');
  log("        id: option-server");
  log("        selector: #option-server > h3");
  log("        seen at: 390px wide");
  log("        user: What happens when the stream is cut off halfway?");
  log("  A comment on selected words leads with the words, then the element:");
  log('    c2  "stream it as rows come back"');
  log('        in: <p> "Build the file on the server and stream it as rows…"');
  log("        id: option-server");
  log("  With --json, find `review.completed` in `events`. Its `feedback`");
  log("  lists open threads. Each `element` has these fields.");
  log("  { id, selector, tag, text, html, rect, viewport, point, quote? }");
  log("  `element` is null for a comment on the whole page.");
  log(
    "  `quote` is present when the reviewer selected words: { exact, prefix,",
  );
  log("  suffix, start }. `exact` is what the comment is about (whitespace");
  log(
    "  collapsed), inside `element`; prefix and suffix are the text around it.",
  );
  log("  `id` is the id the comment holds on to: the element's own, or its");
  log("  nearest ancestor's. It is missing when nothing near had an id; give");
  log("  that part an id in your next version.");
  log(
    "  Use `viewport.width` to see the page at the same width as the reviewer.",
  );
  log("");
  log("Acting on a comment:");
  log(
    "  Find the element by id (or selector), check it against tag/text/html,",
  );
  log("  change the artifact, then answer the thread:");
  log(
    '    roughdraft reply  plan.html c1 "Added a resume step to the route." --by Claude',
  );
  log(
    '    roughdraft resolve plan.html c1 --summary "Added resume" --by Claude',
  );
  log(
    "  The MCP tools roughdraft_reply_to_comment and roughdraft_mark_resolved",
  );
  log("  do the same. To edit the sidecar by hand instead, add");
  log("  { id, body, by, at } to the thread's `replies`, or set");
  log('  "status": "resolved". Reply ids look like r1, r2: use one above');
  log("  `lastIds.reply` and every reply id already in the file.");
  log("");
  log("How comments follow a rewrite:");
  log("  A comment holds on to its id for as long as the page has exactly one");
  log(
    "  element with that id, however much you rewrote it. If the part inside",
  );
  log(
    "  it that was clicked changed, the pin moves to the element with the id.",
  );
  log(
    "  If the id is gone, the comment detaches; it never jumps to a look-alike.",
  );
  log("  Comments without an id are matched by their saved markup, which a");
  log("  rewrite of that element breaks. Either way the thread stays in the");
  log("  review file and in the comment list.");
  log("  A quote is looked for only inside its element (or the element with");
  log(
    "  its id). If the words are still there, they stay highlighted, even if",
  );
  log("  you changed the text around them; if you rewrote them, the pin moves");
  log("  to that element and the reviewer is told the words were rewritten.");
}

const EXAMPLE_PLAN_FILE = "example-plan.html";

function examplePlanPath(): string | null {
  for (const directory of ["packages/app/dist", "packages/app/public"]) {
    const candidate = path.join(
      currentServerRoot,
      directory,
      EXAMPLE_PLAN_FILE,
    );
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * How an agent writes a plan as an HTML artifact for review. The reasons are
 * spelled out so an agent can use judgment on a plan that looks nothing like
 * the example.
 */
function printPlanHelp(log: (message: string) => void) {
  for (const line of PLAN_GUIDE.split("\n")) log(line);
  const example = examplePlanPath();
  if (!example) return;
  log("");
  log(`Example plan (${example}):`);
  log("");
  for (const line of fs.readFileSync(example, "utf8").trimEnd().split("\n")) {
    log(line);
  }
}

const PLAN_GUIDE = `Writing a plan as an HTML artifact

When the user asks for a plan, write it as one self-contained .html file and
open it in Roughdraft. If they ask for Markdown, or point you at a .md file,
write Markdown and review it the usual way instead.

HTML lets a plan carry what Markdown can't: options side by side, a table that
reads like a table, a diagram, a mockup, a chart. Use those where they make
the plan clearer, not as decoration.

Write a document, not an app
  The user reads the plan top to bottom and comments on what they read.
  Use real prose under real headings, and lead with a short summary of what
  you propose and why. Don't hide content behind tabs, accordions or
  navigation: anything they can't see, they can't comment on.

One file, nothing fetched
  Put CSS and any script inside the file and draw diagrams as inline <svg>.
  Roughdraft shows the page in a sandbox that can't load sibling modules,
  local fonts or fetched data, and external links break offline.
  Images beside the file do work, but inline SVG travels with the plan.

Readable on a laptop and a phone
  The user can switch the frame to desktop, tablet and phone widths. Keep a
  readable line length, let wide tables scroll inside a wrapper, and let
  side-by-side options stack on a narrow screen.

A stable id on everything you may revise
  Put an id on every section, list item, table row, figure and option.
  Comments hold on to ids: a comment made on or inside an element with an
  id stays with that id through your rewrites, even if you change every word.
  - Keep the id when you rewrite the thing it names.
  - Give new things new ids. Short, descriptive ids (option-sse,
    risk-timeouts, step-3) are easiest to keep straight across rounds.
  - When something is gone, its id goes with it. Never reuse an id for
    something else: a comment about the old thing would land on the new one.
  - An id around the whole page (<main id="plan">) is fine, but it doesn't
    name a part, so comments don't hold on to it.
  Ids are also how Roughdraft shows the user which parts you changed, added,
  moved or removed since their last review. Without them, every round looks
  the same.

Open it and wait
  roughdraft open /absolute/path/to/plan.html
  The command exits when the user presses Send review or Approve, and prints
  their comments. That can take an hour, so run it in a way that outlives
  your usual command timeout. In Claude Code, use run_in_background with a
  timeout of 7200000 and end your turn; you are woken when it exits. In
  Codex, keep waiting on the same session.
  If the wait is cut off, roughdraft watch <file> picks it up again, and
  returns straight away if the user finished in the meantime.

Answer every thread, then open it again
  When the review comes back, read every open comment. A comment that
  starts with quoted words is about exactly those words, inside the part
  named on its in: line. Then:
  - Revise the plan where comments ask for it, keeping existing ids.
  - Reply to every thread, saying what you changed or answering the
    question: roughdraft reply <file> <id> "<message>" --by <your name>.
  - Resolve the threads you fully handled:
    roughdraft resolve <file> <id> --summary "<what changed>" --by <your name>.
  - Leave a thread open, with a reply, when you disagree, need a decision,
    or only answered a question the user may want to follow up on.
  - Open the file again and wait.
  When the user comes back, Roughdraft shows which threads you replied to,
  resolved or left alone, and which parts of the page changed. A thread with
  no reply reads as ignored. If a comment was printed with "no id here or
  around it", give that part an id in this version.

  Stop when the review comes back with no open comments.`;

function printCriticMarkupHelp(log: (message: string) => void) {
  log("CriticMarkup reference:");
  log("  {>>comment<<}       Comment");
  log("  {++new text++}      Insertion");
  log("  {--old text--}      Deletion");
  log("  {~~old~>new~~}      Substitution");
  log("  {==text==}          Highlight");
  log("");
  log("Examples:");
  log("  The intro {~~is vague~>needs a tighter claim~~}.");
  log("  Add {>>one concrete example here<<} before the conclusion.");
  log("");
  log("When adding new review feedback:");
  log(
    "  Prefer compact references like {>>Comment<<}{#c1} with metadata in final YAML endmatter.",
  );
  log(
    "  Use `c1`, `c2`, etc. for comment ids and `s1`, `s2`, etc. for suggested-change ids.",
  );
  log(
    "  Set `by` to your agent or author label and `at` to the current ISO timestamp.",
  );
  log(
    "  Write a line break in a comment as &NewLine;: {>>First point.&NewLine;&NewLine;Second point.<<}",
  );
  log("");
  log("Anchored comment with id:");
  log("  Review {==this sentence==}{>>Needs a source<<}{#c1}.");
  log("  ---");
  log("  comments:");
  log("    c1:");
  log("      by: AI");
  log('      at: "2026-04-28T12:00:00.000Z"');
  log("");
  log("Comments that overlap:");
  log("  {==Use one ==}{>>Why?<<}{#c1}{==two==}{#c1}{>>Which two?<<}{#c2}");
  log("  `{#c1}` right after a highlight continues comment c1, so c1 is about");
  log("  `Use one two`. Each comment is written once. Highlights don't nest.");
  log("");
  log("Suggested changes with ids:");
  log("  Add {++one concrete example++}{#s1}.");
  log("  Replace {~~vague phrasing~>specific wording~~}{#s2}.");
  log("  ---");
  log("  suggestions:");
  log("    s1:");
  log("      by: AI");
  log('      at: "2026-04-28T12:10:00.000Z"');
  log("    s2:");
  log("      by: AI");
  log('      at: "2026-04-28T12:11:00.000Z"');
  log("");
  log("Reply to an existing comment:");
  log('  roughdraft reply plan.md c1 "Added a source." --by Claude');
  log('  roughdraft resolve plan.md c1 --summary "Source added"');
  log("  Works for overall comments too. By hand, store a reply in");
  log("  `comments.<id>.body` with `re: <parent-id>`.");
  log("");
  log("Reply guidance:");
  log(
    "  Existing inline attribute metadata is still accepted for compatibility.",
  );
  log(
    "  Comment ids are document-local and usually look like `c1`, `c2`, `c3`.",
  );
  log("");
  log("An edit across several paragraphs, list items or table cells:");
  log("  Each part has its own id, and later parts name the first in `with`.");
  log("  Apply all the parts, or none of them:");
  log('    One {--two.--}{id="s1" by="user" at="2026-04-28T12:00:00.000Z"}');
  log("");
  log(
    '    {--Three--}{id="s2" by="user" at="2026-04-28T12:00:00.000Z" with="s1"} four.',
  );
  log("");
  log("Code blocks:");
  log(
    "  Treat CriticMarkup inside fenced code blocks as literal example text.",
  );
  log(
    "  A comment on code sits below the block and quotes the code it's about:",
  );
  log(
    '    {>>Why five?<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z" quote="limit = 5"}',
  );
  log(
    '  `occurrence="2"` points to the second match of the quote in the block.',
  );
  log("");
  log("Full spec:");
  log(`  ${ROUGHDRAFT_FLAVORED_MARKDOWN_SPEC_URL}`);
}

function parsePort(value: string | undefined): number {
  const parsed = Number.parseInt(value || "", 10);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : ROUGHDRAFT_DEFAULT_PORT;
}

function getPreferredPort(env: NodeJS.ProcessEnv): number {
  return parsePort(env.ROUGHDRAFT_PORT || env.PORT);
}

function buildPublicBaseUrl(port: number): string {
  return `http://${ROUGHDRAFT_PUBLIC_HOST}:${port}`;
}

function getDevFrontendStateFilePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicitFile = env.ROUGHDRAFT_DEV_FRONTEND_STATE_FILE?.trim();
  if (explicitFile) {
    return path.resolve(explicitFile);
  }

  return path.join(currentServerRoot, ".context", "dev-frontend.json");
}

function buildLoopbackUrl(host: string, port: number, pathname = "/"): URL {
  const baseHost = host.includes(":") ? `[${host}]` : host;
  return new URL(`http://${baseHost}:${port}${pathname}`);
}

function buildTargetUrl(baseUrl: string, openPath: string): string {
  const url = new URL(baseUrl);

  url.pathname = "/";
  url.searchParams.set("path", openPath);
  return url.toString();
}

interface SseEvent {
  event: string;
  data: string;
}

interface ParsedSseChunk {
  events: SseEvent[];
  remainder: string;
}

function parseSseEvents(buffer: string): ParsedSseChunk {
  // Normalize CRLF to LF up front so the rest of the parser can treat \n
  // as the only line terminator. SSE allows \r\n; some proxies rewrite it.
  const normalized = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const events: SseEvent[] = [];
  let cursor = 0;
  while (true) {
    const blank = normalized.indexOf("\n\n", cursor);
    if (blank === -1) break;
    const block = normalized.slice(cursor, blank);
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event: ")) {
        eventName = line.slice(7).trim();
      } else if (line.startsWith("data: ")) {
        dataLines.push(line.slice(6));
      }
    }
    if (dataLines.length > 0) {
      events.push({ event: eventName, data: dataLines.join("\n") });
    }
    cursor = blank + 2;
  }
  return { events, remainder: normalized.slice(cursor) };
}

function atomicWriteFile(targetPath: string, content: string): void {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  withMarkdownFileLock(targetPath, () => {
    fs.writeFileSync(tmpPath, content);
    fs.renameSync(tmpPath, targetPath);
  });
}

function appendTokenToViewerUrl(viewerUrl: string, token: string): string {
  if (token.length === 0) return viewerUrl;
  try {
    const parsed = new URL(viewerUrl);
    parsed.searchParams.set("token", token);
    return parsed.toString();
  } catch {
    // Fall back to a simple suffix if the URL is malformed; the browser will
    // reject it the same way it would have without the token.
    const separator = viewerUrl.includes("?") ? "&" : "?";
    return `${viewerUrl}${separator}token=${encodeURIComponent(token)}`;
  }
}

interface RemoteOpenOptions {
  host: string;
  openPath: string;
  noOpen: boolean;
  printUrl: boolean;
  json: boolean;
}

async function runRemoteOpen(
  deps: CliDependencies,
  options: RemoteOpenOptions,
): Promise<number> {
  const baseUrl = options.host.replace(/\/$/, "");
  const remoteToken =
    typeof deps.env.ROUGHDRAFT_TOKEN === "string"
      ? deps.env.ROUGHDRAFT_TOKEN.trim()
      : "";
  const authHeaders: Record<string, string> =
    remoteToken.length > 0 ? { Authorization: `Bearer ${remoteToken}` } : {};

  let content: string;
  try {
    content = await fs.promises.readFile(options.openPath, "utf-8");
  } catch (error) {
    deps.error(
      error instanceof Error
        ? error.message
        : `Could not read ${options.openPath}`,
    );
    return 1;
  }

  const sessionId = crypto.randomUUID();

  const REGISTER_TIMEOUT_MS = 10_000;
  let registerResponse: Response;
  try {
    registerResponse = await deps.fetchImpl(`${baseUrl}/api/remote-document`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders },
      body: JSON.stringify({
        sessionId,
        originPath: options.openPath,
        content,
      }),
      signal: AbortSignal.timeout(REGISTER_TIMEOUT_MS),
    });
  } catch (error) {
    deps.error(
      `Could not register remote session at ${baseUrl}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return 1;
  }

  if (!registerResponse.ok) {
    if (registerResponse.status === 401) {
      deps.error(
        `Remote host rejected the session register (HTTP 401). Set ROUGHDRAFT_TOKEN to the token configured on the host before retrying.`,
      );
    } else {
      deps.error(
        `Remote host rejected the session register (HTTP ${registerResponse.status}).`,
      );
    }
    return 1;
  }

  const registerPayload = (await registerResponse.json()) as {
    id?: string;
    version?: string;
    viewerUrl?: string;
  };

  // The browser viewer must include the same token so its fetches and
  // EventSource connection authenticate. The server's viewerUrl response field
  // is unaware of the token (it doesn't see secrets in plaintext over the wire
  // unless we add them); the CLI knows the token and can append it.
  const baseViewer =
    typeof registerPayload.viewerUrl === "string"
      ? registerPayload.viewerUrl
      : `${baseUrl}/?session=${encodeURIComponent(sessionId)}`;
  const viewerUrl = appendTokenToViewerUrl(baseViewer, remoteToken);

  if (options.printUrl) {
    deps.log(viewerUrl);
    return 0;
  }

  if (!options.noOpen && deps.env.ROUGHDRAFT_NO_OPEN !== "1") {
    deps.openUrl(viewerUrl);
  }

  if (options.json) {
    emitJson(deps.log, {
      opened: true,
      mode: "remote",
      sessionId,
      url: viewerUrl,
      host: baseUrl,
      path: options.openPath,
    });
  } else {
    deps.log(`Opened remote Roughdraft session: ${viewerUrl}`);
    deps.log(`Holding session open for ${options.openPath}. Ctrl-C to exit.`);
  }

  const SSE_CONNECT_TIMEOUT_MS = 10_000;
  const eventsUrl = new URL(
    `/api/remote-document/${encodeURIComponent(sessionId)}/events`,
    baseUrl,
  );
  eventsUrl.searchParams.set("role", "cli");

  const lostConnection = (error: unknown) => {
    deps.error(
      `Lost connection to remote host: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return 1;
  };
  // The signal covers the body too, which stays open as long as the review
  // does, so the timer has to stop once we're connected.
  const connecting = new AbortController();
  const connectTimer = setTimeout(
    () => connecting.abort(new Error("Timed out connecting.")),
    SSE_CONNECT_TIMEOUT_MS,
  );
  let eventsResponse: Response;
  try {
    eventsResponse = await deps.fetchImpl(eventsUrl.toString(), {
      headers: { Accept: "text/event-stream", ...authHeaders },
      signal: connecting.signal,
    });
  } catch (error) {
    return lostConnection(error);
  } finally {
    clearTimeout(connectTimer);
  }

  if (!eventsResponse.ok || !eventsResponse.body) {
    deps.error(
      `Could not open remote event stream (HTTP ${eventsResponse.status}).`,
    );
    return 1;
  }

  const reader = eventsResponse.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (error) {
        return lostConnection(error);
      }
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      const parsed = parseSseEvents(buffer);
      buffer = parsed.remainder;
      for (const event of parsed.events) {
        if (event.event === "save") {
          let payload: { content?: unknown } = {};
          try {
            payload = JSON.parse(event.data) as { content?: unknown };
          } catch {
            continue;
          }
          if (typeof payload.content === "string") {
            try {
              atomicWriteFile(options.openPath, payload.content);
              if (!options.json) {
                deps.log(`Saved ${options.openPath} from remote.`);
              }
            } catch (error) {
              deps.error(
                `Failed to write ${options.openPath}: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
          }
        }
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The stream may already be in an errored state; ignore.
    }
  }

  if (!options.json) {
    deps.log("Remote session disconnected.");
  }
  return 0;
}

async function sendOpenRequestToExistingWindow(
  deps: CliDependencies,
  baseUrl: string,
  targetUrl: string,
  openPath: string,
  options: { activateOnly: boolean; waiting: boolean },
): Promise<{ delivered: boolean; reviewWaiting: boolean }> {
  try {
    const requestUrl = new URL("/api/open-request", baseUrl);
    const response = await deps.fetchImpl(requestUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: openPath,
        url: targetUrl,
        ...(options.activateOnly ? { activateOnly: true } : {}),
        ...(options.waiting ? { waiting: true } : {}),
      }),
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });

    if (!response.ok) {
      const { error } = (await response.json().catch(() => ({}))) as {
        error?: unknown;
      };
      throw new Error(
        typeof error === "string" ? error : `HTTP ${response.status}`,
      );
    }

    const payload = (await response.json()) as {
      delivered?: unknown;
      reviewWaiting?: unknown;
    };
    if (typeof payload.delivered !== "boolean") {
      throw new Error("Invalid open response from the server.");
    }
    return {
      delivered: payload.delivered,
      reviewWaiting: payload.reviewWaiting === true,
    };
  } catch (error) {
    // For HTML, this request publishes the round before attempting delivery.
    if (isHtmlArtifactPath(openPath)) throw error;
    return { delivered: false, reviewWaiting: false };
  }
}

/** Markdown files and HTML artifacts are the two things Roughdraft opens. */
function isReviewableFilePath(value: string): boolean {
  return value.toLowerCase().endsWith(".md") || isHtmlArtifactPath(value);
}

function resolveTargetPath(inputPath: string): ResolvedTargetPath {
  const resolvedPath = path.resolve(inputPath);

  try {
    const stat = fs.statSync(resolvedPath);
    if (stat.isDirectory()) {
      throw new Error(
        `Roughdraft can only open Markdown (.md) or HTML (.html, .htm) files: ${resolvedPath}`,
      );
    }

    if (stat.isFile()) {
      if (!isReviewableFilePath(resolvedPath)) {
        throw new Error(
          `Roughdraft can only open Markdown (.md) or HTML (.html, .htm) files: ${resolvedPath}`,
        );
      }

      return {
        projectDir: path.dirname(resolvedPath),
        openPath: resolvedPath,
      };
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith("Roughdraft can only open")
    ) {
      throw error;
    }

    const errorCode = (error as NodeJS.ErrnoException).code;
    if (errorCode === "ENOENT") {
      throw new Error(`Path not found: ${resolvedPath}`);
    }

    throw new Error(`Failed to read path: ${resolvedPath}`);
  }

  throw new Error(`Unsupported path: ${resolvedPath}`);
}

export function getServerStateFilePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicitFile = env.ROUGHDRAFT_STATE_FILE?.trim();
  if (explicitFile) {
    return path.resolve(explicitFile);
  }

  const explicitDir = env.ROUGHDRAFT_STATE_DIR?.trim();
  if (explicitDir) {
    return path.join(path.resolve(explicitDir), "server.json");
  }

  return path.join(os.homedir(), ".roughdraft", "server.json");
}

function isValidServerState(value: unknown): value is RoughdraftServerState {
  if (!value || typeof value !== "object") return false;

  const candidate = value as Partial<RoughdraftServerState>;
  return (
    typeof candidate.port === "number" &&
    Number.isFinite(candidate.port) &&
    typeof candidate.pid === "number" &&
    // Signalling 0 or a negative number reaches a whole group of processes.
    Number.isSafeInteger(candidate.pid) &&
    candidate.pid > 0 &&
    typeof candidate.startedAt === "string" &&
    candidate.startedAt.length > 0 &&
    typeof candidate.url === "string" &&
    candidate.url.length > 0
  );
}

function isValidDevFrontendState(value: unknown): value is DevFrontendState {
  if (!value || typeof value !== "object") return false;

  const candidate = value as Partial<DevFrontendState>;
  return (
    (candidate.apiPort === null ||
      (typeof candidate.apiPort === "number" &&
        Number.isFinite(candidate.apiPort))) &&
    typeof candidate.appPort === "number" &&
    Number.isFinite(candidate.appPort) &&
    (candidate.mode === undefined ||
      candidate.mode === "full-dev" ||
      candidate.mode === "preview-web") &&
    typeof candidate.repoRoot === "string" &&
    candidate.repoRoot.length > 0 &&
    typeof candidate.startedAt === "string" &&
    candidate.startedAt.length > 0 &&
    typeof candidate.url === "string" &&
    candidate.url.length > 0
  );
}

function readServerStateFromDisk(
  stateFilePath: string,
): RoughdraftServerState | null {
  try {
    const raw = fs.readFileSync(stateFilePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (isValidServerState(parsed)) {
      return parsed;
    }
  } catch {}

  if (fs.existsSync(stateFilePath)) {
    removeServerStateFile(stateFilePath);
  }

  return null;
}

function readDevFrontendStateFromDisk(
  stateFilePath: string,
): DevFrontendState | null {
  try {
    const raw = fs.readFileSync(stateFilePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (isValidDevFrontendState(parsed)) {
      return parsed;
    }
  } catch {}

  return null;
}

function writeServerStateToDisk(
  stateFilePath: string,
  state: RoughdraftServerState,
) {
  fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
  fs.writeFileSync(stateFilePath, `${JSON.stringify(state, null, 2)}\n`);
}

function removeServerStateFile(stateFilePath: string) {
  try {
    fs.rmSync(stateFilePath, { force: true });
  } catch {}
}

async function getStatusPayload(
  port: number,
  deps: CliDependencies,
): Promise<StatusPayload | null> {
  for (const host of [ROUGHDRAFT_BIND_HOST, ...ROUGHDRAFT_LOOPBACK_HOSTS]) {
    try {
      const response = await deps.fetchImpl(
        buildLoopbackUrl(host, port, STATUS_PATH),
        {
          signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
        },
      );

      if (!response.ok) {
        continue;
      }

      const payload = (await response.json()) as StatusPayload;
      if (payload.backend === "local-files") {
        return payload;
      }
    } catch {}
  }

  return null;
}

async function waitForServer(port: number, deps: CliDependencies) {
  for (let attempt = 0; attempt < SERVER_WAIT_ATTEMPTS; attempt += 1) {
    const payload = await getStatusPayload(port, deps);
    if (payload) {
      return payload;
    }
    await deps.sleepImpl(SERVER_WAIT_DELAY_MS);
  }

  throw new Error("Timed out waiting for Roughdraft to start.");
}

async function waitForServerToStop(
  port: number,
  deps: CliDependencies,
): Promise<boolean> {
  for (let attempt = 0; attempt < PROCESS_WAIT_ATTEMPTS; attempt += 1) {
    const payload = await getStatusPayload(port, deps);
    if (!payload) {
      return true;
    }

    await deps.sleepImpl(PROCESS_WAIT_DELAY_MS);
  }

  return false;
}

async function resolveLiveDevFrontendBaseUrl(
  deps: CliDependencies,
): Promise<LiveDevFrontend | null> {
  const state = readDevFrontendStateFromDisk(
    getDevFrontendStateFilePath(deps.env),
  );
  if (!state) {
    return null;
  }

  if (path.resolve(state.repoRoot) !== currentServerRoot) {
    return null;
  }

  try {
    const frontendUrl = new URL(state.url);
    const mode =
      state.mode ?? (state.apiPort === null ? "preview-web" : "full-dev");

    if (mode === "preview-web") {
      const response = await deps.fetchImpl(frontendUrl, {
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
      });

      if (!response.ok) {
        return null;
      }
    } else {
      const statusUrl = new URL("/api/status", frontendUrl);
      const response = await deps.fetchImpl(statusUrl, {
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
      });

      if (!response.ok) {
        return null;
      }

      const payload = (await response.json()) as StatusPayload;
      if (payload.backend !== "local-files") {
        return null;
      }

      if (
        !payload.serverRoot ||
        path.resolve(payload.serverRoot) !== currentServerRoot
      ) {
        return null;
      }

      if (
        typeof payload.port === "number" &&
        state.apiPort !== null &&
        payload.port !== state.apiPort
      ) {
        return null;
      }
    }

    frontendUrl.pathname = "/";
    frontendUrl.search = "";
    frontendUrl.hash = "";
    return {
      frontendUrl: frontendUrl.toString(),
      apiUrl:
        mode === "full-dev" && state.apiPort !== null
          ? buildPublicBaseUrl(state.apiPort)
          : null,
    };
  } catch {
    return null;
  }
}

async function normalizeTrackedState(
  persistedState: RoughdraftServerState,
  stateFilePath: string,
): Promise<RoughdraftServerState> {
  const normalizedState = {
    ...persistedState,
    url: buildPublicBaseUrl(persistedState.port),
  };

  if (normalizedState.url !== persistedState.url) {
    writeServerStateToDisk(stateFilePath, normalizedState);
  }

  return normalizedState;
}

async function findReusableServer(
  deps: CliDependencies,
  options: { serverRoot?: string } = {},
): Promise<ReusableServer | null> {
  const stateFilePath = getServerStateFilePath(deps.env);
  const persistedState = readServerStateFromDisk(stateFilePath);
  const preferredPort = getPreferredPort(deps.env);
  const expectedServerRoot = path.resolve(
    options.serverRoot ?? currentServerRoot,
  );

  const matchesServerRoot = (payload: StatusPayload | null) =>
    payload?.serverRoot
      ? path.resolve(payload.serverRoot) === expectedServerRoot
      : false;

  if (persistedState) {
    const pidRunning = deps.isProcessRunning(persistedState.pid);
    const statusPayload = await getStatusPayload(persistedState.port, deps);

    if (pidRunning && statusPayload && matchesServerRoot(statusPayload)) {
      const normalizedState = await normalizeTrackedState(
        persistedState,
        stateFilePath,
      );
      return {
        port: normalizedState.port,
        url: normalizedState.url,
        tracked: true,
        pid: normalizedState.pid,
        startedAt: normalizedState.startedAt,
      };
    }

    removeServerStateFile(stateFilePath);

    if (statusPayload && matchesServerRoot(statusPayload)) {
      return {
        port: persistedState.port,
        url: buildPublicBaseUrl(persistedState.port),
        tracked: false,
        pid: null,
        startedAt: null,
      };
    }
  }

  const preferredStatus = await getStatusPayload(preferredPort, deps);
  if (!preferredStatus || !matchesServerRoot(preferredStatus)) {
    return null;
  }

  return {
    port: preferredPort,
    url: buildPublicBaseUrl(preferredPort),
    tracked: false,
    pid: null,
    startedAt: null,
  };
}

export async function readRunningServerState(
  deps: CliDependencies,
): Promise<RoughdraftServerState | null> {
  const reusableServer = await findReusableServer(deps, {
    serverRoot: currentServerRoot,
  });
  if (
    !reusableServer?.tracked ||
    reusableServer.pid === null ||
    reusableServer.startedAt === null
  ) {
    return null;
  }

  return {
    port: reusableServer.port,
    pid: reusableServer.pid,
    startedAt: reusableServer.startedAt,
    url: reusableServer.url,
  };
}

export async function ensureServerRunning(
  deps: CliDependencies,
  options: { projectDir?: string } = {},
): Promise<EnsureRunningResult> {
  const reusableServer = await findReusableServer(deps, {
    serverRoot: currentServerRoot,
  });
  if (reusableServer) {
    return { server: reusableServer, reused: true, portChanged: false };
  }

  // Two commands that each start a server would leave an agent waiting on one
  // and the reviewer's page talking to the other.
  return withCommandLock(
    `${getServerStateFilePath(deps.env)}.lock`,
    async () => {
      const startedMeanwhile = await findReusableServer(deps, {
        serverRoot: currentServerRoot,
      });
      return startedMeanwhile
        ? { server: startedMeanwhile, reused: true, portChanged: false }
        : startServer(deps, options);
    },
  );
}

async function startServer(
  deps: CliDependencies,
  options: { projectDir?: string },
): Promise<EnsureRunningResult> {
  const preferredPort = getPreferredPort(deps.env);
  const port = await deps.findAvailablePortImpl(preferredPort);
  const projectDir = path.resolve(options.projectDir ?? deps.cwd);
  const spawned = await deps.spawnServerProcess({
    port,
    projectDir,
  });

  let status: StatusPayload;
  try {
    status = await waitForServer(port, deps);
  } catch (error) {
    await deps.stopProcess(spawned.pid);
    throw error;
  }
  // Another command can take the port while ours is starting, and then the
  // process we started has exited. Use theirs, or find another port if it
  // belongs to a different installation.
  if (
    status.pid !== spawned.pid &&
    status.serverRoot &&
    path.resolve(status.serverRoot) !== currentServerRoot
  ) {
    return startServer(deps, options);
  }

  const state: RoughdraftServerState = {
    port,
    pid: status.pid ?? spawned.pid,
    startedAt: new Date().toISOString(),
    url: buildPublicBaseUrl(port),
  };
  writeServerStateToDisk(getServerStateFilePath(deps.env), state);

  return {
    server: {
      port: state.port,
      url: state.url,
      tracked: true,
      pid: state.pid,
      startedAt: state.startedAt,
    },
    reused: false,
    portChanged: port !== preferredPort,
  };
}

function buildServerStatusJson(
  server: ReusableServer | null,
  stateFilePath: string,
) {
  if (!server) {
    return {
      running: false,
      stateFile: stateFilePath,
    };
  }

  return {
    running: true,
    url: server.url,
    port: server.port,
    pid: server.pid,
    startedAt: server.startedAt,
    stateFile: stateFilePath,
    managed: server.tracked,
  };
}

async function stopTrackedServer(deps: CliDependencies): Promise<{
  persistedState: RoughdraftServerState | null;
  stopped: boolean;
  portIsQuiet: boolean;
  failedPid: number | null;
}> {
  const stateFilePath = getServerStateFilePath(deps.env);
  const persistedState = readServerStateFromDisk(stateFilePath);

  if (!persistedState) {
    return {
      failedPid: null,
      persistedState: null,
      portIsQuiet: true,
      stopped: false,
    };
  }

  // The record outlives a crash or a restart of the computer, and by then its
  // pid can belong to any other program.
  const isTrackedServer =
    deps.isProcessRunning(persistedState.pid) &&
    ((await getStatusPayload(persistedState.port, deps))?.pid ===
      persistedState.pid ||
      deps.isServerProcess(persistedState.pid));
  if (isTrackedServer) {
    await deps.stopProcess(persistedState.pid);
  }

  const trackedPidStillRunning =
    isTrackedServer && deps.isProcessRunning(persistedState.pid);
  const portIsQuiet = await waitForServerToStop(persistedState.port, deps);

  if (trackedPidStillRunning) {
    writeServerStateToDisk(stateFilePath, {
      ...persistedState,
      url: buildPublicBaseUrl(persistedState.port),
    });
    return {
      failedPid: persistedState.pid,
      persistedState,
      portIsQuiet,
      stopped: false,
    };
  }

  // An agent's waiting command may already have started the next server. Its
  // record stays, or no later `stop` or update could find it.
  if (readServerStateFromDisk(stateFilePath)?.pid === persistedState.pid) {
    removeServerStateFile(stateFilePath);
  }
  return {
    failedPid: null,
    persistedState,
    portIsQuiet,
    stopped: isTrackedServer,
  };
}

async function runDoctor(
  deps: CliDependencies,
  json: boolean,
): Promise<number> {
  const stateFilePath = getServerStateFilePath(deps.env);
  const persistedState = readServerStateFromDisk(stateFilePath);
  const preferredPort = getPreferredPort(deps.env);
  const preferredStatus = await getStatusPayload(preferredPort, deps);
  const trackedStatus = persistedState
    ? await getStatusPayload(persistedState.port, deps)
    : null;
  const cwdReadable = (() => {
    try {
      fs.accessSync(deps.cwd, fs.constants.R_OK);
      return true;
    } catch {
      return false;
    }
  })();
  const managedPidRunning = persistedState
    ? deps.isProcessRunning(persistedState.pid)
    : false;
  const serverRootMatches =
    trackedStatus?.serverRoot !== undefined
      ? path.resolve(trackedStatus.serverRoot) === currentServerRoot
      : false;
  const commandPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
  const devStateDir = deps.env.ROUGHDRAFT_STATE_DIR?.includes(
    `${path.sep}.roughdraft${path.sep}dev${path.sep}`,
  )
    ? path.resolve(deps.env.ROUGHDRAFT_STATE_DIR)
    : null;
  const devWrapperName = deps.env.ROUGHDRAFT_DEV_WRAPPER_NAME?.trim() || null;
  const devWrapperPath = deps.env.ROUGHDRAFT_DEV_WRAPPER_PATH?.trim()
    ? path.resolve(deps.env.ROUGHDRAFT_DEV_WRAPPER_PATH)
    : null;
  const devWrapperRepoRoot =
    deps.env.ROUGHDRAFT_DEV_WRAPPER_REPO_ROOT?.trim() || null;

  const report = {
    packageVersion: readPackageVersion(),
    commit: readBuildInfo()?.commit ?? null,
    nodeVersion: process.version,
    commandPath,
    stateFile: stateFilePath,
    stateFileExists: fs.existsSync(stateFilePath),
    managedPid: persistedState?.pid ?? null,
    managedPidRunning,
    recordedPort: persistedState?.port ?? null,
    recordedPortResponds: Boolean(trackedStatus),
    preferredPort,
    preferredPortResponds: Boolean(preferredStatus),
    serverRoot: trackedStatus?.serverRoot ?? null,
    serverRootMatches,
    browserOpeningDisabled: deps.env.ROUGHDRAFT_NO_OPEN === "1",
    cwd: deps.cwd,
    cwdReadable,
    devWrapper:
      devStateDir || devWrapperName || devWrapperPath || devWrapperRepoRoot
        ? {
            commandName: devWrapperName,
            path: devWrapperPath,
            repoRoot: devWrapperRepoRoot,
            repoRootMatches: devWrapperRepoRoot
              ? path.resolve(devWrapperRepoRoot) === currentServerRoot
              : null,
            stateDir: devStateDir,
          }
        : null,
  };

  if (json) {
    emitJson(deps.log, report);
    return 0;
  }

  deps.log(`Package version: ${report.packageVersion}`);
  deps.log(`Node version: ${report.nodeVersion}`);
  deps.log(`Command path: ${report.commandPath ?? "unknown"}`);
  deps.log(`State file: ${report.stateFile}`);
  deps.log(`State file exists: ${report.stateFileExists ? "yes" : "no"}`);
  deps.log(
    `Managed PID: ${
      report.managedPid === null
        ? "none"
        : `${report.managedPid} (${report.managedPidRunning ? "running" : "not running"})`
    }`,
  );
  deps.log(
    `Recorded port: ${
      report.recordedPort === null
        ? "none"
        : `${report.recordedPort} (${report.recordedPortResponds ? "responding" : "not responding"})`
    }`,
  );
  deps.log(
    `Preferred port: ${report.preferredPort} (${report.preferredPortResponds ? "responding" : "not responding"})`,
  );
  deps.log(
    `Server root matches checkout: ${report.serverRootMatches ? "yes" : "no"}`,
  );
  deps.log(
    `Browser opening disabled: ${report.browserOpeningDisabled ? "yes" : "no"}`,
  );
  deps.log(`Current directory readable: ${report.cwdReadable ? "yes" : "no"}`);
  if (report.devWrapper) {
    deps.log(
      `Dev wrapper command: ${report.devWrapper.commandName ?? "unknown"}`,
    );
    deps.log(`Dev wrapper path: ${report.devWrapper.path ?? "unknown"}`);
    deps.log(
      `Dev wrapper repo root: ${report.devWrapper.repoRoot ?? "unknown"}`,
    );
    deps.log(`Dev state dir: ${report.devWrapper.stateDir ?? "unknown"}`);
  }

  return 0;
}

function runAgentSetup(deps: CliDependencies): number {
  const homeDir = deps.env.HOME?.trim() || os.homedir();
  const skills = installAgentSkills({
    skillFile: path.join(currentServerRoot, "packages/skill/SKILL.md"),
    homeDir,
    env: deps.env,
  });
  for (const { agent, file, status } of skills) {
    const shown = file.startsWith(`${homeDir}${path.sep}`)
      ? `~${file.slice(homeDir.length)}`
      : file;
    deps.log(
      status === "kept"
        ? `${agent}: left ${shown} alone because Roughdraft didn't write it. Move it and run \`roughdraft agent-setup --install\` to use Roughdraft's.`
        : status === "unchanged"
          ? `${agent}: skill is up to date (${shown})`
          : `${agent}: skill ${status} (${shown})`,
    );
  }
  return 0;
}

async function runMarkdownDoctor(
  deps: CliDependencies,
  targetPath: string,
  json: boolean,
): Promise<number> {
  if (!isMarkdownPath(targetPath)) {
    deps.error(`Roughdraft doctor can only validate .md files: ${targetPath}`);
    return USAGE_ERROR;
  }

  const absolutePath = path.resolve(deps.cwd, targetPath);
  let markdown: string;

  try {
    const stat = fs.statSync(absolutePath);
    if (!stat.isFile()) {
      deps.error(`Path is not a file: ${absolutePath}`);
      return USAGE_ERROR;
    }
    markdown = fs.readFileSync(absolutePath, "utf8");
  } catch (error) {
    const code =
      error instanceof Error && "code" in error
        ? String((error as NodeJS.ErrnoException).code)
        : "";
    deps.error(
      code === "ENOENT"
        ? `Path not found: ${absolutePath}`
        : `Could not read path: ${absolutePath}`,
    );
    return USAGE_ERROR;
  }

  const validation = validateRoughdraftMarkdown(markdown);
  const payload = {
    kind: "markdown" as const,
    path: absolutePath,
    format: validation.format,
    version: validation.version,
    ok: validation.ok,
    errors: validation.errors,
    warnings: validation.warnings,
    summary: validation.summary,
  };

  if (json) {
    emitJson(deps.log, payload);
    return validation.ok ? 0 : 1;
  }

  const displayPath = relativeDisplayPath(deps.cwd, absolutePath);
  deps.log(`Roughdraft Markdown doctor: ${displayPath}`);
  deps.log(`Status: ${validation.ok ? "passed" : "failed"}`);

  if (validation.errors.length > 0) {
    deps.log("");
    deps.log("Errors:");
    for (const diagnostic of validation.errors) {
      deps.log(formatMarkdownDiagnostic(diagnostic));
    }
  }

  if (validation.warnings.length > 0) {
    deps.log("");
    deps.log("Warnings:");
    for (const diagnostic of validation.warnings) {
      deps.log(formatMarkdownDiagnostic(diagnostic));
    }
  }

  if (validation.errors.length === 0 && validation.warnings.length === 0) {
    deps.log("");
    deps.log(
      `Found ${validation.summary.comments} comment(s) and ${validation.summary.suggestions} suggestion(s).`,
    );
  }

  return validation.ok ? 0 : 1;
}

/**
 * An agent that polls this command sees nothing but silence while the user
 * reads, and gives up after a few minutes. Every minute at first, then less
 * often so a long review doesn't fill the output.
 */
function remindToKeepWaiting(log: (message: string) => void) {
  let minutes = 0;
  const timer = setInterval(() => {
    minutes += 1;
    if (minutes <= 30 || minutes % 5 === 0) {
      log(
        `No review yet after ${minutes} min. They're still reading, so keep waiting on this command.`,
      );
    }
  }, 60_000);
  return () => clearInterval(timer);
}

async function runWatch(
  deps: CliDependencies,
  targetPath: string,
  options: ParsedWatchOptions,
  json: boolean,
): Promise<number> {
  const target = resolveTargetPath(targetPath);
  let serverUrl = options.serverUrl;
  if (!serverUrl) {
    const result = await ensureServerRunning(deps, {
      projectDir: target.projectDir,
    });
    serverUrl = result.server.url;
  }
  const relativePath = path.relative(target.projectDir, target.openPath);
  const body: {
    projectPath: string;
    path: string;
    timeoutSeconds?: number;
    batchWindowSeconds: number;
    fromNow: boolean;
  } = {
    projectPath: target.projectDir,
    path: relativePath,
    batchWindowSeconds: options.batchWindowSeconds,
    fromNow: !options.replay,
  };
  if (options.timeoutSeconds !== undefined) {
    body.timeoutSeconds = options.timeoutSeconds;
  }

  let payload: {
    events?: ReviewCompletedEvent[];
    timedOut?: boolean;
    nextSequence?: number;
  };
  const stopReminding = json ? () => {} : remindToKeepWaiting(deps.log);
  try {
    const response = await deps.fetchImpl(
      new URL("/api/review-events/watch", serverUrl),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        ...(options.timeoutSeconds !== undefined
          ? {
              signal: AbortSignal.timeout(
                Math.min((options.timeoutSeconds + 5) * 1000, MAX_TIMER_MS),
              ),
            }
          : {}),
      },
    );
    if (!response.ok) {
      deps.error(`Failed to watch review events: ${response.status}`);
      return 1;
    }
    payload = (await response.json()) as typeof payload;
  } catch {
    deps.error(
      `Lost the Roughdraft server before the review was finished. Keep waiting with: roughdraft watch ${target.openPath}`,
    );
    return 1;
  } finally {
    stopReminding();
  }

  if (json) {
    emitJson(deps.log, payload);
    return payload.timedOut ? 1 : 0;
  }

  if (payload.timedOut) {
    deps.log(`No review completed event received for ${target.openPath}.`);
    return 1;
  }

  deps.log(`Review completed for ${target.openPath}.`);
  deps.log(`Received ${(payload.events ?? []).length} event(s).`);

  // Print the feedback here, where the agent is already looking.
  const review = payload.events?.at(-1);
  if (review?.format === "html-artifact") {
    const { feedback } = review;
    deps.log("");
    deps.log(
      feedback.length > 0
        ? `Open comments (${feedback.length}):`
        : "No open comments.",
    );
    for (const line of formatHtmlFeedbackForTerminal(feedback)) {
      deps.log(line);
    }
    deps.log("");
    deps.log(`Full review, including element details: ${review.reviewPath}`);
  } else if (review?.feedback) {
    // A server started before an update leaves `feedback` out.
    deps.log("");
    deps.log(
      review.feedback.length > 0 ? "Open feedback:" : "No open feedback.",
    );
    for (const line of formatMarkdownFeedbackForTerminal(review.feedback)) {
      deps.log(line);
    }
  }
  return 0;
}

/**
 * `roughdraft reply` and `roughdraft resolve`: an agent's half of a review
 * round, from any shell, without hand-editing CriticMarkup or the review JSON.
 */
function runThreadCommand(
  deps: CliDependencies,
  command: "reply" | "resolve",
  args: string[],
  globalJson: boolean,
): number {
  const positionals: string[] = [];
  const flags: { by?: string; summary?: string; json: boolean } = {
    json: globalJson,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "-h" || arg === "--help") {
      printCommandHelp(command, deps.log);
      return 0;
    }
    if (arg === "--json") {
      flags.json = true;
    } else if (
      arg === "--by" ||
      (arg === "--summary" && command === "resolve")
    ) {
      const value = args[index + 1];
      if (value === undefined) {
        deps.error(`${arg} needs a value.`);
        return USAGE_ERROR;
      }
      flags[arg === "--by" ? "by" : "summary"] = value;
      index += 1;
    } else if (arg.startsWith("--")) {
      deps.error(`Unknown flag: ${arg}`);
      return USAGE_ERROR;
    } else {
      positionals.push(arg);
    }
  }

  const expected = command === "reply" ? 3 : 2;
  if (positionals.length !== expected) {
    deps.error(
      command === "reply"
        ? "Usage: roughdraft reply <file> <comment-id> <message>"
        : "Usage: roughdraft resolve <file> <comment-id> [--summary <text>]",
    );
    return USAGE_ERROR;
  }
  const [file = "", threadId = "", message = ""] = positionals;
  const documentPath = path.resolve(deps.cwd, file);
  const isMarkdown = isMarkdownPath(documentPath);
  if (!isMarkdown && !isHtmlArtifactPath(documentPath)) {
    deps.error(
      `roughdraft ${command} works on Markdown (.md) and HTML (.html, .htm) files: ${documentPath}`,
    );
    return USAGE_ERROR;
  }
  if (!fs.existsSync(documentPath)) {
    deps.error(
      `${isMarkdown ? "Markdown file" : "HTML artifact"} not found: ${documentPath}`,
    );
    return 1;
  }

  const by = flags.by?.trim() || "AI";
  const writeThread = (): string => {
    if (command === "reply") {
      return isMarkdown
        ? replyInMarkdownFile(documentPath, {
            parentId: threadId,
            message,
            author: by,
          }).id
        : updateHtmlReview(documentPath, (review) =>
            addHtmlReviewReply(review, {
              parentId: threadId,
              body: message,
              by,
            }),
          ).id;
    }
    return isMarkdown
      ? resolveInMarkdownFile(documentPath, {
          targetId: threadId,
          summary: flags.summary,
        }).id
      : updateHtmlReview(documentPath, (review) =>
          setHtmlReviewThreadStatus(review, {
            targetId: threadId,
            resolved: true,
            by,
            summary: flags.summary,
          }),
        ).id;
  };

  try {
    const id = writeThread();
    if (flags.json) {
      emitJson(deps.log, {
        ok: true,
        documentPath,
        id,
        ...(command === "reply"
          ? { thread: threadId }
          : { status: "resolved" }),
      });
    } else {
      deps.log(
        command === "reply"
          ? `Replied to ${threadId} (${id}).`
          : `Resolved ${id}.`,
      );
    }
    return 0;
  } catch (error) {
    if (isMarkdown || error instanceof HtmlReviewFileError) {
      deps.error(error instanceof Error ? error.message : String(error));
      return 1;
    }
    throw error;
  }
}

function isMarkdownPath(targetPath: string): boolean {
  const extension = path.extname(targetPath).toLowerCase();
  return extension === ".md";
}

function relativeDisplayPath(cwd: string, absolutePath: string): string {
  const relativePath = path.relative(cwd, absolutePath);
  return relativePath && !relativePath.startsWith("..")
    ? relativePath
    : absolutePath;
}

function formatMarkdownDiagnostic(diagnostic: RfmDiagnostic): string {
  return escapeTerminalControls(
    `  ${diagnostic.line}:${diagnostic.column}  ${diagnostic.message}`,
  );
}

function getConfidentStopCandidate(
  payload: StatusPayload | null,
): number | null {
  if (
    typeof payload?.pid !== "number" ||
    !Number.isFinite(payload.pid) ||
    payload.pid <= 0 ||
    !payload.serverRoot ||
    path.resolve(payload.serverRoot) !== currentServerRoot
  ) {
    return null;
  }

  return payload.pid;
}

export async function runCli(
  args: string[],
  overrides: Partial<CliDependencies> = {},
): Promise<number> {
  let deps = createCliDependencies(overrides);
  let parsed: ParsedCli;
  let shouldPrintUpdateNotice = false;

  try {
    try {
      parsed = parseGlobalArgs(args);
    } catch (error) {
      deps.error(error instanceof Error ? error.message : "Invalid usage.");
      return USAGE_ERROR;
    }

    if (parsed.global.version) {
      deps.log(
        describeVersion(readBuildInfo(), {
          version: readPackageVersion(),
          root: currentServerRoot,
        }),
      );
      return 0;
    }

    if (!parsed.command) {
      printHelp(deps.log);
      return 0;
    }

    if (parsed.command === "help") {
      const [topic, ...extra] = parsed.rest;
      if (extra.length > 0) {
        deps.error(
          "Usage: roughdraft help [agent|criticmarkup|html|plan|command]",
        );
        return USAGE_ERROR;
      }

      if (!topic) {
        printHelp(deps.log);
        return 0;
      }

      if (topic === "agent") {
        printAgentHelp(deps.log);
        return 0;
      }

      if (topic === "criticmarkup") {
        printCriticMarkupHelp(deps.log);
        return 0;
      }

      if (topic === "html") {
        printHtmlArtifactHelp(deps.log);
        return 0;
      }

      if (topic === "plan") {
        printPlanHelp(deps.log);
        return 0;
      }

      if (isKnownCommand(topic)) {
        printCommandHelp(topic, deps.log);
        return 0;
      }

      deps.error(`Unknown help topic: ${topic}`);
      return USAGE_ERROR;
    }

    let command = parsed.command;
    let rest = parsed.rest;

    if (!isKnownCommand(command)) {
      if (isPathLikeInput(command)) {
        rest = [command, ...rest];
        command = "open";
      } else {
        const suggestion = suggestCommand(command);
        deps.error(
          `Unknown command: ${command}.${suggestion ? ` Did you mean ${suggestion}?` : ""}`,
        );
        return USAGE_ERROR;
      }
    }

    if (parsed.global.help) {
      printCommandHelp(command as KnownCommand, deps.log);
      return 0;
    }

    if (command === "criticmarkup") {
      shouldPrintUpdateNotice = true;
      printCriticMarkupHelp(deps.log);
      return 0;
    }

    if (command === "agent-setup") {
      if (rest.length > 0 && (rest.length > 1 || rest[0] !== "--install")) {
        deps.error("Usage: roughdraft agent-setup [--install]");
        return USAGE_ERROR;
      }
      if (rest[0] === "--install") return runAgentSetup(deps);

      shouldPrintUpdateNotice = true;
      printAgentHelp(deps.log);
      return 0;
    }

    if (command === "start") {
      let options: ParsedCommandOptions;
      try {
        options = parseCommandOptions(rest, { allowPort: true });
      } catch (error) {
        deps.error(error instanceof Error ? error.message : "Invalid usage.");
        return USAGE_ERROR;
      }

      if (options.help) {
        printCommandHelp("start", deps.log);
        return 0;
      }

      if (options.positionals.length > 0) {
        deps.error("Usage: roughdraft start [--port <port>] [--json]");
        return USAGE_ERROR;
      }

      deps = applyCliEnvOverrides(deps, options);
      const json = parsed.global.json || options.json;
      shouldPrintUpdateNotice = !json;
      const result = await ensureServerRunning(deps);
      if (json) {
        emitJson(deps.log, {
          ...buildServerStatusJson(
            result.server,
            getServerStateFilePath(deps.env),
          ),
          reused: result.reused,
          portChanged: result.portChanged,
        });
        return 0;
      }

      if (result.reused) {
        if (result.server.tracked) {
          deps.log(`Roughdraft is already running at ${result.server.url}`);
        } else {
          deps.log(
            `Roughdraft is already running at ${result.server.url}, but it is not managed by ${getServerStateFilePath(deps.env)}.`,
          );
        }
        return 0;
      }

      if (result.portChanged) {
        deps.log(
          `Preferred port ${getPreferredPort(deps.env)} is busy, using ${result.server.port}.`,
        );
      }

      deps.log(`Roughdraft running at ${result.server.url}`);
      return 0;
    }

    if (command === "status") {
      let options: ParsedCommandOptions;
      try {
        options = parseCommandOptions(rest, {});
      } catch (error) {
        deps.error(error instanceof Error ? error.message : "Invalid usage.");
        return USAGE_ERROR;
      }

      if (options.help) {
        printCommandHelp("status", deps.log);
        return 0;
      }

      if (options.positionals.length > 0) {
        deps.error("Usage: roughdraft status [--json]");
        return USAGE_ERROR;
      }

      deps = applyCliEnvOverrides(deps, options);
      const json = parsed.global.json || options.json;
      shouldPrintUpdateNotice = !json;
      const server = await findReusableServer(deps);
      if (!server) {
        if (json) {
          emitJson(
            deps.log,
            buildServerStatusJson(null, getServerStateFilePath(deps.env)),
          );
          return 0;
        }

        deps.log(
          "Roughdraft is not running. Start it with `roughdraft start`.",
        );
        return 1;
      }

      if (json) {
        emitJson(
          deps.log,
          buildServerStatusJson(server, getServerStateFilePath(deps.env)),
        );
        return 0;
      }

      deps.log(`Roughdraft is running at ${server.url}`);
      if (server.tracked && server.pid !== null && server.startedAt !== null) {
        deps.log(`PID: ${server.pid}`);
        deps.log(`Started: ${server.startedAt}`);
        deps.log(`State file: ${getServerStateFilePath(deps.env)}`);
      } else {
        deps.log(
          `This server is not managed by ${getServerStateFilePath(deps.env)}.`,
        );
      }
      return 0;
    }

    if (command === "stop") {
      let options: ParsedCommandOptions;
      try {
        options = parseCommandOptions(rest, { allowAll: true });
      } catch (error) {
        deps.error(error instanceof Error ? error.message : "Invalid usage.");
        return USAGE_ERROR;
      }

      if (options.help) {
        printCommandHelp("stop", deps.log);
        return 0;
      }

      if (options.positionals.length > 0) {
        deps.error("Usage: roughdraft stop [--all]");
        return USAGE_ERROR;
      }

      deps = applyCliEnvOverrides(deps, options);
      const json = parsed.global.json || options.json;
      shouldPrintUpdateNotice = !json;
      const stateFilePath = getServerStateFilePath(deps.env);
      const stopResult = await stopTrackedServer(deps);

      if (!stopResult.persistedState) {
        const preferredPort = getPreferredPort(deps.env);
        const unmanagedServer = await getStatusPayload(preferredPort, deps);
        if (unmanagedServer) {
          const candidatePid = options.all
            ? getConfidentStopCandidate(unmanagedServer)
            : null;
          if (candidatePid !== null) {
            await deps.stopProcess(candidatePid);
            const stopped = await waitForServerToStop(preferredPort, deps);
            if (stopped) {
              if (json) {
                emitJson(deps.log, {
                  stopped: true,
                  managed: false,
                  pid: candidatePid,
                  url: buildPublicBaseUrl(preferredPort),
                  stateFile: stateFilePath,
                });
                return 0;
              }

              deps.log(
                `Stopped unmanaged Roughdraft at ${buildPublicBaseUrl(preferredPort)}.`,
              );
              return 0;
            }
          }

          if (json) {
            emitJson(deps.log, {
              stopped: false,
              managed: false,
              url: buildPublicBaseUrl(preferredPort),
              ...(options.all
                ? { reason: "No confident unmanaged process candidate." }
                : {}),
              stateFile: stateFilePath,
            });
            return 1;
          }

          deps.error(
            options.all
              ? `Roughdraft is still running at ${buildPublicBaseUrl(preferredPort)}, but it could not be matched to a safe process candidate. Stop it manually.`
              : `Roughdraft is still running at ${buildPublicBaseUrl(preferredPort)}, but it is not managed by ${stateFilePath}. Stop it manually.`,
          );
          return 1;
        }

        if (json) {
          emitJson(deps.log, {
            stopped: false,
            running: false,
            stateFile: stateFilePath,
          });
          return 0;
        }

        deps.log("Roughdraft is not running.");
        return 0;
      }

      if (stopResult.failedPid !== null) {
        if (json) {
          emitJson(deps.log, {
            stopped: false,
            pid: stopResult.failedPid,
            stateFile: stateFilePath,
          });
          return 1;
        }

        deps.error(
          `Failed to stop Roughdraft process ${stopResult.failedPid}.`,
        );
        return 1;
      }

      if (!stopResult.portIsQuiet) {
        if (options.all) {
          const unmanagedServer = await getStatusPayload(
            stopResult.persistedState.port,
            deps,
          );
          const candidatePid = getConfidentStopCandidate(unmanagedServer);
          if (candidatePid !== null) {
            await deps.stopProcess(candidatePid);
            const stopped = await waitForServerToStop(
              stopResult.persistedState.port,
              deps,
            );
            if (stopped) {
              if (json) {
                emitJson(deps.log, {
                  stopped: true,
                  pid: stopResult.persistedState.pid,
                  unmanagedPid: candidatePid,
                  url: buildPublicBaseUrl(stopResult.persistedState.port),
                  stateFile: stateFilePath,
                });
                return 0;
              }

              deps.log(
                `Stopped Roughdraft at ${buildPublicBaseUrl(stopResult.persistedState.port)}.`,
              );
              deps.log(`Stopped unmanaged Roughdraft process ${candidatePid}.`);
              return 0;
            }
          }
        }

        if (json) {
          emitJson(deps.log, {
            stopped: stopResult.stopped,
            pid: stopResult.persistedState.pid,
            url: buildPublicBaseUrl(stopResult.persistedState.port),
            anotherInstanceRunning: true,
            ...(options.all
              ? { reason: "No confident unmanaged process candidate." }
              : {}),
            stateFile: stateFilePath,
          });
          return 1;
        }

        deps.error(
          `${stopResult.stopped ? "Stopped tracked Roughdraft process" : "Roughdraft had already stopped as process"} ${stopResult.persistedState.pid}, but another Roughdraft instance is still running at ${buildPublicBaseUrl(stopResult.persistedState.port)}.`,
        );
        return 1;
      }

      if (!stopResult.stopped) {
        if (json) {
          emitJson(deps.log, {
            stopped: false,
            running: false,
            stateFile: stateFilePath,
          });
          return 0;
        }

        deps.log("Roughdraft is not running.");
        return 0;
      }

      if (json) {
        emitJson(deps.log, {
          stopped: true,
          pid: stopResult.persistedState.pid,
          url: buildPublicBaseUrl(stopResult.persistedState.port),
          stateFile: stateFilePath,
        });
        return 0;
      }

      deps.log(
        `Stopped Roughdraft at ${buildPublicBaseUrl(stopResult.persistedState.port)}.`,
      );
      return 0;
    }

    if (command === "watch") {
      let options: ParsedWatchOptions;
      try {
        options = parseWatchOptions(rest);
      } catch (error) {
        deps.error(error instanceof Error ? error.message : "Invalid usage.");
        return USAGE_ERROR;
      }

      if (options.help) {
        printCommandHelp("watch", deps.log);
        return 0;
      }

      if (options.positionals.length !== 1) {
        deps.error("Usage: roughdraft watch <path> [--json]");
        return USAGE_ERROR;
      }

      deps = applyWatchEnvOverrides(deps, options);
      const json = parsed.global.json || options.json;
      shouldPrintUpdateNotice = !json;
      return runWatch(deps, options.positionals[0] ?? "", options, json);
    }

    if (command === "reply" || command === "resolve") {
      return runThreadCommand(deps, command, rest, parsed.global.json);
    }

    if (command === "mcp") {
      let options: ParsedCommandOptions;
      try {
        options = parseCommandOptions(rest, {});
      } catch (error) {
        deps.error(error instanceof Error ? error.message : "Invalid usage.");
        return USAGE_ERROR;
      }
      if (options.help) {
        printCommandHelp("mcp", deps.log);
        return 0;
      }
      if (options.positionals.length > 0) {
        deps.error("Usage: roughdraft mcp");
        return USAGE_ERROR;
      }

      const { startMcpServer } = await import("./mcp.js");
      await startMcpServer({ env: deps.env, fetchImpl: deps.fetchImpl });
      return 0;
    }

    if (command === "doctor") {
      let options: ParsedCommandOptions;
      try {
        options = parseCommandOptions(rest, {});
      } catch (error) {
        deps.error(error instanceof Error ? error.message : "Invalid usage.");
        return USAGE_ERROR;
      }

      if (options.help) {
        printCommandHelp("doctor", deps.log);
        return 0;
      }

      if (options.positionals.length > 1) {
        deps.error("Usage: roughdraft doctor [path] [--json]");
        return USAGE_ERROR;
      }

      deps = applyCliEnvOverrides(deps, options);
      const json = parsed.global.json || options.json;
      if (options.positionals.length === 1) {
        return runMarkdownDoctor(deps, options.positionals[0] ?? "", json);
      }

      shouldPrintUpdateNotice = !json;
      return runDoctor(deps, json);
    }

    if (command === "open") {
      let options: ParsedCommandOptions;
      try {
        options = parseCommandOptions(rest, {
          allowOpen: true,
          allowPort: true,
          allowWatch: true,
        });
      } catch (error) {
        deps.error(error instanceof Error ? error.message : "Invalid usage.");
        return USAGE_ERROR;
      }

      if (options.help) {
        printCommandHelp("open", deps.log);
        return 0;
      }

      const target = options.positionals[0];
      if (!target) {
        deps.error("Usage: roughdraft open <path>");
        return USAGE_ERROR;
      }

      if (options.positionals.length > 1) {
        deps.error("Usage: roughdraft open <path>");
        return USAGE_ERROR;
      }

      if (options.watch && options.noWatch) {
        deps.error("Use either --watch or --no-watch, not both.");
        return USAGE_ERROR;
      }

      if (options.watch && options.printUrl) {
        deps.error("Use either --watch or --print-url, not both.");
        return USAGE_ERROR;
      }

      deps = applyCliEnvOverrides(deps, options);
      const json = parsed.global.json || options.json;
      let resolvedTarget: ResolvedTargetPath;
      try {
        resolvedTarget = resolveTargetPath(target);
      } catch (error) {
        deps.error(error instanceof Error ? error.message : "Invalid path.");
        return 1;
      }

      const { projectDir, openPath } = resolvedTarget;

      const remoteHost =
        typeof deps.env.ROUGHDRAFT_HOST === "string"
          ? deps.env.ROUGHDRAFT_HOST.trim()
          : "";
      if (remoteHost.length > 0) {
        if (isHtmlArtifactPath(openPath)) {
          deps.error(
            "HTML artifacts open only with a local Roughdraft server; unset ROUGHDRAFT_HOST to review this file.",
          );
          return 1;
        }
        return runRemoteOpen(deps, {
          host: remoteHost,
          openPath,
          noOpen: options.noOpen,
          printUrl: options.printUrl,
          json,
        });
      }

      const liveDevFrontend = await resolveLiveDevFrontendBaseUrl(deps);
      let result: EnsureRunningResult | null = null;
      let baseUrl: string;

      if (liveDevFrontend) {
        baseUrl = liveDevFrontend.frontendUrl;
      } else {
        result = await ensureServerRunning(deps, { projectDir });
        baseUrl = buildPublicBaseUrl(result.server.port);
      }

      const targetUrl = buildTargetUrl(baseUrl, openPath);
      const shouldWatch = !options.noWatch && !options.printUrl;
      let openMode: OpenMode = "disabled";
      let reviewWaiting = false;
      const openWindow = !options.noOpen && deps.env.ROUGHDRAFT_NO_OPEN !== "1";
      if (openWindow || (!options.printUrl && isHtmlArtifactPath(openPath))) {
        let delivered: boolean;
        try {
          ({ delivered, reviewWaiting } = await sendOpenRequestToExistingWindow(
            deps,
            baseUrl,
            targetUrl,
            openPath,
            { activateOnly: !openWindow, waiting: shouldWatch },
          ));
        } catch (error) {
          deps.error(
            `Could not publish the HTML review: ${error instanceof Error ? error.message : String(error)}`,
          );
          return 1;
        }
        if (openWindow && !reviewWaiting) {
          openMode = delivered ? "existing-window" : deps.openUrl(targetUrl);
        }
      }

      if (result?.portChanged) {
        const message = `Preferred port ${getPreferredPort(deps.env)} is busy, using ${result.server.port}.`;
        if (options.printUrl) {
          deps.error(message);
        } else if (!json) {
          deps.log(message);
        }
      }

      if (options.printUrl) {
        deps.log(targetUrl);
        return 0;
      }

      if (shouldWatch) {
        if (!json && reviewWaiting) {
          deps.log("This review was finished while no agent was waiting.");
        } else if (!json) {
          if (openMode === "chrome-app") {
            deps.log(`Opened Roughdraft in a Chrome app window: ${targetUrl}`);
          } else if (openMode === "existing-window") {
            deps.log(`Reused an existing Roughdraft window: ${targetUrl}`);
          } else if (openMode === "browser") {
            deps.log(`Opened Roughdraft in the default browser: ${targetUrl}`);
          } else {
            deps.log(`Roughdraft is running at ${targetUrl}`);
          }
          deps.log("Waiting for Done Reviewing...");
        }

        const watchOptions: ParsedWatchOptions = {
          batchWindowSeconds: options.batchWindowSeconds,
          help: false,
          json,
          positionals: [target],
          replay: options.replay,
          serverUrl: liveDevFrontend?.apiUrl ?? undefined,
          stateDir: options.stateDir,
          stateFile: options.stateFile,
          timeoutSeconds: options.timeoutSeconds,
        };
        shouldPrintUpdateNotice = false;
        return runWatch(deps, target, watchOptions, json);
      }

      if (json) {
        emitJson(deps.log, {
          opened: true,
          url: targetUrl,
          serverUrl: baseUrl,
          path: openPath,
          openMode,
        });
        return 0;
      }

      shouldPrintUpdateNotice = true;
      if (openMode === "chrome-app") {
        deps.log(`Opened Roughdraft in a Chrome app window: ${targetUrl}`);
        return 0;
      }

      if (openMode === "existing-window") {
        deps.log(`Reused an existing Roughdraft window: ${targetUrl}`);
        return 0;
      }

      if (openMode === "browser") {
        deps.log(`Opened Roughdraft in the default browser: ${targetUrl}`);
        return 0;
      }

      deps.log(`Roughdraft is running at ${targetUrl}`);
      return 0;
    }

    return USAGE_ERROR;
  } finally {
    if (shouldPrintUpdateNotice) {
      await printUpdateNoticeIfAvailable(deps);
    }
  }
}
