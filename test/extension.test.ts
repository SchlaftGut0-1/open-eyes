import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// state.ts reads the folders when it loads, so set them first.
const root = mkdtempSync(join(tmpdir(), "open-eyes-extension-"));
process.env.XDG_STATE_HOME = join(root, "state");
process.env.XDG_CONFIG_HOME = join(root, "config");
process.env.XDG_DATA_HOME = join(root, "data");
process.env.OPEN_EYES_PORT = "9"; // Nothing listens there: no browser.
const { activity, encodeMessage, extensionDir, extensionId, installHost, MAX_REPLY_BYTES, messageReader, registerHost, uninstallHost } = await import("../src/extension.ts");
const stateDir = join(root, "state", "open-eyes");

test("the extension's ID comes from the key in its manifest, as Chrome computes it", () => {
  const { key } = JSON.parse(readFileSync(join(extensionDir, "manifest.json"), "utf8"));
  assert.equal(extensionId(key), "mmnldkbgfnkjhhlacemfcglgabkefede");
});

test("the extension has the version of the package it ships in", () => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  // Chrome takes only numbers: a pre-release such as 0.8.0-beta.1 ships as 0.8.0.
  assert.equal(JSON.parse(readFileSync(join(extensionDir, "manifest.json"), "utf8")).version, version.split("-")[0]);
});

test("messages are length-prefixed both ways, also split across reads", () => {
  const got: unknown[] = [];
  const read = messageReader((message) => got.push(message));
  const both = Buffer.concat([encodeMessage({ want: "activity" }), encodeMessage({ want: "activity", n: 2 })]);
  read(both.subarray(0, 3));
  read(both.subarray(3, 20));
  read(both.subarray(20));
  assert.deepEqual(got, [{ want: "activity" }, { want: "activity", n: 2 }]);
  assert.throws(() => read(encodeMessage({ big: "x".repeat(2000) })), /more than the panel sends/);
});

test("activity shows open-eyes' own log, trimmed to fit one message", async () => {
  mkdirSync(stateDir, { recursive: true });
  const line = (i: number) => JSON.stringify({ time: new Date(i * 1000).toISOString(), action: "click", target: "x".repeat(1000), outcome: i % 2 ? "ok" : "denied" });
  writeFileSync(join(stateDir, "audit.log"), `${Array.from({ length: 40 }, (_, i) => line(i)).join("\n")}\nnot json\n`);
  writeFileSync(join(stateDir, "usage-totals.json"), JSON.stringify({ tokens: 1234, actions: 7 }));
  const reply = await activity();
  assert.equal(reply.browser, null);
  assert.equal(reply.tokens, 1234);
  assert.equal(reply.actions, 7);
  assert.equal(reply.entries.length, 29, "the last 30 lines, without the broken one");
  assert.equal(reply.entries.at(-1)!.outcome, "ok");
  assert.ok(reply.entries[0].target!.length <= 301);
  assert.ok(encodeMessage(reply).length <= MAX_REPLY_BYTES);
});

test("the panel reads only the end of a long log", async () => {
  const { readAuditEntries } = await import("../src/audit.ts");
  const line = (i: number) => JSON.stringify({ time: new Date(i * 1000).toISOString(), action: `step ${i}`, outcome: "ok" });
  writeFileSync(join(stateDir, "audit.log"), `${Array.from({ length: 5000 }, (_, i) => line(i)).join("\n")}\n`);
  const entries = readAuditEntries(3, 300);
  assert.deepEqual(entries.map((e) => e.action), ["step 4997", "step 4998", "step 4999"]);
  assert.ok(readAuditEntries(30, 300).every((e) => e.action.startsWith("step ")), "a line cut by the start is dropped");
});

test("a log that cannot be read is reported, not shown as empty", { skip: process.platform === "win32" && "file modes" }, async () => {
  const { chmodSync } = await import("node:fs");
  chmodSync(join(stateDir, "audit.log"), 0);
  try {
    const reply = await activity();
    if (process.getuid?.() !== 0) assert.match(reply.error ?? "", /could not read the audit log/);
  } finally {
    chmodSync(join(stateDir, "audit.log"), 0o600);
  }
});

test("a damaged usage record does not stop the panel", async () => {
  const { writeFileSync, rmSync } = await import("node:fs");
  rmSync(join(stateDir, "usage-totals.json"), { force: true });
  writeFileSync(join(stateDir, "usage.log"), 'null\n{"tokens":5}\n');
  try {
    assert.equal((await activity()).tokens, 5);
  } finally {
    rmSync(join(stateDir, "usage.log"));
    writeFileSync(join(stateDir, "usage-totals.json"), JSON.stringify({ tokens: 1234, actions: 7 }));
  }
});

