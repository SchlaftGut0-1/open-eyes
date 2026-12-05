import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// state.ts reads the folders when it loads, so set them first.
const root = mkdtempSync(join(tmpdir(), "open-eyes-extension-"));
process.env.XDG_STATE_HOME = join(root, "state");
process.env.XDG_CONFIG_HOME = join(root, "config");
process.env.OPEN_EYES_PORT = "9"; // Nothing listens there: no browser.
const { activity, encodeMessage, extensionDir, extensionId, installHost, MAX_REPLY_BYTES, messageReader, uninstallHost } = await import("../src/extension.ts");
const stateDir = join(root, "state", "open-eyes");

test("the extension's ID comes from the key in its manifest, as Chrome computes it", () => {
  const { key } = JSON.parse(readFileSync(join(extensionDir, "manifest.json"), "utf8"));
  assert.equal(extensionId(key), "mmnldkbgfnkjhhlacemfcglgabkefede");
});

test("the extension has the version of the package it ships in", () => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(JSON.parse(readFileSync(join(extensionDir, "manifest.json"), "utf8")).version, version);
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
  const line = (i: number) => JSON.stringify({ time: new Date(i * 1000).toISOString(), action: "click", target: "x".repeat(100_000), outcome: i % 2 ? "ok" : "denied" });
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

test("install registers the host only with the browsers this user has, and uninstall removes it", { skip: process.platform !== "linux" && "the folders are checked on Linux" }, () => {
  mkdirSync(join(root, "config", "chromium"), { recursive: true });
  assert.deepEqual(installHost(), [join(root, "config", "chromium")]);
  const manifest = JSON.parse(readFileSync(join(root, "config", "chromium", "NativeMessagingHosts", "com.openeyes.panel.json"), "utf8"));
  assert.deepEqual(manifest.allowed_origins, ["chrome-extension://mmnldkbgfnkjhhlacemfcglgabkefede/"]);
  assert.match(readFileSync(manifest.path, "utf8"), /^#!\/bin\/sh\nXDG_STATE_HOME='[^']+' exec '[^']+' '[^']+\/src\/cli\.ts' '__panel-host'\n$/);
  assert.ok(!existsSync(join(root, "config", "google-chrome")));
  assert.deepEqual(uninstallHost(), [join(root, "config", "chromium")]);
  assert.ok(!existsSync(manifest.path));
});
