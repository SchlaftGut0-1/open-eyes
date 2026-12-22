import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { CDP } from "../src/cdp.ts";

test("a request nobody answers fails instead of waiting forever", async () => {
  const dir = mkdtempSync(join(tmpdir(), "open-eyes-cdp-"));
  const path = process.platform === "win32" ? `\\\\.\\pipe\\open-eyes-cdp-${process.pid}` : join(dir, "silent.sock");
  // Like a page stuck in an endless script: the connection is there, no answer comes.
  const sockets: Socket[] = [];
  const server = createServer((socket) => void sockets.push(socket));
  await new Promise<void>((resolve) => server.listen(path, resolve));
  const saved = CDP.replyTimeoutMs;
  CDP.replyTimeoutMs = 200;
  const cdp = await CDP.connect(`unix:${path}`);
  try {
    await assert.rejects(cdp.send("Runtime.evaluate", { expression: "1" }), /the page stopped responding \(no answer to Runtime\.evaluate in 0\.2s\)/);
  } finally {
    CDP.replyTimeoutMs = saved;
    cdp.close();
    for (const socket of sockets) socket.destroy();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const [name, end] of [
  ["closed by this side", (cdp: CDP) => cdp.close()],
  ["dropped by the other side", (_: CDP, sockets: Socket[]) => sockets.forEach((socket) => socket.destroy())],
] as const) {
  test(`a connection ${name} fails what is pending, and what is sent afterwards, at once`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "open-eyes-cdp-"));
    const path = process.platform === "win32" ? `\\\\.\\pipe\\open-eyes-cdp-closed-${process.pid}` : join(dir, "silent.sock");
    const sockets: Socket[] = [];
    const server = createServer((socket) => void sockets.push(socket.resume()));
    await new Promise<void>((resolve) => server.listen(path, resolve));
    const saved = CDP.replyTimeoutMs;
    CDP.replyTimeoutMs = 3000;
    const cdp = await CDP.connect(`unix:${path}`);
    const timers = () => process.getActiveResourcesInfo().filter((type) => type === "Timeout").length;
    try {
      const before = timers();
      const pending = [cdp.send("Runtime.evaluate"), cdp.send("Page.getFrameTree")];
      while (!sockets.length) await sleep(10);
      end(cdp, sockets);
      await assert.rejects(pending[0], { message: "connection closed during Runtime.evaluate" });
      await assert.rejects(pending[1], { message: "connection closed during Page.getFrameTree" });
      const started = Date.now();
      await assert.rejects(cdp.send("Browser.setDownloadBehavior"), /connection closed/);
      assert.ok(Date.now() - started < 1000, `failed after ${Date.now() - started} ms`);
      assert.equal(timers(), before, "no timer is left to keep the process alive");
    } finally {
      CDP.replyTimeoutMs = saved;
      cdp.close();
      for (const socket of sockets) socket.destroy();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