test("something else answering on the port does not stop the panel", async () => {
  const server = createServer((_, response) => response.end("{}"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.OPEN_EYES_PORT = String((server.address() as AddressInfo).port);
  try {
    assert.equal((await activity()).browser, null);
    process.env.OPEN_EYES_PORT = "not-a-port";
    assert.equal((await activity()).browser, null);
  } finally {
    process.env.OPEN_EYES_PORT = "9";
    server.close();
  }
});

test("the host answers the panel over stdin and stdout", async () => {
  const host = spawn(process.execPath, [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "__panel-host"], { env: process.env });
  const chunks: Buffer[] = [];
  host.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  host.stdin.write(encodeMessage({ want: "activity" }));
  while (Buffer.concat(chunks).length < 4 || Buffer.concat(chunks).length < 4 + Buffer.concat(chunks).readUInt32LE(0)) await once(host.stdout, "data");
  const reply = JSON.parse(Buffer.concat(chunks).subarray(4).toString("utf8"));
  assert.equal(reply.tokens, 1234);
  host.stdin.end();
  assert.deepEqual(await once(host, "exit"), [0, null]);
});

test("install registers the host only with the browsers this user has, and uninstall removes it", { skip: process.platform !== "linux" && "the folders are checked on Linux" }, async () => {
  mkdirSync(join(root, "config", "chromium"), { recursive: true });
  assert.deepEqual(installHost(), [join(root, "config", "chromium")]);
  const manifest = JSON.parse(readFileSync(join(root, "config", "chromium", "NativeMessagingHosts", "com.openeyes.panel.json"), "utf8"));
  assert.deepEqual(manifest.allowed_origins, ["chrome-extension://mmnldkbgfnkjhhlacemfcglgabkefede/"]);
  assert.match(readFileSync(manifest.path, "utf8"), /^#!\/bin\/sh\nXDG_STATE_HOME='[^']+' exec '[^']+' '[^']+\/src\/cli\.ts' '__panel-host'\n$/);
  assert.ok(!existsSync(join(root, "config", "google-chrome")));
  const { profileDir } = await import("../src/state.ts");
  registerHost([profileDir]);
  assert.deepEqual(uninstallHost(), [join(root, "config", "chromium"), profileDir], "also the open-eyes profile, where launch registers it");
  assert.ok(!existsSync(manifest.path));
});

async function launchFake(data: string) {
  const fake = join(root, "fake-browser.mjs");
  writeFileSync(
    fake,
    `#!${process.execPath}
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const port = Number(args.find((arg) => arg.startsWith("--remote-debugging-port=")).split("=")[1]);
writeFileSync(process.env.FAKE_ARGS, JSON.stringify({ pid: process.pid, args }));
const reply = JSON.stringify({ Browser: "Fake/1", webSocketDebuggerUrl: \`ws://127.0.0.1:\${port}/devtools/browser/x\` });
createServer((request, response) => response.end(reply)).listen(port, "127.0.0.1");
setTimeout(() => process.exit(0), 30000);
`,
  );
  chmodSync(fake, 0o755);
  const free = createServer().listen(0, "127.0.0.1");
  await once(free, "listening");
  const { port } = free.address() as AddressInfo;
  free.close();
  const argsFile = join(root, "fake-args.json");
  rmSync(argsFile, { force: true });
  const env = { ...process.env, XDG_DATA_HOME: data, OPEN_EYES_BROWSER: fake, OPEN_EYES_PORT: String(port), FAKE_ARGS: argsFile };
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const { stderr } = await new Promise<{ stderr: string }>((resolve, reject) =>
    execFile(process.execPath, [cli, "launch"], { env }, (error, _out, stderr) => (error ? reject(error) : resolve({ stderr }))),
  );
  const { pid, args } = JSON.parse(readFileSync(argsFile, "utf8")) as { pid: number; args: string[] };
  process.kill(pid);
  return { stderr, args, profile: join(data, "open-eyes", "profile") };
}

test("launch loads the side panel in the browser it opens and registers its helper there", { skip: process.platform === "win32" && "no panel on Windows" }, async () => {
  const { args, profile } = await launchFake(join(root, "launch-data"));
  assert.ok(args.includes(`--load-extension=${extensionDir}`), args.join(" "));
  const manifest = JSON.parse(readFileSync(join(profile, "NativeMessagingHosts", "com.openeyes.panel.json"), "utf8"));
  assert.deepEqual(manifest.allowed_origins, ["chrome-extension://mmnldkbgfnkjhhlacemfcglgabkefede/"]);
});

test("launch still opens the browser, and says why, when the helper cannot be registered", { skip: process.platform === "win32" && "no panel on Windows" }, async () => {
  const data = join(root, "blocked-data");
  mkdirSync(join(data, "open-eyes", "profile"), { recursive: true });
  writeFileSync(join(data, "open-eyes", "profile", "NativeMessagingHosts"), "a file where the folder goes");
  const { stderr, args } = await launchFake(data);
  assert.match(stderr, /the side panel will not work: could not register its helper/);
  assert.ok(args.some((arg) => arg.startsWith("--remote-debugging-port=")));
});
