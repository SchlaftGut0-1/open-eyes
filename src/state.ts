import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const stateDir = join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "open-eyes");
export const profileDir = join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "open-eyes", "profile");
const stateFile = join(stateDir, "state.json");

const SPACE_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

/** The space (agent window) commands work in: `--space <name>` or OPEN_EYES_SPACE, else "default". */
export function space(): string {
  const name = process.env.OPEN_EYES_SPACE || "default";
  if (!SPACE_NAME.test(name)) throw new Error(`a space name is up to 32 letters, digits, "-" or "_", got "${name}"`);
  return name.toLowerCase(); // macOS and Windows file names ignore case, so the name must too.
}

/** Where a space keeps its own files; the default space keeps them where they were before spaces. */
export const spaceDir = (name = space()) => (name === "default" ? stateDir : join(stateDir, "spaces", name));

/**
 * Deletes a space's files. Its dialog watcher deletes its own files as the window closes,
 * and since Node 24 a recursive rmSync gives up, leaving the folder, when a file vanishes
 * under it. So each file is removed on its own, where force ignores one already gone.
 */
export function forgetSpace(name: string): void {
  const dir = spaceDir(name);
  for (let i = 0; i < 10; i++) {
    try {
      // Windows refuses a file another process is deleting, so retry.
      for (const entry of readdirSync(dir)) rmSync(join(dir, entry), { recursive: true, force: true, maxRetries: 5 });
      rmdirSync(dir);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      if (code !== "ENOTEMPTY") throw error;
    }
  }
}

/** Every space that has kept state, the default one first. */
export function spaces(): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(join(stateDir, "spaces")).filter((name) => SPACE_NAME.test(name) && name !== "default");
  } catch {
    // No other space yet.
  }
  return ["default", ...names.sort()];
}

/** Where the background process of `key` listens. macOS limits socket paths to 103 characters. */
export function socketPathFor(key: string): string {
  const id = createHash("sha256").update(key).digest("hex").slice(0, 12);
  if (process.platform === "win32") return `\\\\.\\pipe\\open-eyes-${id}`;
  return join(process.env.XDG_RUNTIME_DIR || stateDir, `open-eyes-${id}.sock`);
}

/** Where the daemon listens. */
export const socketPath = socketPathFor(stateDir);

export const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * An element an agent can act on. Inside an iframe, `url` is the iframe's document, and
 * `frame` the cross-origin frame whose session holds the node.
 */
export type Ref = { backendNodeId: number; label: string; frame?: string; url?: string };

/** Persisted between CLI invocations: each command is a short-lived process. */
export type State = {
  port: number;
  /** The agent's own window in the browser. */
  targetId?: string;
  /** Refs from the last snapshot, keyed by ref number. */
  refs: Record<string, Ref>;
  /** The document the refs belong to; a navigation makes them stale. */
  refsLoaderId?: string;
  /** Next ref number for this document; numbers are never reused within it. */
  nextRef?: number;
  /** Set while connected to the user's browser through the daemon (`open-eyes connect`). */
  daemonPid?: number;
  /** Show the token counter in the agent window (`open-eyes usage show`). */
  showTokens?: boolean;
  /** Who was last seen in control of the agent window, kept where page scripts cannot reach. */
  owner?: "agent" | "user";
};

const TARGET_ID = /^[0-9A-F]{32}$/i;

