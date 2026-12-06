import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readAuditEntries } from "./audit.ts";
import { appEndpoint, browserVersion } from "./browser.ts";
import { isAlive, loadState, profileDir, stateDir } from "./state.ts";
import { readTotals } from "./usage.ts";

/** The native messaging host the side panel talks to. Chrome allows lower case, digits, dots and "_". */
export const HOST_NAME = "com.openeyes.panel";
export const extensionDir = join(dirname(fileURLToPath(import.meta.url)), "..", "extension");
const hostScript = join(stateDir, "panel-host");
const here = fileURLToPath(import.meta.url);
const cliPath = join(dirname(here), `cli${extname(here)}`);

export const MAX_REQUEST_BYTES = 1024;
/** Chrome's limit for one message from a host. */
export const MAX_REPLY_BYTES = 1024 * 1024;
const ENTRIES = 30;
const FIELD_CHARS = 300;

/** Chrome derives an extension's ID from the public key in its manifest. */
export function extensionId(key: string): string {
  const hex = createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 32);
  return [...hex].map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16))).join("");
}

export function encodeMessage(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(body.length);
  return Buffer.concat([length, body]);
}

export function messageReader(onMessage: (message: unknown) => void): (chunk: Buffer) => void {
  let buffered = Buffer.alloc(0);
  return (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4) {
      const length = buffered.readUInt32LE(0);
      if (length > MAX_REQUEST_BYTES) throw new Error(`a ${length}-byte request is more than the panel sends`);
      if (buffered.length < 4 + length) return;
      onMessage(JSON.parse(buffered.subarray(4, 4 + length).toString("utf8")));
      buffered = buffered.subarray(4 + length);
    }
  };
}

export type Activity = {
  browser: string | null;
  error?: string;
  entries: { time: string; action: string; target?: string; outcome: string; detail?: string }[];
  tokens: number;
  actions: number;
};

const short = (text?: string) => (text && text.length > FIELD_CHARS ? `${text.slice(0, FIELD_CHARS)}…` : text);

export async function activity(): Promise<Activity> {
  const browser = short((await agentBrowser().catch(() => null)) ?? undefined) ?? null;
  let recorded: ReturnType<typeof readAuditEntries> = [];
  let error: string | undefined;
  try {
    recorded = readAuditEntries(ENTRIES);
  } catch (failure) {
    error = `could not read the audit log: ${(failure as Error).message}`;
  }
  const entries = recorded.map(({ time, action, target, outcome, detail }) => ({
    time,
    action,
    target: short(target),
    outcome,
    detail: short(detail),
  }));
  const reply: Activity = { browser, entries, ...readTotals(), ...(error && { error: short(error) }) };
  while (encodeMessage(reply).length > MAX_REPLY_BYTES && reply.entries.length) reply.entries.shift();
  return reply;
}

async function agentBrowser(): Promise<string | null> {
  const state = loadState();
  if (state.daemonPid) return isAlive(state.daemonPid) ? "your everyday browser" : null; // As commands do: reconnect first.
  // The panel asks every second, so it never waits long on a slow browser.
  const version = await browserVersion(state.port, AbortSignal.timeout(2000)).catch(() => undefined);
  if (version) return `${version.Browser} on port ${state.port}`;
  return (await appEndpoint()) ? "open-eyes Browser" : null;
}

export function runPanelHost(): void {
  const read = messageReader(async () => {
    process.stdout.write(encodeMessage(await activity()));
  });
  process.stdin.on("data", (chunk: Buffer) => {
    try {
      read(chunk);
    } catch {
      process.exit(1);
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

function hostDirs(): string[] {
  const home = homedir();
  if (process.platform === "darwin") {
    const support = join(home, "Library", "Application Support");
    return ["Google/Chrome", "Chromium", "BraveSoftware/Brave-Browser", "Microsoft Edge"].map((dir) => join(support, dir));
  }
  const config = process.env.XDG_CONFIG_HOME ?? join(home, ".config");
  return ["google-chrome", "chromium", "BraveSoftware/Brave-Browser", "microsoft-edge"].map((dir) => join(config, dir));
}

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

export function installHost(): string[] {
  if (process.platform === "win32") throw new Error("the open-eyes extension does not support Windows yet");
  const browsers = hostDirs().filter((dir) => existsSync(dir));
  registerHost(browsers);
  return browsers;
}

/** Lets the extension's panel start the host from each of these browser folders. */
export function registerHost(browserDirs: string[]): void {
  const { key } = JSON.parse(readFileSync(join(extensionDir, "manifest.json"), "utf8")) as { key: string };
  // Chrome starts the host with its own environment: keep the state folder this open-eyes uses.
  const env = process.env.XDG_STATE_HOME ? `XDG_STATE_HOME=${quote(process.env.XDG_STATE_HOME)} ` : "";
  const command = [process.execPath, cliPath, "__panel-host"].map(quote).join(" ");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(hostScript, `#!/bin/sh\n${env}exec ${command}\n`, { mode: 0o700 });
  const manifest = {
    name: HOST_NAME,
    description: "open-eyes activity for the side panel; it only reads open-eyes' own logs",
    path: hostScript,
    type: "stdio",
    allowed_origins: [`chrome-extension://${extensionId(key)}/`],
  };
  for (const dir of browserDirs) {
    mkdirSync(join(dir, "NativeMessagingHosts"), { recursive: true });
    writeFileSync(join(dir, "NativeMessagingHosts", `${HOST_NAME}.json`), `${JSON.stringify(manifest, null, 2)}\n`);
  }
}

export function uninstallHost(): string[] {
  const removed = [...hostDirs(), profileDir]
    .map((dir) => join(dir, "NativeMessagingHosts", `${HOST_NAME}.json`))
    .filter((file) => existsSync(file));
  for (const file of removed) rmSync(file);
  rmSync(hostScript, { force: true });
  return removed.map((file) => dirname(dirname(file)));
}
