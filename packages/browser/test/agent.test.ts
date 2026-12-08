import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, describe, test } from "node:test";
import { CDP } from "../../../src/cdp.ts";

const BROWSER = join(
  process.env.OPEN_EYES_CHROMIUM_BUILD ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "open-eyes-browser"),
  "src",
  "out",
  "Default",
  "chrome",
);
const root = mkdtempSync(join(tmpdir(), "open-eyes-chromium-"));
const profile = join(root, "browser");
const CLI = join(import.meta.dirname, "..", "..", "..", "src", "cli.ts");
const PAGE = pathToFileURL(join(import.meta.dirname, "fixtures", "webdriver.html")).href;
const env = {
  ...process.env,
  OPEN_EYES_BROWSER_PROFILE: profile,
  OPEN_EYES_PORT: String(9900 + Math.floor(Math.random() * 90)),
  OPEN_EYES_SLOWMO: "0",
  OPEN_EYES_CONFIRM: "never",
  HOME: root,
  XDG_STATE_HOME: join(root, "state"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_RUNTIME_DIR: "",
};
const cli = async (...args: string[]) => (await promisify(execFile)(process.execPath, [CLI, ...args], { env })).stdout.trim();
const socket = join(profile, `open-eyes-browser-${createHash("sha256").update(profile).digest("hex").slice(0, 12)}.sock`);

describe("the CLI drives open-eyes Browser built on Chromium", { skip: !existsSync(BROWSER) && `no build at ${BROWSER}` }, () => {
  let browser: ChildProcess;

  before(async () => {
    // With a desktop portal running, the save prompt would wait for an answer nobody gives.
    mkdirSync(join(profile, "Default"), { recursive: true });
    writeFileSync(join(profile, "Default", "Preferences"), JSON.stringify({ download: { prompt_for_download: false } }));
    browser = spawn(BROWSER, [`--user-data-dir=${profile}`, "--ozone-platform=headless", "--window-size=1280,800", "--no-first-run", "--disable-popup-blocking", PAGE], { env, stdio: "ignore" });
    for (let i = 0; i < 200 && !(await cli("status")).startsWith("browser: open-eyes Browser"); i++) await sleep(100);
  });

  after(async () => {
    if (browser && browser.exitCode === null) {
      const exited = new Promise((resolve) => browser.once("exit", resolve));
      browser.kill();
      await exited;
    }
    rmSync(root, { recursive: true, force: true });
  });

  test("status names it, and page commands use it without flags", async () => {
    assert.match(await cli("status"), /^browser: open-eyes Browser\nagent window: none/);
    await cli("open", PAGE);
    assert.match(await cli("snapshot"), /Hello/);
    assert.match(await cli("status"), /agent window: file:.*webdriver\.html/);
  });

  test("only the agent's tab says it is automated, and no DevTools port is open", async () => {
    assert.equal(await cli("eval", "localStorage.getItem('user') + ' ' + navigator.webdriver"), "false true");
    assert.equal(existsSync(join(profile, "DevToolsActivePort")), false);
  });

  test("the agent sees only its own tabs, cannot reach the user's, and closes its own", async () => {
    const cdp = await CDP.connect(`unix:${socket}`);
    try {
      const targets = async () => (await cdp.send<{ targetInfos: { url: string }[] }>("Target.getTargets")).targetInfos.map((t) => t.url);
      assert.deepEqual(await targets(), [PAGE], "the user's own tab with the same page stays hidden");
      await assert.rejects(cdp.send("Target.attachToTarget", { targetId: "0".repeat(32), flatten: true }), /No target with given id found/);
      await assert.rejects(cdp.send("Browser.close"), /not available in open-eyes Browser/);
      assert.equal(await cli("close"), "closed the agent window");
      assert.deepEqual(await targets(), []);
    } finally {
      cdp.close();
    }
  });

  test("the socket is private", () => {
    assert.equal(statSync(socket).mode & 0o777, 0o600);
  });

  test("a message larger than 16 MiB closes the connection", { timeout: 10_000 }, async () => {
    const connection = createConnection(socket);
    const closed = new Promise((resolve) => connection.once("close", resolve));
    connection.on("error", () => {});
    connection.write("x".repeat((16 << 20) + 1));
    await closed;
  });

  test("the agent's downloads go where the user's do, and it cannot send them elsewhere", async () => {
    let releasePage = () => {};
    const server = createServer((request, response) => {
      if (request.url === "/file") return response.end("hello from open-eyes");
      if (request.url === "/after-handoff") return void (releasePage = () => response.end());
      response.setHeader("content-type", "text/html");
      if (request.url === "/mine") {
        return response.end(`<a href="/file" download="mine.txt">Mine</a><script>fetch("/after-handoff").then(() => { document.querySelector("a").click(); window.open("/child"); })</script>`);
      }
      response.end(request.url === "/child" ? `<a href="/file" download="notes.txt">Download notes</a>` : `<iframe src="/child"></iframe>`);
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const cdp = await CDP.connect(`unix:${socket}`);
    try {
      await cli("open", `http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      const line = (await cli("snapshot")).split("\n").find((l) => l.includes("Download notes")) ?? "";
      const saved = (await cli("click", line.match(/@\d+$/)?.[0] ?? "")).match(/\ndownloaded (.+)$/)?.[1] ?? "";
      assert.equal(dirname(saved), join(env.HOME, "Downloads"), "a download from a frame of the agent's tab is reported");
      assert.equal(readFileSync(saved, "utf8"), "hello from open-eyes");
      const elsewhere = /open-eyes Browser saves downloads where the user chose/;
      await assert.rejects(cdp.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: root }), elsewhere);
      await assert.rejects(cdp.send("Browser.setDownloadBehavior", { behavior: "default", browserContextId: "0".repeat(32) }), elsewhere);

      await cdp.send("Browser.setDownloadBehavior", { behavior: "default", eventsEnabled: true });
      let reported = false;
      cdp.on("Browser.downloadWillBegin", () => (reported = true));
      const asked = new Promise<void>((resolve) => server.on("request", (request) => request.url === "/after-handoff" && resolve()));
      const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mine` });
      await cdp.send("OpenEyes.handoff", { targetId, message: "Your turn" });
      await asked;
      releasePage();
      for (let i = 0; i < 50 && !existsSync(join(env.HOME, "Downloads", "mine.txt")); i++) await sleep(200);
      assert.ok(existsSync(join(env.HOME, "Downloads", "mine.txt")), "the download in the user's tab happened");
      assert.equal(reported, false, "the agent does not see a download in a tab the user controls");

      await sleep(1000);
      const targets = (await cdp.send<{ targetInfos: { url: string }[] }>("Target.getTargets")).targetInfos.map((t) => t.url);
      assert.ok(!targets.some((url) => url.endsWith("/child")), "a tab the user opens from a tab they control stays theirs");
    } finally {
      cdp.close();
      server.close();
    }
  });

  test("a download cut off by a takeover is reported as such", async () => {
    let requested: () => void = () => {};
    const started = new Promise<void>((resolve) => (requested = resolve));
    const slow: import("node:http").ServerResponse[] = [];
    const server = createServer((request, response) => {
      if (request.url !== "/slow") return response.end(`<a href="/slow">Slow file</a>`);
      response.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": "attachment; filename=slow.bin", "content-length": "1000000" });
      response.write("a".repeat(4096)); // Past MIME sniffing, so the download starts.
      slow.push(response);
      requested();
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const cdp = await CDP.connect(`unix:${socket}`);
    try {
      await cli("open", url, "--space", "slow");
      const line = (await cli("snapshot", "--space", "slow")).split("\n").find((l) => l.includes("Slow file")) ?? "";
      const clicking = cli("click", line.match(/@\d+$/)?.[0] ?? "", "--space", "slow");
      await started;
      for (let i = 0; i < 50 && !existsSync(join(env.HOME, "Downloads", "slow.bin.crdownload")); i++) await sleep(100);
      const { targetId } = (await cdp.send<{ targetInfos: { targetId: string; url: string }[] }>("Target.getTargets")).targetInfos.find((t) => t.url === url)!;
      await cdp.send("OpenEyes.handoff", { targetId, message: "Your turn" });
      assert.match(await clicking, /the user took control before the download of slow\.bin finished/);
    } finally {
      cdp.close();
      for (const response of slow) response.destroy();
      server.close();
    }
  });

  test("the agent reports its steps and cannot act once it hands control to the user", async () => {
    await cli("open", PAGE);
    const cdp = await CDP.connect(`unix:${socket}`);
    try {
      const { targetId } = (await cdp.send<{ targetInfos: { targetId: string; url: string }[] }>("Target.getTargets")).targetInfos.find((t) => t.url === PAGE)!;
      assert.deepEqual(await cdp.send("OpenEyes.step", { targetId, label: "looking" }), { owner: "agent" });
      const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
      const overlays = async () => {
        const { root } = await cdp.send<{ root: { nodeId: number } }>("DOM.getDocument", {}, sessionId);
        return (await cdp.send<{ nodeIds: number[] }>("DOM.querySelectorAll", { nodeId: root.nodeId, selector: "#__open_eyes__" }, sessionId)).nodeIds.length;
      };
      assert.equal(await overlays(), 1, "the agent shows what it does in the page");
      const move = () => cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, sessionId);
      await move();
      assert.deepEqual(await cdp.send("OpenEyes.handoff", { targetId, message: "Log in" }), { owner: "user" });
      for (let i = 0; i < 20 && (await overlays()); i++) await sleep(100);
      assert.equal(await overlays(), 0, "the browser takes the agent's overlay away");
      await assert.rejects(move(), /the user has taken control/);
      assert.deepEqual(await cdp.send("OpenEyes.step", { targetId, label: "looking" }), { owner: "user" });
      await assert.rejects(cli("press", "Tab"), /the user has taken control of the agent window/);
      assert.match(await cli("status"), /in control: the user/);
      assert.match(await cli("snapshot"), /^url: file:.*webdriver\.html\ntitle: ".*"[\s\S]*Hello/, "the agent can still read the page");
      assert.equal(await overlays(), 0, "and draws nothing in it");
      await assert.rejects(cdp.send("OpenEyes.step", { targetId: "0".repeat(32), label: "looking" }), /No target with given id found/);
    } finally {
      cdp.close();
    }
  });

  test("once the user has control, the agent can only read the tab", async () => {
    // Two sites, so the iframe runs in its own process with its own session.
    const server = createServer((request, response) => {
      response.setHeader("content-type", "text/html");
      response.end(request.url === "/child" ? "<input type=file>" : `<p>Top</p><iframe src="http://localhost:${port}/child"></iframe>`);
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    const cdp = await CDP.connect(`unix:${socket}`);
    try {
      const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
      const child = new Promise<string>((resolve) =>
        cdp.on("Target.attachedToTarget", ({ sessionId: session, targetInfo }) => targetInfo.type === "iframe" && resolve(session)),
      );
      await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
      await cdp.send("Page.enable", {}, sessionId);
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` }, sessionId);
      const frame = await child;
      await cdp.send("DOM.getDocument", {}, frame);

      assert.deepEqual(await cdp.send("OpenEyes.handoff", { targetId, message: "Your turn" }), { owner: "user" });
      const taken = /the user has taken control/;
      await assert.rejects(cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, frame), taken, "the iframe's session too");
      await assert.rejects(cdp.send("Runtime.evaluate", { expression: "document.title = 'agent'" }, sessionId), taken);
      const { root } = await cdp.send<{ root: { nodeId: number } }>("DOM.getDocument", {}, frame);
      const { nodeIds } = await cdp.send<{ nodeIds: number[] }>("DOM.querySelectorAll", { nodeId: root.nodeId, selector: "input" }, frame);
      await assert.rejects(cdp.send("DOM.setFileInputFiles", { files: ["/etc/hostname"], nodeId: nodeIds[0] }, frame), taken);
      await assert.rejects(cdp.send("Page.handleJavaScriptDialog", { accept: true }, sessionId), taken);
      await assert.rejects(cdp.send("Target.closeTarget", { targetId }), taken);

      const { frameTree } = await cdp.send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree", {}, sessionId);
      await assert.rejects(cdp.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "open-eyes" }, sessionId), taken);
      await assert.rejects(cdp.send("Runtime.evaluate", { expression: "1 + 1", contextId: 1 }, sessionId), taken, "no script in any world");
      await assert.rejects(cdp.send("Runtime.callFunctionOn", { functionDeclaration: "() => 1", executionContextId: 1 }, sessionId), taken);
      assert.ok((await cdp.send<{ cssLayoutViewport: object }>("Page.getLayoutMetrics", {}, sessionId)).cssLayoutViewport, "the viewport can be read");
      await assert.rejects(cdp.send("Runtime.evaluate", { expression: "1" }, "not-a-session"), /No session with given id found/);
    } finally {
      cdp.close();
      server.close();
    }
  });
});