export function parsePort(value: unknown): number | undefined {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

/**
 * Reads the state file, keeping only well-formed fields. The file feeds values into
 * browser connections, so anything unexpected is dropped rather than trusted.
 */
export function parseState(raw: unknown): Omit<State, "port"> & { port?: number } {
  const saved = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const refs: Record<string, Ref> = {};
  if (saved.refs && typeof saved.refs === "object") {
    for (const [key, ref] of Object.entries(saved.refs as Record<string, Partial<Ref>>)) {
      if (/^\d+$/.test(key) && Number.isInteger(ref?.backendNodeId) && typeof ref?.label === "string") {
        refs[key] = { backendNodeId: ref.backendNodeId!, label: ref.label };
        if (typeof ref.frame === "string") refs[key].frame = ref.frame;
        if (typeof ref.url === "string") refs[key].url = ref.url;
      }
    }
  }
  return {
    port: parsePort(saved.port),
    targetId: typeof saved.targetId === "string" && TARGET_ID.test(saved.targetId) ? saved.targetId : undefined,
    refs,
    refsLoaderId: typeof saved.refsLoaderId === "string" && TARGET_ID.test(saved.refsLoaderId) ? saved.refsLoaderId : undefined,
    nextRef: Number.isInteger(saved.nextRef) && (saved.nextRef as number) > 0 ? (saved.nextRef as number) : undefined,
    daemonPid: Number.isInteger(saved.daemonPid) && (saved.daemonPid as number) > 0 ? (saved.daemonPid as number) : undefined,
    showTokens: saved.showTokens === true ? true : undefined,
    owner: saved.owner === "agent" || saved.owner === "user" ? saved.owner : undefined,
  };
}

export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function readState(file: string): ReturnType<typeof parseState> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // First run, or unreadable state: start fresh.
  }
  return parseState(raw);
}

/** Where a space keeps its agent window; only that space writes it. */
const windowFile = (name: string) => join(spaceDir(name), "window.json");

/** When a command last saved this space's agent window. */
export const windowSavedAt = () => statSync(windowFile(space()), { throwIfNoEntry: false })?.mtimeMs;

type Shared = { port?: number; daemonPid?: number; showTokens?: boolean };
const SHARED = ["port", "daemonPid", "showTokens"] as const;
/** Each shared field has its own file, so commands in different spaces changing different fields never race. */
const sharedFile = (key: keyof Shared) => join(stateDir, "shared", `${key}.json`);

function readSharedFields(saved: Shared): Shared {
  const fields: Record<string, unknown> = {};
  for (const key of SHARED) {
    try {
      fields[key] = JSON.parse(readFileSync(sharedFile(key), "utf8")).value;
    } catch {
      fields[key] = saved[key]; // Kept in state.json before 0.7.0.
    }
  }
  const { port, daemonPid, showTokens } = parseState(fields);
  return { port, daemonPid, showTokens };
}

/** The shared part as this command read it, so it writes back only what it changed itself. */
let readShared: Shared | undefined;

/** The state of space `name`: the browser connection is shared, the agent window its own. */
export function loadState(name = space()): State {
  const saved = readState(stateFile);
  // Before 0.7.0 the default space kept its window in state.json.
  const file = name === "default" && !existsSync(windowFile(name)) ? stateFile : windowFile(name);
  const { targetId, refs, refsLoaderId, nextRef, owner } = readState(file);
  if (process.env.OPEN_EYES_PORT && !parsePort(process.env.OPEN_EYES_PORT)) {
    throw new Error(`OPEN_EYES_PORT must be a port number, got "${process.env.OPEN_EYES_PORT}"`);
  }
  const shared = readSharedFields(saved);
  if (name === space()) readShared = shared;
  const port = parsePort(process.env.OPEN_EYES_PORT) ?? shared.port ?? 9222;
  return { port, daemonPid: shared.daemonPid, showTokens: shared.showTokens, targetId, refs, refsLoaderId, nextRef, owner };
}

/** Writes whole or not at all: a command reading at the same time never sees half a file. */
export function writeWhole(file: string, data: () => object): void {
  const temporary = `${file}.${process.pid}.tmp`;
  for (let tries = 1; ; tries++) {
    writeFileSync(temporary, JSON.stringify(data(), null, 2), { mode: 0o600 });
    try {
      return renameSync(temporary, file);
    } catch (error) {
      // Windows refuses to replace a file while another command reads it.
      if ((error as NodeJS.ErrnoException).code !== "EPERM" || tries === 50) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

/** Saves the agent window to the space's own file, and only the shared fields this command changed. */
export function saveState(state: State): void {
  const { port, daemonPid, showTokens, ...window } = state;
  mkdirSync(spaceDir(), { recursive: true, mode: 0o700 });
  writeWhole(windowFile(space()), () => window);
  const mine: Shared = { port, daemonPid, showTokens };
  const changed = SHARED.filter((key) => mine[key] !== readShared?.[key]);
  if (changed.length) mkdirSync(join(stateDir, "shared"), { recursive: true, mode: 0o700 });
  for (const key of changed) writeWhole(sharedFile(key), () => ({ value: mine[key] ?? null }));
}
