import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { once } from "node:events";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { browserVersion, findBrowser } from "../src/browser.ts";
import { CDP } from "../src/cdp.ts";
import { OVERLAY_STATE } from "../src/overlay.ts";

const execFileAsync = promisify(execFile);
const CLI = join(import.meta.dirname, "..", "src", "cli.ts");
const fixture = (name: string) => pathToFileURL(join(import.meta.dirname, "fixtures", name)).href;

// macOS limits socket paths to 103 characters, and its own temp folder takes half of them.
const root = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "open-eyes-e2e-"));
const port = 9400 + Math.floor(Math.random() * 500);
const env = {
  ...process.env,
  OPEN_EYES_PORT: String(port),
  OPEN_EYES_SLOWMO: "0",
  XDG_STATE_HOME: join(root, "state"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_CONFIG_HOME: join(root, "config"),
  OPEN_EYES_DOWNLOADS: join(root, "downloads"),
  OPEN_EYES_CONFIRM: "never", // Tests that need approvals turn it on.
};

async function cli(...args: string[]): Promise<string> {
  return cliWith({}, ...args);
}

async function cliWith(extra: Record<string, string>, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(process.execPath, [CLI, ...args], { env: { ...env, ...extra } });
  return stdout.trim();
}

async function cliError(...args: string[]): Promise<string> {
  return cliErrorWith({}, ...args);
}

async function cliErrorWith(extra: Record<string, string>, ...args: string[]): Promise<string> {
  try {
    await cliWith(extra, ...args);
  } catch (error) {
    return (error as { stderr: string }).stderr.trim();
  }
  throw new Error(`expected "open-eyes ${args.join(" ")}" to fail`);
}

const refLine = (snapshot: string) => snapshot.split("\n").find((l) => / @\d+$/.test(l));

const refOf = (snapshot: string, entry: string) => {
  const line = snapshot.split("\n").find((l) => l.includes(entry));
  const ref = line?.match(/@\d+$/)?.[0];
  if (!ref) throw new Error(`no ref for ${entry} in:\n${snapshot}`);
  return ref;
};

async function until<T>(check: () => Promise<T>, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check().catch(() => undefined);
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Acts as the human: a separate DevTools connection to the agent window with real clicks. */
async function humanAt(): Promise<{
  evaluate: (expression: string) => Promise<any>;
  /** Evaluates in open-eyes' isolated world, where the overlay lives. */
  overlay: (expression: string) => Promise<any>;
  click: (part: string) => Promise<void>;
  question: () => Promise<string>;
  /** When the open question's dialog appeared. */
  questionAt: () => Promise<number>;
  answer: (accept: boolean) => Promise<unknown>;
  dialogs: () => number;
  navigate: (url: string) => Promise<void>;
  send: (method: string, params?: object) => Promise<any>;
  close: () => void;
}> {
  const { targetId } = JSON.parse(readFileSync(join(env.XDG_STATE_HOME, "open-eyes", "window.json"), "utf8"));
  const cdp = await CDP.connect((await browserVersion(port))!.webSocketDebuggerUrl);
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  // Only a session that saw the dialog open can answer it, so this listens before anything asks.
  let dialog: { message: string; at: number } | undefined;
  let dialogs = 0;
  cdp.on("Page.javascriptDialogOpening", ({ message }, session) => session === sessionId && (dialogs++, (dialog = { message, at: Date.now() })));
  cdp.on("Page.javascriptDialogClosed", (_, session) => session === sessionId && (dialog = undefined));
  await cdp.send("Page.enable", {}, sessionId);
  const opened = () => until(async () => (dialog?.message.startsWith("open-eyes:") ? dialog : undefined), "the question") as Promise<{ message: string; at: number }>;
  const answer = (accept: boolean) => {
    dialog = undefined;
    return cdp.send("Page.handleJavaScriptDialog", { accept }, sessionId);
  };
  const evaluate = async (expression: string, contextId?: number) =>
    (await cdp.send("Runtime.evaluate", { expression, returnByValue: true, contextId }, sessionId)).result.value;
  // Asking for the world by name returns open-eyes' own, with its state.
  const overlay = async (expression: string) => {
    const { frameTree } = await cdp.send("Page.getFrameTree", {}, sessionId);
    const world = await cdp.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "open-eyes" }, sessionId);
    return evaluate(expression, world.executionContextId);
  };
  const part = (name: string) => `${OVERLAY_STATE}?.root?.querySelector('[data-part="${name}"]')`;
  return {
    evaluate,
    overlay,
    question: async () => (await opened()).message,
    questionAt: async () => (await opened()).at,
    answer,
    dialogs: () => dialogs,
    async click(name) {
      if (name === "allow" || name === "deny") {
        const { at } = await opened();
        await sleep(Math.max(0, at + 1100 - Date.now()));
        await answer(name === "allow");
        return;
      }
      const point = await until(
        () => overlay(`(() => { const el = ${part(name)}; if (!el?.checkVisibility()) return null;
          const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`),
        `the overlay "${name}" button`,
      );
      for (const type of ["mousePressed", "mouseReleased"]) {
        await cdp.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 }, sessionId);
      }
    },
    async navigate(url) {
      await cdp.send("Page.navigate", { url }, sessionId);
      await until(() => evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === "complete"`), url);
    },
    send: (method, params = {}) => cdp.send(method, params, sessionId),
    close: () => cdp.close(),
  };
}

describe("open-eyes against a real browser", { skip: findBrowser() || process.env.CI ? false : "no Chromium-based browser" }, () => {
  before(() => cli("launch", "--headless"));

  after(async () => {
    const version = await browserVersion(port);
    if (version) {
      const cdp = await CDP.connect(version.webSocketDebuggerUrl);
      await cdp.send("Browser.close").catch(() => {}); // The connection drops as it closes.
      cdp.close();
      // Chromium keeps writing its profile while shutting down; wait before deleting it.
      for (let i = 0; i < 50 && (await browserVersion(port)); i++) await sleep(100);
      await sleep(500);
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  test("snapshot lists the page with refs, without the overlay", async () => {
    await cli("open", fixture("form.html"));
    const snapshot = await cli("snapshot");
    assert.match(snapshot, /^title: "Test form"$/m);
    assert.match(snapshot, /heading Sign up/);
    assert.match(snapshot, /textbox Name @\d+/);
    assert.match(snapshot, /link Next page @\d+/);
    const body = snapshot.split("\n\n")[1];
    assert.doesNotMatch(body, /open-eyes/, "the overlay must stay out of the snapshot");
  });

  test("fill, check and click drive the page", async () => {
    const snapshot = await cli("snapshot");
    await cli("fill", refOf(snapshot, 'textbox Name'), "Ana");
    await cli("click", refOf(snapshot, 'checkbox Accept terms'));
    await cli("click", refOf(snapshot, 'button Send'));
    assert.equal(await cli("eval", "document.getElementById('out').textContent"), "Hello, Ana (accepted)");
  });

  test("refs stay stable and actions report what changed", async () => {
    await cli("open", fixture("form.html"));
    const first = await cli("snapshot");
    const send = refOf(first, 'button Send');

    assert.match(await cli("fill", refOf(first, 'textbox Name'), "Bo"), /changes:\n.*value=Bo/s);
    assert.match(await cli("click", send), /clicked button "Send"\nchanges:\n.*\+ "Hello, Bo"/s);

    assert.equal(refOf(await cli("snapshot"), 'button Send'), send);
    assert.match(await cli("snapshot", "--diff"), /no changes since the last snapshot/);
  });

  test("snapshots can be searched, scoped and paged", async () => {
    const all = await cli("snapshot");
    const found = await cli("snapshot", "--find", "terms");
    assert.match(found, /checkbox Accept terms/);
    assert.doesNotMatch(found, /heading Sign up/);

    const name = refOf(all, 'textbox Name');
    const scoped = (await cli("snapshot", "--scope", name)).split("\n\n")[1];
    assert.match(scoped, new RegExp(`^textbox Name.* ${name}`));
    assert.doesNotMatch(scoped, /button/);

    assert.match(await cli("snapshot", "--limit", "2"), /page 1 of \d+ .*next: --page 2/);
    assert.match(await cli("snapshot", "--limit", "2", "--page", "2"), /page 2 of/);
    assert.match(await cliError("snapshot", "--bogus"), /unknown snapshot option/);
  });

  test("refs from a page that is gone are rejected", async () => {
    const snapshot = await cli("snapshot");
    const name = refOf(snapshot, 'textbox Name');
    assert.match(await cli("click", refOf(snapshot, 'link Next page')), /the page changed to .*second\.html/);
    assert.match(await cliError("fill", name, "x"), /no longer loaded/);
    assert.match(await cliError("click", "@999"), /unknown ref/);
  });

  test("run executes a multi-step script", async () => {
    const script = join(root, "script.js");
    writeFileSync(
      script,
      `await page.goto(${JSON.stringify(fixture("second.html"))});
       const snap = await page.snapshot();
       await page.fill(snap.match(/textbox Search (@\\d+)/)[1], "open-eyes");
       return page.eval("document.querySelector('input').value");`,
    );
    assert.equal(await cli("run", script), "open-eyes");
  });

  test("the user can take control, and the agent waits for them", async () => {
    await cli("open", fixture("form.html"));
    const snapshot = await cli("snapshot");
    const send = refOf(snapshot, 'button Send');
    const human = await humanAt();
    try {
      await human.click("take");
      assert.match(await cliError("click", send), /taken control/);
      assert.match(await cliError("eval", "document.title = 'changed'"), /taken control/);
      assert.match(await cliError("close"), /taken control/);
      assert.match(await cli("status"), /in control: the user/);
      assert.notEqual(await human.evaluate("document.title"), "changed");

      const waiting = cli("wait", "--timeout", "20");
      await sleep(1000);
      await human.click("back");
      assert.match(await waiting, /handed control back/);
      assert.match(await cli("click", send), /clicked/);
    } finally {
      human.close();
    }
  });

  test("page scripts cannot take control or reach the overlay", async () => {
    const human = await humanAt();
    try {
      // The page sees the overlay's element but neither its buttons nor its state.
      assert.equal(await human.evaluate(`document.getElementById("__open_eyes__")?.shadowRoot ?? "closed"`), "closed");
      assert.equal(await human.evaluate(`typeof ${OVERLAY_STATE}`), "undefined");
      await human.evaluate(`${OVERLAY_STATE} = window.__openEyes = { owner: "user" }; sessionStorage.setItem("open-eyes:owner", "agent")`);
      assert.match(await cli("status"), /in control: the agent/);
    } finally {
      human.close();
    }
  });

  test("handoff asks the user for help and survives their navigation", async () => {
    const human = await humanAt();
    try {
      const asking = cli("handoff", "Please log in", "--timeout", "30");
      const message = `${OVERLAY_STATE}?.root?.querySelector('[data-part="message"]')?.textContent`;
      const asked = async () => (await human.overlay(message)) === "Please log in";
      await until(asked, "the handoff panel");

      await human.navigate(fixture("second.html"));
      // The navigation wiped the page; the waiting agent must put the user back in control.
      await until(asked, "the handoff panel after navigating");

      await human.click("back");
      assert.match(await asking, /handed control back; now on .*second\.html/);
    } finally {
      human.close();
    }
  });

  test("launch keeps to the browser already on the port, which the other commands use", async () => {
    assert.match(await cliWith({ OPEN_EYES_BROWSER: "" }, "launch"), /browser already running on port/);
  });

  test("connect drives a browser through the daemon, and disconnect stops it", async () => {
    const endpoint = (await browserVersion(port))!.webSocketDebuggerUrl;
    assert.match(await cli("connect", "--endpoint", endpoint), /connected to .*Chrome/);
    const daemonPid = JSON.parse(readFileSync(join(env.XDG_STATE_HOME, "open-eyes", "shared", "daemonPid.json"), "utf8")).value;
    assert.ok(daemonPid > 0);
    try {
      assert.match(await cli("status"), /connected through the open-eyes daemon/);
      await cli("open", fixture("form.html"));
      const snapshot = await cli("snapshot");
      await cli("fill", refOf(snapshot, 'textbox Name'), "Daemon");
      assert.match(await cli("click", refOf(snapshot, 'button Send')), /Hello, Daemon/);
      assert.match(await cliError("connect", "--endpoint", endpoint), /already connected/);
      // Download events are browser-wide: the daemon must pass them on.
      await cli("open", fixture("files.html"));
      assert.match(await cli("click", refOf(await cli("snapshot"), "link Download notes")), /downloaded .*notes/);
      // Spaces work through the daemon too, each in its own window.
      await Promise.all([cli("open", fixture("form.html")), cli("open", fixture("links.html"), "--space", "a"), cli("open", fixture("search.html"), "--space", "b")]);
      assert.match(await cli("spaces"), /^a: file:.*links\.html$/m);
      // Many clients at once through the one connection: each gets answers from its own window.
      const titles = { default: "Test form", a: "Links", b: "Search" };
      const asked = Object.keys(titles).flatMap((space) => Array.from({ length: 6 }, () => space as keyof typeof titles));
      const answers = await Promise.all(asked.map((space) => cli("eval", "document.title", "--space", space)));
      assert.deepEqual(answers, asked.map((space) => titles[space]));
    } finally {
      assert.match(await cli("disconnect"), /disconnected/);
    }
    assert.throws(() => process.kill(daemonPid, 0), "the daemon should have exited");
    await until(async () => {
      const pages = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { url: string }[];
      return !pages.some((p) => /fixtures\/(form|links|search)\.html$/.test(p.url));
    }, "disconnect to close every space's window");
    assert.doesNotMatch(await cli("spaces"), /^a:/m);
    assert.match(await cli("status"), new RegExp(`on port ${port}`));
  });

  test("connect refuses endpoints on other machines", async () => {
    assert.match(await cliError("connect", "--endpoint", "ws://example.com:9222/devtools/browser/x"), /non-local/);
  });

  test("the policy keeps the agent off sites it does not allow", async () => {
    await cli("open", fixture("form.html"));
    try {
      await cli("policy", "block", "example.com");
      assert.match(await cliError("open", "https://www.example.com/"), /www\.example\.com is blocked/);

      await cli("policy", "allow", "example.org");
      assert.match(await cliError("snapshot"), /not in your open-eyes allow list/);
      assert.match(await cliError("open", fixture("second.html")), /not in your open-eyes allow list/);
    } finally {
      await cli("policy", "reset");
    }
    assert.match(await cli("snapshot"), /heading Sign up/);
  });

  test("risky actions wait for the user to allow them on screen", async () => {
    const ask = { OPEN_EYES_CONFIRM: "risky" };
    await cli("open", fixture("form.html"));
    const snapshot = await cli("snapshot");
    const human = await humanAt();
    try {
      // Not risky: goes through without asking.
      await cliWith(ask, "click", refOf(snapshot, 'checkbox Accept terms'));

      const sending = cliWith(ask, "click", refOf(snapshot, 'button Send'));
      await human.click("allow");
      assert.match(await sending, /clicked button "Send"/);
      // The log says which actions the user allowed, and only those.
      const [terms, send] = (await cli("log", "--limit", "2")).split("\n");
      assert.match(terms, /OK +click {2}checkbox "Accept terms"/);
      assert.doesNotMatch(terms, /the user allowed/);
      assert.match(send, /OK +click {2}button "Send" .*\(the user allowed: click button "Send"\)/);

      const again = cliErrorWith(ask, "click", refOf(snapshot, 'button Send'));
      await human.click("deny");
      assert.match(await again, /the user denied: click button "Send"/);

      const password = cliWith(ask, "fill", refOf(snapshot, 'textbox Password'), "hunter2-secret");
      await human.click("allow");
      assert.match(await password, /filled textbox "Password"/);

    } finally {
      human.close();
    }
  });

  test("an approved Enter still reaches the field that had focus", async () => {
    const ask = { OPEN_EYES_CONFIRM: "risky" };
    await cli("open", fixture("search.html"));
    await cli("fill", refOf(await cli("snapshot"), 'textbox Query'), "chromium");
    const human = await humanAt();
    try {
      const pressing = cliWith(ask, "press", "Enter");
      await human.click("allow");
      assert.match(await pressing, /the page changed to .*second\.html\?q=chromium/);
    } finally {
      human.close();
    }
  });

  test("the token counter steps aside while a panel asks the user", async () => {
    await cli("usage", "show");
    await cli("open", fixture("search.html"));
    const human = await humanAt();
    const visible = (part: string) =>
      human.overlay(`!!${OVERLAY_STATE}?.root?.querySelector('[data-part="${part}"]')?.checkVisibility()`);
    try {
      assert.equal(await visible("usage"), true);
      const asking = cli("handoff", "Please look", "--timeout", "30");
      await until(() => visible("back"), "the panel");
      assert.equal(await visible("usage"), false, "the counter must not cover Hand back");
      await human.click("back");
      await asking;
      await until(() => visible("usage"), "the counter coming back");
    } finally {
      human.close();
      await cli("usage", "hide");
    }
  });

  test("the audit log records actions and outcomes, never typed text", async () => {
    await cli("open", `${fixture("form.html")}?phone=0991234567&token=hunter3#code=42`);
    await cli("eval", "document.getElementById('pw').value = 'hunter4-secret', 1");
    const log = await cli("log", "--limit", "50");
    assert.match(log, /OK +open +file:\/\/\S*form\.html +on/, "the page is logged without its query");
    assert.doesNotMatch(log, /0991234567|hunter3|code=42/);
    assert.match(log, /OK +click +button "Send"/);
    assert.match(log, /DENIED +click +button "Send"/);
    assert.match(log, /BLOCKED +open +https:\/\/www\.example\.com\//);
    assert.match(log, /fill +textbox "Password" \(14 characters\)/);
    assert.doesNotMatch(log, /hunter2-secret/);
    assert.match(log, /OK +eval +\(57 characters\)/);
    assert.doesNotMatch(log, /hunter4/);
  });

  type Human = Awaited<ReturnType<typeof humanAt>>;
  const pageWith = async (human: Human, html: string, script = "1") => {
    await cli("open", fixture("second.html"));
    await human.evaluate(`document.title = "start", document.body.innerHTML = ${JSON.stringify(html)}, ${script}`);
    await sleep(300);
  };
  const DELETE = `<button onclick="top.document.title = 'deleted'">Delete</button>`;
  const DIALOG = `<style>
      dialog { position: fixed; inset: auto 0 0 0; margin: 0 auto; width: 200px; height: 90vh; max-height: none; }
      dialog::backdrop { background: rgb(0 0 0 / .7); }
    </style>
    <dialog id="modal">
      <input id="field" aria-label="Name" />
      <button id="del" onclick="result.textContent = 'deleted'">Delete</button>
      <p id="result">nothing yet</p>
    </dialog>`;
  const withHuman = async (body: (human: Human) => Promise<void>) => {
    await cli("open", fixture("second.html"));
    const human = await humanAt();
    try {
      await body(human);
    } finally {
      human.close();
    }
  };
  const askToDelete = async (human: Human) => {
    await pageWith(human, DIALOG);
    await cli("eval", "modal.showModal(), field.focus(), 1");
    const answer = agentTries("click", refOf(await cli("snapshot"), "button Delete"));
    await human.question();
    return { answer };
  };
  const pageNow = (human: Human) => human.evaluate(`[modal.matches(":modal"), document.activeElement?.id, result.textContent]`);

  test("a click inside a page's modal asks, and Cancel or OK is what decides", () =>
    withHuman(async (human) => {
      for (const choice of ["deny", "allow"]) {
        const { answer } = await askToDelete(human);
        await human.click(choice);
        if (choice === "allow") {
          assert.match(await answer, /^ran: clicked button "Delete"/);
          assert.deepEqual((await pageNow(human)).filter((_: unknown, i: number) => i !== 1), [true, "deleted"]);
        } else {
          assert.match(await answer, /the user denied: click button "Delete"/);
          assert.deepEqual(await pageNow(human), [true, "field", "nothing yet"]);
        }
      }
    }));

  const agentTries = (...args: string[]) =>
    execFileAsync(process.execPath, [CLI, ...args], { env: { ...env, OPEN_EYES_CONFIRM: "risky" }, timeout: 15_000 }).then(
      ({ stdout }) => `ran: ${stdout}`,
      (error: { stderr: string }) => error.stderr || "no answer in 15 seconds",
    );
  const questionUp = (human: Human) => human.question();
  const stillAsking = async (human: Human, asking: Promise<string>) => {
    assert.equal(await Promise.race([asking, sleep(1000, "waiting")]), "waiting");
    assert.match(await human.question(), /Allow it\?/);
  };

  const pagesOpen = async () =>
    ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string }[]).filter((t) => t.type === "page").length;

  test("the browser asks in its own dialog, with no new window and nothing drawn in the page", () =>
    withHuman(async (human) => {
      await cli("open", fixture("form.html"));
      const send = refOf(await cli("snapshot"), "button Send");
      const before = await pagesOpen();
      for (const [mode, args, action] of [
        ["risky", ["click", send], 'click button "Send"'],
        ["always", ["eval", "document.title = 'ran'"], "run JavaScript in the page"],
      ] as const) {
        const asking = cliErrorWith({ OPEN_EYES_CONFIRM: mode }, ...args);
        assert.equal(await human.question(), `open-eyes: the agent wants to ${action}. Allow it?`);
        assert.equal(await pagesOpen(), before, "a tab or window opened for the question");
        await human.click("deny");
        const error = await asking;
        assert.ok(error.includes(`the user denied: ${action}`), error);
        assert.equal(
          await human.overlay(`!!${OVERLAY_STATE}.root.querySelector('[data-part="ask"], [data-part="question"], [data-part="allow"], [data-part="deny"]')`),
          false,
        );
        assert.doesNotMatch(await human.evaluate("document.documentElement.outerHTML"), /Allow it|wants to/);
      }
      assert.deepEqual(await human.evaluate("[out.textContent, document.title]"), ["", "Test form"]);
    }));

  test("an OK in the first second does not count: the question comes back and can then be answered", () =>
    withHuman(async (human) => {
      await cli("open", fixture("form.html"));
      const sending = agentTries("click", refOf(await cli("snapshot"), "button Send"));
      const question = await human.question();
      await human.answer(true);
      assert.equal(await human.question(), question);
      await stillAsking(human, sending);
      await human.click("allow");
      assert.match(await sending, /^ran: clicked button "Send"/);
    }));

  test("an unanswered question closes at the time limit and nothing runs", () =>
    withHuman(async (human) => {
      await cli("open", fixture("form.html"));
      const send = refOf(await cli("snapshot"), "button Send");
      const shorter = `const real = setTimeout; globalThis.setTimeout = (fn, ms, ...rest) => real(fn, ms === 120000 ? 2500 : ms, ...rest);`;
      const error = await execFileAsync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(shorter)}`, CLI, "click", send], {
        env: { ...env, OPEN_EYES_CONFIRM: "risky" },
        timeout: 20_000,
      }).then(() => "ran", (failed: { stderr: string }) => failed.stderr);
      assert.match(error, /the user did not allow "click button "Send"" within 120s/);
      assert.equal(await human.evaluate("out.textContent"), "", "the dialog is closed and nothing was sent");
      assert.match(await cli("log", "--limit", "1"), /DENIED +click/);
    }));

  test("while a question waits, dialog, dialog accept and dialog dismiss are refused", () =>
    withHuman(async (human) => {
      await cli("open", fixture("form.html"));
      const sending = agentTries("click", refOf(await cli("snapshot"), "button Send"));
      await human.question();
      for (const args of [["dialog"], ["dialog", "accept"], ["dialog", "dismiss"]]) {
        assert.match(await cliError(...args), /a question is waiting for the user/, args.join(" "));
      }
      await stillAsking(human, sending);
      await human.click("allow");
      assert.match(await sending, /^ran: clicked button "Send"/);
      assert.doesNotMatch(await cli("dialog"), /a confirm|open-eyes:/);
    }));

  test("while a question waits, the space's commands are refused at once and another space works", () =>
    withHuman(async (human) => {
      const file = join(root, "cv.pdf");
      writeFileSync(file, "x");
      await cli("open", fixture("form.html"));
      await cli("eval", `document.body.insertAdjacentHTML("beforeend", '<label>Resume <input type="file"></label><label>Size <select><option>S</option><option>L</option></select></label>'), 1`);
      const snapshot = await cli("snapshot", "--full");
      const [send, password, name, resume, size] = ["button Send", "textbox Password", "textbox Name", "button Resume", "combobox Size"].map((entry) => refOf(snapshot, entry));
      const clicking = agentTries("click", send);
      await human.question();
      for (const args of [
        ["open", fixture("second.html")],
        ["click", name],
        ["fill", name, "other"],
        ["fill", password, "other"],
        ["press", "Enter"],
        ["press", "Tab"],
        ["select", size, "L"],
        ["hover", name],
        ["drag", name, send],
        ["upload", resume, file],
        ["scroll", "down"],
        ["eval", "document.title = 'ran'"],
        ["handoff", "Log in", "--timeout", "3"],
        ["snapshot"],
      ]) {
        const start = Date.now();
        assert.match(await cliError(...args), /a question is waiting for the user/, args.join(" "));
        assert.ok(Date.now() - start < 4000, `${args.join(" ")} did not fail at once`);
      }
      await cli("open", fixture("second.html"), "--space", "other");
      assert.match(await cli("snapshot", "--space", "other"), /\S/);
      await cli("close", "--space", "other");
      await stillAsking(human, clicking);
      await human.click("allow");
      assert.match(await clicking, /^ran: clicked button "Send"/);
      assert.deepEqual(
        await human.evaluate(`[out.textContent, pw.value, document.getElementById("name").value, document.querySelector("[type=file]").files.length, document.querySelector("select").value, document.title]`),
        ["Hello, ", "", "", 0, "S", "Test form"],
      );
    }));

  test("killing the asking command frees the page within seconds, and a new question can be asked", () =>
    withHuman(async (human) => {
      await cli("open", fixture("form.html"));
      const send = refOf(await cli("snapshot"), "button Send");
      const asking = spawn(process.execPath, [CLI, "click", send], { env: { ...env, OPEN_EYES_CONFIRM: "risky" }, stdio: "ignore" });
      const gone = once(asking, "exit");
      try {
        await human.question();
      } finally {
        asking.kill("SIGKILL");
        await gone;
      }
      const killed = Date.now();
      assert.equal(await human.evaluate("out.textContent"), "");
      assert.ok(Date.now() - killed < 4000, "the page took too long to answer again");
      const again = agentTries("click", send);
      await human.click("allow");
      assert.match(await again, /^ran: clicked button "Send"/);
    }));

  test("if the person is in control when the answer is used, nothing runs", () =>
    withHuman(async (human) => {
      await cli("open", fixture("form.html"));
      const send = refOf(await cli("snapshot"), "button Send");
      const point = await human.overlay(`(() => { const r = ${OVERLAY_STATE}.root.querySelector('[data-part="take"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      const clicking = agentTries("click", send);
      await human.question();
      await sleep(1100);
      try {
        await Promise.all([
          human.answer(true),
          ...["mousePressed", "mouseReleased"].map((type) => human.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 })),
        ]);
        assert.match(await clicking, /taken control/);
        assert.match(await cli("status"), /in control: the user/);
        assert.equal(await human.evaluate("out.textContent"), "");
      } finally {
        await giveBack(human);
      }
    }));

  test("close during a question closes the agent's window, and the asking command does not act", () =>
    withHuman(async (human) => {
      await cli("open", fixture("form.html"));
      const clicking = agentTries("click", refOf(await cli("snapshot"), "button Send"));
      await human.question();
      assert.match(await cli("close"), /closed the agent window/);
      const output = await clicking;
      assert.doesNotMatch(output, /^ran:/);
      assert.doesNotMatch(output, /no answer in 15 seconds/);
      assert.match(await cli("status"), /agent window: none/);
      await cli("open", fixture("form.html"));
    }));

  test("after an answer the focus is still in the field, and an approved Enter reaches it, in a modal, iframe or shadow root", () =>
    withHuman(async (human) => {
      const form = `<form onsubmit="result.textContent = 'sent'; return false"><input id="field" aria-label="Name"><button>Delete</button></form><p id="result">nothing yet</p>`;
      // A shadow tree's inline handlers do not see its ids, so the listener is added from outside.
      const shadow = `host.attachShadow({ mode: "open" }).innerHTML = ${JSON.stringify(form.replace(/ onsubmit="[^"]*"/, ""))},
        host.shadowRoot.querySelector("form").onsubmit = (event) => (event.preventDefault(), host.shadowRoot.getElementById("result").textContent = "sent")`;
      const closed = shadow
        .replace('host.attachShadow({ mode: "open" }).innerHTML', '(window.inner = host.attachShadow({ mode: "closed" })).innerHTML')
        .replaceAll("host.shadowRoot", "inner");
      const places = [
        ["no modal", form, "1", "document"],
        ["modal", `<dialog id="modal">${form}</dialog>`, "modal.showModal()", "document"],
        ["iframe", `<iframe id="frame" srcdoc="${form.replaceAll('"', "&quot;")}"></iframe>`, "1", "frame.contentDocument"],
        ["shadow root", `<div id="host"></div>`, shadow, "host.shadowRoot"],
        ["closed shadow root", `<div id="host"></div>`, closed, "inner"],
      ];
      const seen: unknown[] = [];
      for (const [where, html, script, doc] of places) {
        for (const choice of ["allow", "deny"]) {
          await pageWith(human, html, script);
          await cli("eval", `${doc}.getElementById("field").focus(), 1`);
          const pressing = agentTries("press", "Enter");
          await human.click(choice);
          const output = (await pressing).trim().split("\n")[0];
          const answered = choice === "allow" ? /^ran: pressed Enter/ : /the user denied: press Enter/;
          seen.push([where, choice, answered.test(output) || output, ...(await human.evaluate(`[${doc}.activeElement?.id ?? null, ${doc}.getElementById("result").textContent]`))]);
        }
      }
      assert.deepEqual(seen, places.flatMap(([where]) => [[where, "allow", true, "field", "sent"], [where, "deny", true, "field", "nothing yet"]]));
    }));

  test("while a question waits, question.json holds only the pid", () =>
    withHuman(async (human) => {
      await cli("open", fixture("form.html"));
      const sending = agentTries("click", refOf(await cli("snapshot"), "button Send"));
      await human.question();
      const written = JSON.parse(readFileSync(join(env.XDG_STATE_HOME, "open-eyes", "question.json"), "utf8"));
      assert.deepEqual(Object.keys(written), ["pid"]);
      assert.ok(Number.isInteger(written.pid));
      await human.click("deny");
      assert.match(await sending, /the user denied/);
    }));

  test("of two commands that ask at the same moment, one asks and the other is refused", () =>
    withHuman(async (human) => {
      await cli("open", fixture("form.html"));
      const send = refOf(await cli("snapshot"), "button Send");
      const both = [agentTries("click", send), agentTries("click", send)];
      await human.question();
      assert.match(await Promise.race(both), /a question is waiting for the user/);
      await human.click("allow");
      const outputs = await Promise.all(both);
      assert.equal(outputs.filter((output) => /^ran: clicked button "Send"/.test(output)).length, 1, outputs.join("\n"));
      assert.equal(human.dialogs(), 1);
    }));

  test("commands already running when a question opens end quickly with the refusal, and the question still answers", async () => {
    let requested = (_: ServerResponse) => {};
    // The page shows at once, and its image holds back the load event until the test ends it.
    const server = createServer((request, response) => {
      if (request.url === "/slow") return requested(response);
      response.setHeader("content-type", "text/html");
      response.end(request.url === "/" ? `<title>Loading</title><button>Send</button><img src="/slow">` : "");
    });
    await once(server.listen(0, "127.0.0.1"), "listening");
    const slow = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    try {
      await withHuman(async (human) => {
        for (const choice of ["allow", "deny"]) {
          let opened = 0;
          const run = (args: string[], extra: Record<string, string> = {}, started = Date.now()) =>
            execFileAsync(process.execPath, [CLI, ...args], { env: { ...env, ...extra }, timeout: 15_000 }).then(
              ({ stdout }) => ({ args, ok: true, out: stdout, started, at: Date.now() }),
              (error: { stdout: string; stderr: string }) => ({ args, ok: false, out: error.stdout + error.stderr || "killed after 15 seconds", started, at: Date.now() }),
            );
          // A command started before the question may have read the page already and succeed after it.
          const repeat = async (...args: string[]) => {
            let result = await run(args);
            while (result.ok && !(opened && result.started > opened)) result = await run(args);
            return result;
          };
          await cli("open", fixture("form.html"));
          const waiting = join(root, "waiting.js");
          writeFileSync(waiting, `await page.waitForText("never there", 30000);`);
          const image = new Promise<ServerResponse>((resolve) => (requested = resolve));
          const opening = run(["open", slow]);
          const held = await image;
          const send = refOf(await cli("snapshot"), "button Send");
          const running = [
            opening,
            run(["run", waiting]),
            run(["scroll", "down"], { OPEN_EYES_SLOWMO: "2000" }),
            repeat("snapshot"),
            repeat("screenshot", join(root, "during.png")),
          ];
          const asking = agentTries("click", send);
          opened = await human.questionAt();
          const ended = await Promise.all(running);
          // Answer before checking, so that a failure here does not leave the question open for later tests.
          held.end();
          await human.click(choice);
          for (const { args, ok, out, at } of ended) {
            assert.ok(!ok, `${args.join(" ")} was not refused: ${out}`);
            assert.match(out, /^error: a question is waiting for the user/, args.join(" ")); // Nothing printed before it, such as "scrolled".
            assert.ok(at - opened < 2500, `${args.join(" ")} took ${at - opened} ms to end`);
          }
          assert.match(await asking, choice === "allow" ? /^ran: clicked button "Send"/ : /the user denied: click button "Send"/);
          assert.match(await cli("snapshot"), /button Send/);
          assert.equal(human.dialogs(), choice === "allow" ? 1 : 2);
        }
      });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("with the token counter on, commands that end while a question waits do not hang", () =>
    withHuman(async (human) => {
      await cli("usage", "show");
      try {
        await cli("open", fixture("form.html"));
        const send = refOf(await cli("snapshot"), "button Send");
        const sending = agentTries("click", send);
        await human.question();
        const hung: string[] = [];
        for (const args of [["click", send], ["snapshot"], ["status"], ["dialog"], ["log"], ["eval", "1"], ["usage", "show"], ["usage", "hide"], ["usage", "show"]]) {
          await execFileAsync(process.execPath, [CLI, ...args], { env, timeout: 8_000 }).catch((error: { killed?: boolean }) => {
            if (error.killed) hung.push(args.join(" "));
          });
        }
        assert.deepEqual(hung, []);
        await human.click("allow");
        assert.match(await sending, /^ran: clicked button "Send"/);
      } finally {
        await cli("usage", "hide");
      }
    }));

  test("a key held on an overlay button does not reach the page, though the press hid the button", () =>
    withHuman(async (human) => {
      await pageWith(human, `<input aria-label="Field">`, `window.keys = []; for (const type of ["keydown", "keypress", "keyup"]) addEventListener(type, (e) => keys.push(type + " " + e.key))`);
      await cli("hover", refOf(await cli("snapshot"), "textbox Field")); // Draws the overlay again over the new body.
      await human.overlay(`${OVERLAY_STATE}.root.querySelector('[data-part="take"]').focus()`);
      const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
      try {
        await human.send("Input.dispatchKeyEvent", { type: "keyDown", text: "\r", ...enter });
        await until(async () => /in control: the user/.test(await cli("status")), "Enter to press Take control");
        await human.send("Input.dispatchKeyEvent", { type: "keyDown", text: "\r", autoRepeat: true, ...enter });
        await human.send("Input.dispatchKeyEvent", { type: "keyUp", ...enter });
        assert.deepEqual(await human.evaluate("keys"), []);
        // The next key is the page's again.
        await human.send("Input.dispatchKeyEvent", { type: "keyDown", text: "\r", ...enter });
        await human.send("Input.dispatchKeyEvent", { type: "keyUp", ...enter });
        assert.deepEqual(await human.evaluate("keys"), ["keydown Enter", "keypress Enter", "keyup Enter"]);
      } finally {
        await giveBack(human);
      }
    }));

  const CORNER = `<button id="del" style="position:fixed;right:20px;bottom:20px;width:60px;height:24px">Delete</button><button id="bin">Bin</button>`;
  const CORNER_WATCH = `window.seen = [], del.onclick = () => seen.push("clicked"), del.onmousedown = () => seen.push("down on del"),
    del.onmouseup = () => seen.push("up on del"), bin.onmousedown = () => seen.push("down on bin"), bin.onmouseup = () => seen.push("up on bin")`;
  const takesAndGivesBack = async (human: Human, when: string) => {
    await human.click("take");
    assert.match(await cli("status"), /in control: the user/, `Take control ${when}`);
    await giveBack(human);
    assert.match(await cli("status"), /in control: the agent/);
  };

  test("an approved click or drag works on a button under Take control, which works again afterwards", () =>
    withHuman(async (human) => {
      await pageWith(human, CORNER, CORNER_WATCH);
      await cli("hover", refOf(await cli("snapshot"), "button Bin"));
      assert.equal(
        await human.overlay(`(() => { const r = ${OVERLAY_STATE}.root.querySelector('[data-part="take"]').getBoundingClientRect();
          const x = innerWidth - 50, y = innerHeight - 32; return r.left < x && x < r.right && r.top < y && y < r.bottom; })()`),
        true,
        "the page button is under Take control",
      );
      const snapshot = await cli("snapshot");
      const [del, bin] = [refOf(snapshot, "button Delete"), refOf(snapshot, "button Bin")];
      for (const [args, seen] of [
        [["click", del], ["down on del", "up on del", "clicked"]],
        [["drag", del, bin], ["down on del", "up on bin"]],
        [["drag", bin, del], ["down on bin", "up on del"]],
      ] as const) {
        await human.evaluate("seen.length = 0");
        const acting = agentTries(...args);
        await human.click("allow");
        assert.match(await acting, /^ran: /, args.join(" "));
        assert.deepEqual(await human.evaluate("seen"), seen, args.join(" "));
        assert.match(await cli("status"), /in control: the agent/);
      }
      await takesAndGivesBack(human, "after approved actions");
    }));

  test("Take control works after a refused or failed click or drag", () =>
    withHuman(async (human) => {
      for (const command of ["click", "drag"]) {
        for (const choice of ["deny", "allow"]) {
          await pageWith(human, CORNER, CORNER_WATCH);
          const snapshot = await cli("snapshot");
          const refs = [refOf(snapshot, "button Delete"), ...(command === "drag" ? [refOf(snapshot, "button Bin")] : [])];
          if (choice === "allow") {
            await human.evaluate(`(() => { let last = Date.now(); const timer = setInterval(() => { const now = Date.now();
              if (now - last > 700) { clearInterval(timer); del.style.right = "200px"; } last = now; }, 20); })()`);
            await sleep(100);
          }
          const acting = agentTries(command, ...refs);
          await human.click(choice);
          assert.match(await acting, choice === "deny" ? /the user denied/ : /moved or is gone/);
          await takesAndGivesBack(human, `after a ${command} that was ${choice === "deny" ? "refused" : "approved and failed"}`);
        }
      }
    }));

  test("while a question waits, a native dropdown cannot be changed", () =>
    withHuman(async (human) => {
      await cli("open", fixture("dropdowns.html"));
      await cli("eval", `document.body.insertAdjacentHTML("beforeend", "<button>Delete</button>"), 1`);
      const snapshot = await cli("snapshot", "--full");
      const country = refOf(snapshot, "combobox Country");
      await human.evaluate(`country.value = ""`);
      const clicking = agentTries("click", refOf(snapshot, "button Delete"));
      await human.question();
      for (const args of [["select", country, "Argentina"], ["fill", country, "Argentina"], ["click", refOf(snapshot, "option Ecuador")]]) {
        assert.match(await agentTries(...args), /a question is waiting for the user/, args.join(" "));
      }
      await human.click("deny");
      assert.match(await clicking, /the user denied/);
      assert.equal(await human.evaluate("country.value"), "");
    }));

  test("after control is handed back and seen, a navigation does not give it to the person again", () =>
    withHuman(async (human) => {
      await cli("open", fixture("form.html"));
      try {
        await human.click("take");
        assert.match(await cli("status"), /in control: the user/);
        await human.click("back");
        assert.match(await cli("status"), /in control: the agent/);
        await human.navigate(fixture("second.html"));
        assert.match(await cli("status"), /in control: the agent/);
      } finally {
        await giveBack(human);
      }
    }));

  /** Leaves the agent in control for the tests that follow. */
  const giveBack = async (human: Human) => {
    if (!/in control: the user/.test(await cli("status"))) return;
    const waiting = cli("wait", "--timeout", "20").catch(() => {});
    await human.click("back").catch(() => {});
    await waiting;
  };

  const IN_MENU = `<button onclick="top.document.title = pop.matches(':popover-open') ? 'deleted' : 'the menu had closed'">Delete</button>`;
  const menu = (size: string) => `<div id="pop" popover style="margin:0;${size}">${IN_MENU}</div>`;
  const NOTE = `<div popover="manual" id="note">note</div>`;
  for (const [where, html, open] of [
    ["a popover that fills the window", menu("width:100vw;height:100vh"), "pop.showPopover()"],
    ["a small popover", menu("width:200px;height:100px"), "pop.showPopover()"],
    ["beside a manual popover that comes first", NOTE + menu("width:200px;height:100px"), "note.showPopover(), pop.showPopover()"],
    ["beside a manual popover that comes last", menu("width:200px;height:100px") + NOTE, "pop.showPopover(), note.showPopover()"],
    [
      "a popover in a shadow root",
      `<div id="host"></div>`,
      `host.attachShadow({ mode: "open" }).innerHTML = '<div id="pop" popover style="margin:0;width:200px;height:100px"><button>Delete</button></div>',
        host.shadowRoot.querySelector("button").onclick = () => (document.title = host.shadowRoot.getElementById("pop").matches(":popover-open") ? "deleted" : "the menu had closed"),
        host.shadowRoot.getElementById("pop").showPopover()`,
    ],
  ]) {
    test(`an approved click works on an item of an open menu: ${where}`, () =>
      withHuman(async (human) => {
        await pageWith(human, html, open);
        const asking = agentTries("click", refOf(await cli("snapshot"), "button Delete"));
        await human.click("allow");
        assert.match(await asking, /^ran: clicked button "Delete"/);
        assert.equal(await human.evaluate("document.title"), "deleted");
      }));
  }

  test("an approved click works in a label and a shadow root; in another host's iframe it works, and upload names that host", () => {
    const server = createServer((request, response) => {
      response.setHeader("content-type", "text/html");
      response.end(`<button onclick="this.textContent = 'Deleted'">Delete</button><label>Resume <input type="file"></label>`);
    });
    return withHuman(async (human) => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as { port: number };
      const approve = async (entry: string) => {
        const ref = refOf(await cli("snapshot", "--full"), entry);
        const asking = cliWith({ OPEN_EYES_CONFIRM: "always" }, "click", ref).catch((error: { stderr: string }) => error.stderr);
        await questionUp(human);
        await human.click("allow");
        assert.match(await asking, /^clicked/, entry);
      };

      await pageWith(human, `<input type="checkbox" id="c" style="position:absolute;left:20px;top:20px"><label for="c" style="position:absolute;left:0;top:0;width:200px;height:60px">Delete all</label>`);
      await approve("checkbox Delete all");
      assert.equal(await human.evaluate("c.checked"), true);

      await pageWith(human, `<div id="h"></div>`, `h.attachShadow({ mode: "open" }).innerHTML = ${JSON.stringify(DELETE)}`);
      await approve("button Delete");
      assert.equal(await human.evaluate("document.title"), "deleted");

      await pageWith(human, `<iframe src="http://127.0.0.1:${port}/" width="400" height="200"></iframe>`);
      await approve("button Delete");
      await until(() => cli("snapshot", "--full").then((page) => page.includes("button Deleted")), "the click in the iframe", 5000);

      const file = join(root, "cv.pdf");
      writeFileSync(file, "x");
      const uploading = agentTries("upload", refOf(await cli("snapshot", "--full"), "button Resume"), file);
      assert.match(await questionUp(human), new RegExp(`upload cv\\.pdf to 127\\.0\\.0\\.1:${port}\\. Allow`));
      await human.click("deny");
      assert.match(await uploading, /the user denied: upload cv\.pdf/);

      const inner = `<iframe width="300" height="100" srcdoc="${DELETE.replaceAll('"', "&quot;")}"></iframe>`;
      await pageWith(human, `<iframe id="outer" width="400" height="200"></iframe>`, `outer.srcdoc = ${JSON.stringify(inner)}`);
      await approve("button Delete");
      assert.equal(await human.evaluate("document.title"), "deleted");

      // An icon lets the pointer through to the button, link or label it is part of.
      const icon = `<img alt="Trash" style="pointer-events:none;width:40px;height:40px">`;
      for (const [what, html] of [
        ["button", `<button onclick="document.title = 'deleted'">${icon} Delete</button>`],
        ["link", `<a href="#gone" onclick="document.title = 'deleted'">${icon} Delete</a>`],
        ["label", `<input type="checkbox" onclick="document.title = 'deleted'" id="c"><label for="c">${icon} Delete</label>`],
      ]) {
        await pageWith(human, html);
        await approve("image Trash");
        assert.equal(await human.evaluate("document.title"), "deleted", what);
      }
    }).finally(() => server.close());
  });

  test("status does not forget that the person took control while it was running", async () => {
    await cli("open", fixture("second.html"));
    const saved = join(env.XDG_STATE_HOME, "open-eyes", "window.json");
    const owner = () => JSON.parse(readFileSync(saved, "utf8")).owner;
    // As after a hand back.
    writeFileSync(saved, JSON.stringify({ ...JSON.parse(readFileSync(saved, "utf8")), owner: "agent" }));
    // The takeover is saved by another command just after this status saw the agent in control.
    const takeover = `import { readFileSync, writeFileSync } from "node:fs";
      const log = console.log;
      console.log = (text, ...rest) => {
        if (String(text).includes("in control: the agent")) {
          const file = ${JSON.stringify(saved)};
          writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), owner: "user" }));
        }
        log(text, ...rest);
      };`;
    try {
      const { stdout } = await execFileAsync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(takeover)}`, CLI, "status"], { env });
      assert.match(stdout, /in control: the agent/);
      assert.equal(owner(), "user");
    } finally {
      writeFileSync(saved, JSON.stringify({ ...JSON.parse(readFileSync(saved, "utf8")), owner: "agent" }));
    }
  });

  test("the upload question for a file input in an iframe never names just \"this page\"", () =>
    withHuman(async (human) => {
      const file = join(root, "cv.pdf");
      writeFileSync(file, "x");
      const input = (name: string) => `<label>${name} <input type="file"></label>`;
      await pageWith(
        human,
        `<iframe srcdoc='${input("Srcdoc")}'></iframe><iframe id="blank"></iframe><iframe src='data:text/html,${input("Data")}'></iframe>`,
        `blank.contentDocument.body.innerHTML = '${input("Blank")}'`,
      );
      for (const name of ["Srcdoc", "Blank", "Data"]) {
        const uploading = agentTries("upload", refOf(await cli("snapshot", "--full"), `button ${name}`), file);
        const question = await questionUp(human);
        await human.click("deny");
        assert.match(await uploading, /the user denied: upload cv\.pdf/);
        assert.doesNotMatch(question, /to this page\./, name);
      }
    }));

  test("the upload question names the site for srcdoc and about:blank iframes, and only an iframe for a data: one", () => {
    const server = createServer((request, response) => {
      response.setHeader("content-type", "text/html");
      response.end("<title>Files</title>");
    });
    return withHuman(async (human) => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const site = `127.0.0.1:${(server.address() as { port: number }).port}`;
      const file = join(root, "cv.pdf");
      writeFileSync(file, "x");
      const input = (name: string) => `<label>${name} <input type="file"></label>`;
      await cli("open", `http://${site}/`);
      await human.evaluate(
        `document.body.innerHTML = ${JSON.stringify(`<iframe srcdoc='${input("Srcdoc")}'></iframe><iframe id="blank"></iframe><iframe src='data:text/html,${input("Data")}'></iframe>`)},
          blank.contentDocument.body.innerHTML = '${input("Blank")}'`,
      );
      await sleep(300);
      const seen: string[] = [];
      for (const name of ["Srcdoc", "Blank", "Data"]) {
        const uploading = agentTries("upload", refOf(await cli("snapshot", "--full"), `button ${name}`), file);
        seen.push(/upload cv\.pdf to (.*)\. Allow/.exec(await questionUp(human))![1]);
        await human.click("deny");
        await uploading;
      }
      assert.deepEqual(seen, [site, site, "an iframe on this page"]);
    }).finally(() => server.close());
  });

  test("status never opens an agent window", async () => {
    await cli("open", fixture("form.html"));
    assert.match(await cli("close"), /closed the agent window/);
    assert.match(await cli("status"), /agent window: none/);
    assert.match(await cli("status"), /agent window: none/, "the first status must not have opened one");
    await cli("open", fixture("form.html"));
    assert.match(await cli("status"), /agent window: file:.*form\.html/);
  });

  test("spaces have their own windows and refs, and run at the same time", async () => {
    const a = { OPEN_EYES_SPACE: "a" };
    const b = { OPEN_EYES_SPACE: "b" };
    await cli("open", fixture("form.html"));
    await Promise.all([cliWith(a, "open", fixture("links.html")), cli("open", fixture("search.html"), "--space", "b")]);
    const [linksPage, searchPage] = await Promise.all([cliWith(a, "snapshot"), cliWith(b, "snapshot")]);
    assert.match(linksPage, /^title: "Links"$/m);
    assert.doesNotMatch(searchPage, /^title: "Links"$/m);
    await Promise.all([cliWith(a, "click", refOf(linksPage, "link About")), cli("fill", "--name", "Name", "Ana")]);
    assert.match(await cliWith(a, "eval", "location.pathname"), /second\.html$/);
    assert.equal(await cli("eval", "document.getElementById('name').value"), "Ana");
    assert.match(await cliWith(b, "eval", "location.pathname"), /search\.html$/);

    const listed = await cli("spaces");
    assert.match(listed, /^default: file:.*form\.html$/m);
    assert.match(listed, /^a: file:.*second\.html$/m);
    assert.match(await cli("close", "--space", "a"), /closed the agent window/);
    assert.doesNotMatch(await cli("spaces"), /^a:/m, "a closed space is forgotten");
    await cliWith(b, "close");
    await assert.rejects(cliWith({ OPEN_EYES_SPACE: "../x" }, "status"), /a space name is up to 32/);
  });

  test("token usage is recorded per command and shown in the window", async () => {
    await cli("usage", "reset");
    assert.match(await cli("usage", "show"), /shown/);
    await cli("open", fixture("form.html"));
    const snapshot = await cli("snapshot");
    await cli("fill", refOf(snapshot, 'textbox Name'), "super-secret-name");

    const usage = await cli("usage");
    assert.match(usage, /^open file:.*form\.html +\d+ tok/m);
    assert.match(usage, /^snapshot +\d+ tok/m);
    assert.match(usage, /^fill @\d+ +\d+ tok/m);
    assert.match(usage, /total +[\d,]+ tok +in 3 actions/);
    assert.doesNotMatch(usage, /super-secret-name/);

    const human = await humanAt();
    try {
      const counter = `${OVERLAY_STATE}?.root?.querySelector('[data-part="usage"]')`;
      assert.match(await human.overlay(`${counter}?.textContent`), /last \d+ tok \u00B7 total [\d,]+ tok \u00B7 3 actions/);
      await cli("usage", "hide");
      assert.equal(await human.overlay(`${counter}?.checkVisibility()`), false);
    } finally {
      human.close();
    }
    assert.match(await cli("usage", "reset"), /reset/);
  });

  test("the default snapshot shows what is on screen and outlines the rest", async () => {
    await cli("open", fixture("tall.html"));
    const onScreen = await cli("snapshot");
    assert.match(onScreen, /^on screen: 0-\d+ px of [\d,]+ \(\d+%\)$/m);
    assert.match(onScreen, /heading Top/);
    assert.match(onScreen, /link Home @\d+/);
    assert.doesNotMatch(onScreen, /Bottom button/);
    assert.match(onScreen, /^heading Bottom \(below\)$/m);
    assert.match(onScreen, /--full/);

    assert.match(await cli("snapshot", "--full"), /button Bottom button @\d+/);
    const button = refOf(await cli("snapshot", "--find", "Bottom button"), "button Bottom button");
    assert.match(await cli("click", button), /clicked button "Bottom button"/);

    // The click scrolled the button into view: now the top is off screen.
    const scrolled = await cli("snapshot");
    assert.match(scrolled, /button Pressed (\[focused\] )?@\d+/);
    assert.match(scrolled, /^heading Top \(above\)$/m);
  });

  test("navigating without a reload is reported as a page change, not a diff", async () => {
    await cli("open", fixture("app.html"));
    const snapshot = await cli("snapshot");
    const toggle = refOf(snapshot, "button Show details");

    const navigated = await cli("click", refOf(snapshot, "link Issues"));
    assert.match(navigated, /^clicked link "Issues"\nthe page changed to .*app\.html\?view=issues; run "open-eyes snapshot"/);
    assert.ok(navigated.length < 250, `one line, not a diff: ${navigated}`);
    // Same document: refs from before still work.
    assert.match(await cli("click", toggle), /\+ +button Hide details/);

    const rewritten = await cli("click", refOf(await cli("snapshot"), "button Rewrite"));
    assert.match(rewritten, /most of the page changed \(\d+ lines\)/);

    await cli("open", fixture("tall.html"));
    const jumped = await cli("click", refOf(await cli("snapshot"), "link Home"));
    assert.doesNotMatch(jumped, /page changed/, "a #fragment jump is not a page change");
  });

  test("snapshot --interactive keeps only what an agent can act on", async () => {
    await cli("open", fixture("form.html"));
    const body = (await cli("snapshot", "--interactive")).split("\n\n")[1];
    for (const line of ["heading Sign up", "textbox Name", "checkbox Accept terms", "textbox Password", "button Send", "link Next page"]) {
      assert.match(body, new RegExp(line));
    }
    assert.doesNotMatch(body, /^\s*"/m, "no plain text lines");
    assert.equal((await cli("snapshot", "--interactive", "--find", "Send")).split("\n\n")[1], refLine(await cli("snapshot", "--find", "Send")));
    assert.match(await cliError("snapshot", "--interactive", "--diff"), /cannot be combined/);
  });

  test("scroll moves the page or a container and shows what is on screen", async () => {
    await cli("open", fixture("tall.html"));
    const down = await cli("scroll", "down", "3000");
    assert.match(down, /^scrolled down 3000 px in the page$/m);
    assert.match(down, /button Bottom button @\d+/);
    assert.match(down, /^heading Top \(above\)$/m);

    assert.match(await cli("scroll", "up", "99999"), /scrolled up 99999 px/);
    assert.match(await cli("scroll", "up"), /the page did not move \(already at the top/);

    const button = refOf(await cli("snapshot", "--find", "Bottom button"), "button Bottom button");
    const intoView = await cli("scroll", button);
    assert.match(intoView, /^scrolled to button "Bottom button"$/m);
    assert.match(intoView, /button Bottom button/);

    await cli("open", fixture("list.html"));
    const first = refOf(await cli("snapshot"), "button Message 1 ");
    const inList = await cli("scroll", first, "down", "400");
    assert.match(inList, /scrolled down 400 px in the area of button "Message 1"/);
    assert.ok(Number(await cli("eval", "document.getElementById('list').scrollTop")) > 0, "the list scrolled");
    assert.match(inList, /button Message 1\d @\d+/);
    assert.match(await cliError("scroll", "sideways"), /usage: open-eyes scroll/);
  });

  test("a dialog stays open until the agent answers it", async () => {
    await cli("open", fixture("dialogs.html"));
    const snapshot = await cli("snapshot");
    const answer = /It stays open until answered/;

    // The action returns at once and says what the page asked.
    const remove = refOf(snapshot, "button Delete");
    const clicking = execFileAsync(process.execPath, [CLI, "click", remove], { env });
    let printed = 0;
    clicking.child.stdout!.once("data", () => (printed = Date.now()));
    const click = await clicking;
    assert.ok(Date.now() - printed < 5000, `click exited ${Date.now() - printed} ms after its answer`);
    assert.match(click.stdout, /^click button "Delete": the page is showing a confirm: "Delete it\?"\./);
    assert.equal(click.stderr, "");
    assert.match(await cliError("snapshot"), answer);
    assert.match(await cli("dialog"), /a confirm: "Delete it\?"/);
    assert.equal(await cli("dialog", "dismiss"), 'dismissed the confirm "Delete it?"; run "open-eyes snapshot" to see the page');
    assert.equal(await cli("eval", "result.textContent"), "kept");
    await cli("click", remove);
    assert.match(await cli("dialog", "accept"), /^accepted the confirm/);
    assert.equal(await cli("eval", "result.textContent"), "deleted");

    const name = refOf(snapshot, "button Name");
    await cli("click", name);
    assert.match(await cli("dialog", "accept", "Ana", "María"), /accepted the prompt "Your name\?" with "Ana María"/);
    assert.equal(await cli("eval", "result.textContent"), "Ana María");
    await cli("click", name);
    await cli("dialog", "accept"); // Keeps the page's suggestion, as OK does.
    assert.equal(await cli("eval", "result.textContent"), "guest");

    assert.match(await cli("click", refOf(snapshot, "button Alert")), /an alert: "Saved"/);
    assert.match(await cli("dialog", "accept"), /^closed the alert "Saved"/);
    assert.equal(await cli("dialog"), "no dialog is open");
    assert.match(await cliError("dialog", "accept"), /no dialog is open/);
    assert.match(await cliError("dialog", "dismiss", "text"), /dismiss takes no text/);

    const script = join(root, "dialog.js");
    writeFileSync(script, `return page.click({ name: "Alert", role: "button" });`);
    const started = Date.now();
    assert.match(await cli("run", script), /an alert: "Saved"/);
    assert.ok(Date.now() - started < 15_000, `run took ${Date.now() - started} ms`);
    await cli("dialog", "accept");

    // close stays the way out of a window a dialog holds.
    await cli("click", refOf(snapshot, "button Alert"));
    assert.match(await cli("close"), /closed the agent window/);
  });

  test("open of a page that alerts while it loads exits at once, and the alert can be answered", async () => {
    const server = createServer((_, response) => response.end(`<!doctype html><title>Loads</title><script>alert("Loading")</script><button>Ready</button>`));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const opening = execFileAsync(process.execPath, [CLI, "open", `http://127.0.0.1:${(server.address() as AddressInfo).port}/`], { env });
      let printed = 0;
      opening.child.stdout!.once("data", () => (printed = Date.now()));
      const opened = await opening;
      assert.ok(Date.now() - printed < 5000, `open exited ${Date.now() - printed} ms after its answer`);
      assert.match(opened.stdout, /the page is showing an alert: "Loading"/);
      assert.equal(opened.stderr, "");
      assert.match(await cli("dialog", "accept"), /^closed the alert "Loading"/);
      assert.match(await cli("snapshot"), /button Ready @\d+/);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("a risky confirm needs the user's own answer", async () => {
    const ask = { OPEN_EYES_CONFIRM: "risky" };
    await cli("open", fixture("dialogs.html"));
    const snapshot = await cli("snapshot");
    await cli("click", refOf(snapshot, "button Delete"));
    assert.match(await cliErrorWith(ask, "dialog", "accept"), /the confirm "Delete it\?" needs the user's own answer/);
    assert.match(await cli("dialog"), /a confirm: "Delete it\?"/); // Still open, for the user.
    assert.match(await cliWith(ask, "dialog", "dismiss"), /^dismissed the confirm/);
    assert.equal(await cli("eval", "result.textContent"), "kept");
    // A question with no risky word can still be answered by the agent.
    await cli("click", refOf(snapshot, "button Name"));
    assert.match(await cliWith(ask, "dialog", "accept", "Ana"), /^accepted the prompt "Your name\?" with "Ana"/);
  });

  test("a dialog the page opens between commands is reported, not waited on", async () => {
    await cli("open", fixture("dialogs.html"));
    await cli("eval", "setTimeout(() => confirm('Keep going?'), 300), 1");
    await sleep(800);
    const started = Date.now();
    assert.match(await cliError("snapshot"), /the page is showing a confirm: "Keep going\?"/);
    assert.ok(Date.now() - started < 5000, "it did not hang");
    assert.match(await cli("dialog", "accept"), /accepted the confirm "Keep going\?"/);
    assert.match(await cli("snapshot"), /button Delete @\d+/);
  });

  test("the agent follows a tab its action opened", async () => {
    for (const opener of ["link New tab", "link No opener", "button Pop up"]) {
      await cli("open", fixture("popups.html"));
      const opened = await cli("click", refOf(await cli("snapshot"), opener));
      assert.match(opened, /it opened a new tab, which is now the agent window: .*second\.html;/, opener);
      assert.match(await cli("snapshot"), /^title: "Second page"$/m, opener);
    }

    // The policy applies to the new tab too.
    const server = createServer((_, response) => {
      const port = (server.address() as AddressInfo).port;
      response.end(`<a href="http://localhost:${port}/" target="_blank">Elsewhere</a>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await cli("open", `http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      await cli("policy", "block", "localhost");
      assert.match(await cliError("click", refOf(await cli("snapshot"), "link Elsewhere")), /localhost is blocked by your open-eyes policy; open-eyes left it/);
    } finally {
      await cli("policy", "reset");
      server.close();
    }
  });

  test("scroll moves the page in steps, as a person does", async () => {
    await cli("open", fixture("tall.html"));
    await cli("eval", "window.positions = new Set(); addEventListener('scroll', () => positions.add(scrollY)), 1");
    assert.match(await cli("scroll", "down", "1200"), /^scrolled down 1200 px in the page$/m);
    assert.ok(Number(await cli("eval", "positions.size")) >= 4, "the page passed through several positions");
    assert.equal(await cli("eval", "scrollY"), "1200");

    await cli("eval", "positions.clear(), 1");
    const intoView = await cli("scroll", refOf(await cli("snapshot", "--find", "Bottom button"), "button Bottom button"));
    assert.match(intoView, /button Bottom button @\d+/);
    // With animations off in the system, as on GitHub's Windows runners, Chrome jumps there.
    const still = (await cli("eval", "matchMedia('(prefers-reduced-motion: reduce)').matches")) === "true";
    assert.ok(Number(await cli("eval", "positions.size")) >= (still ? 1 : 2), "scrolling to the element was smooth");
  });

  test("snapshot finds what is on screen on a scaled screen", async () => {
    // A screen at 125%, as on many laptops: the page's layout comes back in device pixels.
    const scaledPort = port + 500;
    const dir = join(root, "scaled");
    const browser = spawn(
      findBrowser()!,
      [`--remote-debugging-port=${scaledPort}`, `--user-data-dir=${join(dir, "profile")}`, "--no-first-run", "--no-default-browser-check", "--headless=new", "--force-device-scale-factor=1.25"],
      { stdio: "ignore" },
    );
    const scaled = { OPEN_EYES_PORT: String(scaledPort), XDG_STATE_HOME: join(dir, "state") };
    try {
      await until(() => browserVersion(scaledPort), "the scaled browser");
      await cliWith(scaled, "open", fixture("tall.html"));
      const button = refOf(await cliWith(scaled, "snapshot", "--find", "Bottom button"), "button Bottom button");
      const intoView = await cliWith(scaled, "scroll", button);
      assert.match(intoView, /^scrolled to button "Bottom button"$/m);
      assert.match(intoView, new RegExp(`button Bottom button ${button}$`, "m"));
      assert.doesNotMatch(intoView, /heading Bottom \(below\)/);
    } finally {
      browser.kill();
      await once(browser, "exit");
    }
  });

  test("snapshot finds what is on screen when the page is emulated at another scale", async () => {
    await cli("open", fixture("tall.html"));
    const human = await humanAt();
    try {
      // Emulated scaling changes devicePixelRatio but not the units of the page's layout.
      await human.send("Emulation.setDeviceMetricsOverride", { width: 0, height: 0, deviceScaleFactor: 1.25, mobile: false });
      const intoView = await cli("scroll", refOf(await cli("snapshot", "--find", "Bottom button"), "button Bottom button"));
      assert.match(intoView, /^scrolled to button "Bottom button"$/m);
      assert.match(intoView, /button Bottom button @\d+$/m);
      assert.doesNotMatch(intoView, /heading Bottom \(below\)/);
    } finally {
      await human.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
      human.close();
    }
  });

  test("scroll @N in a tab panel ends with the element on screen, or says it is not", async () => {
    await cli("open", fixture("tab-panel.html"));
    await cli("click", refOf(await cli("snapshot"), "tab Details"));
    const link = refOf(await cli("snapshot", "--find", "About licenses"), "link About licenses");
    const intoView = await cli("scroll", link);
    assert.match(intoView, /^scrolled to link "About licenses"$/m);
    assert.match(intoView, new RegExp(`link About licenses ${link}$`, "m"));

    // The page pulls every scroll but the mouse wheel's back to the panel's top.
    await cli("open", fixture("second.html"));
    await cli("open", `${fixture("tab-panel.html")}#lock`);
    await cli("click", refOf(await cli("snapshot"), "tab Details"));
    const locked = refOf(await cli("snapshot", "--find", "About licenses"), "link About licenses");
    const pulledBack = await cli("scroll", locked);
    assert.match(pulledBack, /^could not bring link "About licenses" into view: it is still below the screen; try scroll down$/m);
    assert.doesNotMatch(pulledBack, /link About licenses @\d+$/m);
    assert.match(await cli("scroll", "down", "2000"), /link About licenses @\d+$/m);
  });

  test("select chooses options in native and custom dropdowns", async () => {
    await cli("open", fixture("dropdowns.html"));
    const snapshot = await cli("snapshot");
    const country = refOf(snapshot, "combobox Country");

    assert.match(await cli("select", country, "argentina"), /^chose "Argentina" in combobox "Country"/);
    assert.equal(await cli("eval", "document.getElementById('picked').textContent"), "Picked ar");
    assert.match(await cliError("select", country, "Peru"), /no option "Peru" in combobox "Country"; options: Choose one, Ecuador, Argentina/);

    const size = refOf(snapshot, "button Size: none");
    assert.match(await cli("select", size, "Large"), /^chose "Large" in button "Size: none"/);
    assert.equal(await cli("eval", "document.getElementById('size').textContent"), "Size: Large");
    assert.match(await cliError("select", size, "Huge"), /no option "Huge".*options: Small, Large/);
  });

  test("fill chooses in a native dropdown and refuses what cannot be typed into", async () => {
    await cli("open", fixture("dropdowns.html"));
    const dropdowns = await cli("snapshot");
    assert.match(await cli("fill", refOf(dropdowns, "combobox Country"), "Argentina"), /^chose "Argentina" in combobox "Country"/);
    assert.equal(await cli("eval", "document.getElementById('picked').textContent"), "Picked ar");
    assert.match(await cliError("fill", refOf(dropdowns, "combobox Country"), "Peru"), /no option "Peru" in combobox "Country"; options: Choose one, Ecuador, Argentina/);

    await cli("open", fixture("form.html"));
    const form = await cli("snapshot");
    for (const [entry, what] of [["link Next page", 'link "Next page"'], ["checkbox Accept terms", 'checkbox "Accept terms"'], ["button Send", 'button "Send"']]) {
      const ref = refOf(form, entry);
      assert.match(await cliError("fill", ref, "x"), new RegExp(`${what} cannot be typed into; use click ${ref}`));
    }
    assert.equal(await cli("eval", "document.querySelector('a').textContent"), "Next page", "nothing was typed into the link");

    await cli("open", fixture("files.html"));
    const resume = refOf(await cli("snapshot"), "button Resume");
    assert.match(await cliError("fill", resume, "cv.pdf"), new RegExp(`cannot be typed into; use upload ${resume} <file>`));
  });

  test("clicking an option of a native dropdown chooses it", async () => {
    await cli("open", fixture("dropdowns.html"));
    const snapshot = await cli("snapshot", "--full"); // A closed dropdown's options are not on screen.

    assert.match(await cli("click", refOf(snapshot, "option Ecuador")), /^chose "Ecuador" in combobox "Country"/);
    assert.equal(await cli("eval", "document.getElementById('picked').textContent"), "Picked ec");
    assert.match(await cli("click", "--name", "Argentina", "--role", "option"), /^chose "Argentina" in combobox "Country"/);
    assert.equal(await cli("eval", "document.getElementById('picked').textContent"), "Picked ar");
    assert.match(await cli("log", "--limit", "2"), /OK +select +combobox "Country" → Argentina/);

    // Clicking the dropdown itself, and options of a list that shows them, stay real clicks.
    assert.match(await cli("click", refOf(snapshot, "combobox Country")), /^clicked combobox "Country"/);
    assert.match(await cli("click", refOf(snapshot, "option Olives")), /^clicked option "Olives"/);
    assert.equal(await cli("eval", "document.getElementById('toppings').value"), "Olives");
  });

  describe("do, with a stub model", () => {
    // Answers each request with the next scripted tool call, and keeps the requests.
    let script: ({ command: string } | { answer: string; success: boolean } | { text: string } | { invalid: true })[] = [];
    const requests: { messages: { role: string; content: string }[]; tools: unknown[] }[] = [];
    const model = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        requests.push(JSON.parse(body));
        const next = script.shift() ?? { command: "snapshot" };
        res.setHeader("content-type", "application/json");
        // What llama-server answers when it cannot parse the model's tool call.
        if ("invalid" in next) return res.writeHead(500).end('{"error":{"code":500,"message":"Failed to parse tool call arguments as JSON"}}');
        if ("text" in next) return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: next.text } }] }));
        const name = "command" in next ? "open_eyes" : "finish";
        const call = { id: `call${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(next) } };
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "", tool_calls: [call] } }] }));
      });
    });
    let modelEnv: Record<string, string>;
    before(async () => {
      await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
      modelEnv = { OPEN_EYES_MODEL_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1` };
    });
    after(() => model.close());

    test("carries out a goal and reports the actions", async () => {
      await cli("open", fixture("form.html"));
      requests.length = 0;
      script = [
        { command: 'fill --name Name "Ana"' },
        { command: "click --name 'Accept terms'" },
        { command: "open-eyes click --name Send" },
        { answer: "Hello, Ana (accepted)", success: true },
      ];
      const report = await cliWith(modelEnv, "do", "Sign up as Ana, accept the terms and send");
      assert.match(report, /^done: Hello, Ana \(accepted\)\nactions:\n/);
      assert.match(report, /  fill --name Name "Ana" → filled textbox "Name"/);
      assert.match(report, /  open-eyes click --name Send → clicked button "Send"/);
      assert.match(report, /page: file:.*form\.html$/);
      assert.equal(await cli("eval", "document.getElementById('out').textContent"), "Hello, Ana (accepted)");

      const [first] = requests;
      assert.match(first.messages[1].content, /^Goal: Sign up as Ana[^]*textbox Name @\d+/);
      assert.equal(first.tools.length, 2);
    });

    test("refuses commands outside its list and does not trust a success after a failure", async () => {
      await cli("open", fixture("form.html"));
      script = [{ command: "eval document.cookie" }, { answer: "Done", success: true }];
      const report = await cliWith(modelEnv, "do", "Read the cookies");
      assert.match(report, /^not sure: the model says "Done", but its last step failed/);
      assert.match(report, /eval document.cookie → error: "eval" is not available; use one of: snapshot, click/);
    });

    test("stops at the step limit, and says when it is not done", async () => {
      script = [];
      assert.match(await cliWith(modelEnv, "do", "Loop forever", "--steps", "2"), /^stopped: reached the limit of 2 steps\nactions: none/);
      script = [{ answer: "There is no such button", success: false }];
      assert.match(await cliWith(modelEnv, "do", "Press Buy"), /^not done: There is no such button/);
    });

    test("reminds the model once to use its tools, and reports what it did when it cannot go on", async () => {
      await cli("open", fixture("form.html"));
      requests.length = 0;
      script = [{ text: "The page asks for a name." }, { invalid: true }, { answer: "A sign-up form", success: true }];
      assert.match(await cliWith(modelEnv, "do", "What is this page?"), /^done: A sign-up form/);
      assert.match(requests[1].messages.at(-1)!.content, /^Use a tool: call open_eyes to continue, or finish/);
      assert.match(requests[2].messages.at(-1)!.content, /^Your last tool call could not be read/);

      script = [{ command: "click --name Send" }, { invalid: true }, { invalid: true }];
      const report = await cliWith(modelEnv, "do", "Send the form");
      assert.match(report, /^stopped: the model sent tool calls that could not be read\nactions:\n  click --name Send → clicked button "Send"/);
      script = [{ text: "Done." }, { text: "Really done." }];
      assert.match(await cliWith(modelEnv, "do", "Anything"), /^stopped: the model answered without finishing: Really done\./);
      // An empty reply is no answer at all, not a stop with an empty quote (#134).
      script = [{ text: "" }, { text: "" }];
      assert.match(await cliWith(modelEnv, "do", "Anything"), /^not done: the model gave no answer\nactions: none/);
    });

    test("stops at a dialog, which only the main agent can answer", async () => {
      await cli("open", fixture("dialogs.html"));
      script = [{ command: "click --name Delete" }, { command: "snapshot" }, { answer: "Deleted", success: true }];
      const started = Date.now();
      const report = await cliWith(modelEnv, "do", "Delete it");
      assert.ok(Date.now() - started < 15_000, `do took ${Date.now() - started} ms`);
      assert.match(report, /^stopped: click button "Delete": the page is showing a confirm: "Delete it\?"\./);
      assert.match(report, /actions:\n  click --name Delete → click button "Delete": the page is showing a confirm/);
      assert.equal(script.length, 2, "the model was not asked again");
      await cli("dialog", "dismiss");
    });

    test("explains how to set up a model when none is configured", async () => {
      assert.match(await cliErrorWith({ OPEN_EYES_MODEL_URL: "" }, "do", "anything"), /needs a local model[^]*open-eyes model install[^]*OPEN_EYES_MODEL_URL/);
      assert.match(await cli("model"), /^navigator model: not installed/);
      // Only the user may agree to a download this big: without a terminal it needs --yes.
      const refused = await cliError("model", "install");
      assert.match(refused, /will download:\n  open-eyes navigator v1 \(Gemma 4 E2B\), 2\.2 GB, license: Apache 2\.0/);
      assert.match(refused, /run "open-eyes model install --yes" yourself/);
    });
  });

  test("traces record a session on request, never a password, and export what the local model can learn", async () => {
    assert.match(await cli("trace"), /^no traces/);
    assert.match(await cli("trace", "start", "Sign up as Ana"), /^recording trace [\w-]+: each open-eyes command/);
    assert.match(await cliError("trace", "start", "Another"), /already recording trace/);
    await cli("open", fixture("form.html"));
    const snapshot = await cli("snapshot");
    await cli("fill", refOf(snapshot, "textbox Name"), "Ana");
    await cli("click", "--name", "Accept terms");
    await cli("click", "--name", "Send");
    assert.match(await cli("trace", "stop", "done", "Hello, Ana (accepted)"), /^stopped trace [\w-]+: done, 5 commands$/);

    await cli("trace", "start", "Log in");
    await cli("open", fixture("login-get.html"));
    await cli("fill", "--name", "User", "ana");
    await cli("fill", "--name", "Secret", "hunter2-secret");
    // Sent with GET: the password comes back in the URL the next output prints.
    assert.match(await cli("click", "--name", "Log in"), /second\.html\?u=ana&p=hunter2-secret/);
    await cli("trace", "stop", "failed");

    const list = await cli("trace");
    assert.match(list, /done +5 commands  Sign up as Ana/);
    assert.match(list, /failed +4 commands  Log in/);
    const [first, second] = list.split("\n").map((line) => line.split(" ")[0]);
    const shown = await cli("trace", "show", first);
    assert.match(shown, /^goal: Sign up as Ana\noutcome: done \(Hello, Ana \(accepted\)\)/);
    assert.match(shown, /\$ open-eyes fill @\d+ Ana\nfilled textbox "Name"/);
    const login = await cli("trace", "show", second);
    assert.match(login, /\$ open-eyes fill \(typed into a password field, not stored\)/);
    assert.match(login, /\$ open-eyes click --name "Log in"\n\(not stored: a password was typed earlier in this trace\)/);
    const stored = readFileSync(join(root, "state", "open-eyes", "traces", `${second}.jsonl`), "utf8");
    assert.doesNotMatch(stored, /hunter2/);

    const out = join(root, "traces.jsonl");
    const exported = await execFileAsync(process.execPath, [CLI, "trace", "export", out], { env });
    assert.match(exported.stderr, /exported 1 traces to .*\nskipped 1:\n  [\w-]+: typed into a password field/);
    const [example] = readFileSync(out, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.match(example.messages[1].content, /^Goal: Sign up as Ana\n\nCurrent snapshot:\n[^]*textbox Name/);
    assert.equal(example.messages.at(-1).tool_calls[0].function.arguments, '{"answer":"Hello, Ana (accepted)","success":true}');

    assert.equal(await cli("trace", "delete", "--all"), "deleted 2 traces");
    assert.match(await cli("trace"), /^no traces/);
  });

  test("Enter in a search box goes through, Enter in other forms asks", async () => {
    const ask = { OPEN_EYES_CONFIRM: "risky" };
    for (const field of ["textbox Search the site", "searchbox Find"]) {
      await cli("open", fixture("site-search.html"));
      await cli("fill", refOf(await cli("snapshot"), field), "open eyes");
      assert.match(await cliWith(ask, "press", "Enter"), /pressed Enter\nthe page changed to .*second\.html/);
    }
    await cli("open", fixture("site-search.html"));
    await cli("fill", refOf(await cli("snapshot"), "textbox User"), "ana");
    const human = await humanAt();
    try {
      const pressing = cliErrorWith(ask, "press", "Enter");
      await human.click("deny");
      assert.match(await pressing, /the user denied: press Enter on .*, which submits a form/);
    } finally {
      human.close();
    }
  });

  test("links with risky words ask like buttons", async () => {
    const ask = { OPEN_EYES_CONFIRM: "risky" };
    await cli("open", fixture("links.html"));
    const snapshot = await cli("snapshot");
    assert.match(await cliWith(ask, "click", refOf(snapshot, "link About")), /the page changed to .*second\.html/);
    await cli("open", fixture("links.html"));
    const human = await humanAt();
    try {
      const buying = cliErrorWith(ask, "click", refOf(await cli("snapshot"), "link Buy now"));
      await human.click("deny");
      assert.match(await buying, /the user denied: click link "Buy now"/);
    } finally {
      human.close();
    }
  });

  test("pressing a risky button with the keyboard, or dragging it, asks like a click", async () => {
    const ask = { OPEN_EYES_CONFIRM: "risky" };
    await cli("open", fixture("links.html"));
    const buy = refOf(await cli("snapshot"), "button Buy");
    const human = await humanAt();
    try {
      for (const [command, denied] of [
        [["press", "Space"], /the user denied: press Space on button "Buy"/],
        [["press", "Enter"], /the user denied: press Enter on button "Buy"/],
        [["drag", buy, buy], /the user denied: drag button "Buy"/],
      ] as const) {
        await cli("eval", "document.querySelector('button').focus()");
        const pressing = cliErrorWith(ask, ...command);
        await human.click("deny");
        assert.match(await pressing, denied);
      }
      assert.equal(await cli("eval", "document.title"), "Links");

      const form = "<form><input type=password><button>Log in</button></form>";
      await cli("eval", `document.body.innerHTML = '<iframe srcdoc="${form}"></iframe>', 1`);
      await sleep(300);
      await cli("eval", "document.querySelector('iframe').contentDocument.querySelector('button').focus()");
      const submitting = cliErrorWith(ask, "press", "Space");
      await human.click("deny");
      assert.match(await submitting, /the user denied: press Space on button "Log in", which submits a form/);

      // A field named like a form method must not switch the check off.
      await cli("eval", `document.body.innerHTML = '<form><input id=f><input type=hidden name=querySelector><button>Continue</button></form>', f.focus()`);
      const continuing = cliErrorWith(ask, "press", "Enter");
      await human.click("deny");
      assert.match(await continuing, /the user denied: press Enter on textbox "", which submits a form/);
      await cli("eval", `document.body.innerHTML = '<form><input><button type=submit>Continue</button></form>', 1`);
      const submit = refOf(await cli("snapshot"), "button Continue");
      const dragging = cliErrorWith(ask, "drag", submit, submit);
      await human.click("deny");
      assert.match(await dragging, /the user denied: drag button "Continue"/);
      await cli("eval", `document.body.innerHTML = '<form method=post onsubmit="document.title = 1"><input><button><img alt="Next" width=20 height=20></button></form>', 1`);
      const next = refOf(await cli("snapshot", "--full"), "image Next");
      for (const command of [["click", next], ["drag", next, next]]) {
        const submitting = cliErrorWith(ask, ...command);
        await human.click("deny");
        assert.match(await submitting, new RegExp(`the user denied: ${command[0]} image "Next"`));
      }
      assert.equal(await cli("eval", "document.title"), "Links", "Deny keeps the form from being submitted");
      await cli("eval", `document.body.innerHTML = '<button aria-label="Delete"><span><img alt="Logo" width=20 height=20></span></button>', 1`);
      const logo = refOf(await cli("snapshot", "--full"), "image Logo");
      for (const command of [["click", logo], ["drag", logo, logo]]) {
        const pressing = cliErrorWith(ask, ...command);
        await human.click("deny");
        assert.match(await pressing, command[0] === "click" ? /the user denied: click image "Logo" on button "Delete"/ : /the user denied: drag image "Logo"/);
      }
      await human.click("take");
      assert.match(await cli("status"), /in control: the user/);
      await human.click("back");
    } finally {
      human.close();
    }
  });

  test("a navigation while the question is up ends the command without acting, and is not a denial", async () => {
    const human = await humanAt();
    try {
      for (const [mode, args] of [["risky", ["click"]], ["always", ["eval", "document.title = 'ran'"]]] as const) {
        await cli("open", fixture("links.html"));
        const rest = args[0] === "click" ? [refOf(await cli("snapshot"), "button Buy")] : [];
        const asking = cliErrorWith({ OPEN_EYES_CONFIRM: mode }, ...args, ...rest);
        await human.question();
        await human.send("Page.navigate", { url: fixture("second.html") });
        const error = await asking;
        assert.match(error, /the page changed|closed before the user answered/);
        assert.doesNotMatch(error, /the user denied/);
        await until(async () => (await human.evaluate("document.title")) === "Second page", "the new page, untouched");
        assert.doesNotMatch(await cli("log", "--limit", "1"), /DENIED|the user allowed/);
      }
    } finally {
      human.close();
    }
  });

  test("an upload question names every file, and one too long to show whole is not asked", () =>
    withHuman(async (human) => {
      const files = Array.from({ length: 40 }, (_, i) => join(root, `attachment-number-${String(i).padStart(2, "0")}.pdf`));
      for (const path of files) writeFileSync(path, "x");
      await pageWith(human, `<input type="file" multiple aria-label="Files">`);
      const input = refOf(await cli("snapshot"), "button Files");

      const asking = agentTries("upload", input, ...files.slice(0, 4));
      const question = await human.question();
      for (const path of files.slice(0, 4)) assert.ok(question.includes(basename(path)), `${basename(path)} is missing from: ${question}`);
      await human.click("deny");
      assert.match(await asking, /the user denied: upload/);

      const before = human.dialogs();
      const refused = await agentTries("upload", input, ...files);
      assert.match(refused, /the action is too long to show the user whole, so nothing was done; fewer files at a time would fit/);
      assert.equal(human.dialogs(), before, "a dialog opened");
      assert.equal(await human.evaluate(`document.querySelector("input").files.length`), 0);
    }));

  for (const command of ["click", "drag"] as const) {
    test(`after OK, ${command} acts on an element that did not move, on a scrolled page`, () =>
      withHuman(async (human) => {
        await pageWith(
          human,
          `<div style="height:2000px"></div><button id="del">Delete</button> <button id="bin">Bin</button><div style="height:2000px"></div>`,
          `del.onclick = () => (document.title = "clicked"), bin.onmouseup = () => (document.title = "dropped"), scrollTo(0, 300)`,
        );
        const snapshot = await cli("snapshot", "--full");
        const acting = agentTries(command, refOf(snapshot, "button Delete"), ...(command === "drag" ? [refOf(snapshot, "button Bin")] : []));
        await human.click("allow");
        assert.match(await acting, /^ran: /);
        assert.equal(await human.evaluate("document.title"), command === "click" ? "clicked" : "dropped");
        assert.ok((await human.evaluate("scrollY")) > 0);
      }));
  }

  test("after OK, a password is typed in the page, in another site's iframe, and in open and closed shadow roots", async () => {
    // localhost and 127.0.0.1 are different sites.
    const server = createServer((request, response) => {
      const { port } = server.address() as AddressInfo;
      response.setHeader("content-type", "text/html");
      response.end(
        request.url === "/login"
          ? `<input type="password" aria-label="Pw" oninput="parent.postMessage(this.value, '*')">`
          : `<iframe src="http://127.0.0.1:${port}/login"></iframe><script>onmessage = (event) => (document.title = event.data)</script>`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const field = `<input type="password" aria-label="Pw">`;
    const shadow = (mode: string) => `(window.inner = host.attachShadow({ mode: "${mode}" })).innerHTML = '${field}'`;
    const human = await humanAt();
    try {
      for (const [where, html, script, value] of [
        ["the page", field, "1", `document.querySelector("input").value`],
        ["another site's iframe", null, "", "document.title"],
        ["an open shadow root", `<div id="host"></div>`, shadow("open"), `inner.querySelector("input").value`],
        ["a closed shadow root", `<div id="host"></div>`, shadow("closed"), `inner.querySelector("input").value`],
      ] as const) {
        if (html === null) await cli("open", `http://localhost:${(server.address() as AddressInfo).port}/`);
        else await pageWith(human, html, script);
        const filling = agentTries("fill", refOf(await cli("snapshot", "--full"), "textbox Pw"), "hunter2-secret");
        await human.click("allow");
        assert.match(await filling, /^ran: filled textbox "Pw"/, where);
        await until(async () => (await human.evaluate(value)) === "hunter2-secret", `the password in ${where}`);
      }
    } finally {
      human.close();
      server.closeAllConnections();
      server.close();
    }
  });

  describe("trust for an app in development", () => {
  const received: string[] = [];
  const serve = (pages: () => Record<string, string>) =>
    createServer((request, response) => {
      const path = request.url!.split("?")[0];
      if (path === "/sent") received.push(`${request.method} ${request.headers.host}`);
      response.setHeader("content-type", "text/html");
      response.end(path === "/sent" ? "<title>Sent</title>" : (pages()[path] ?? ""));
    });
  let app = "";
  let other = "";
  let sibling = "";
  const server = serve(() => ({
    "/app": `<title>App</title>
      <form method="post" action="/sent"><input aria-label="Q"><button id="save">Save</button></form>
      <form method="post" action="/sent"><input type="password" aria-label="Secret"></form>
      <button draggable="true" ondragstart="event.dataTransfer.setData('text', 'x')">Delete</button>
      <button ondragover="event.preventDefault()" ondrop="event.preventDefault(); document.title = 'dropped'">Bin</button>
      <button onclick="document.title = confirm('Delete it?') ? 'deleted' : 'kept'">Open</button>
      <button type="button" onclick="document.title = 'plain'">Plain</button>`,
    "/react": `<title>React</title>
      <form action="javascript:throw new Error('x')"><input aria-label="Title"><button>Keep draft</button></form>
      <form><input aria-label="Note"><button formaction="javascript:throw new Error('x')">Keep note</button></form>
      <script>window.submits = []; addEventListener("submit", (e) => { e.preventDefault(); submits.push(e.submitter.textContent); });</script>`,
    "/cross": `<title>Cross</title>
      <form method="post" action="${other}/sent"><input aria-label="Out"><button>Go out</button></form>
      <form method="post" action="/sent"><input aria-label="Alt"><button formaction="${other}/sent">Elsewhere</button></form>
      <form method="post" action="${other}/sent"><input type="hidden" name="action" value="x"><input aria-label="Named"><button>Named go</button></form>
      <a href="${other}/sent">Delete account</a>
      <iframe src="${sibling}/framed"></iframe>
      <iframe sandbox="allow-scripts allow-forms" src="/boxed"></iframe>
      <input type="file" aria-label="Resume">`,
    "/framed": `<form method="post" action="/sent"><button>Framed</button></form>`,
    "/boxed": `<form method="post" action="/sent"><button>Boxed</button></form>`,
    "/inner": `<form method="post" action="/sent"><input aria-label="Inside"><button>Inner save</button></form>`,
    "/confirms": `<title>Confirms</title><button onclick="document.title = confirm('Delete it?') ? 'deleted' : 'kept'">Open</button>
      <iframe src="/confirmer"></iframe>`,
    "/confirmer": `<button onclick="top.document.title = confirm('Delete it?') ? 'deleted' : 'kept'">Frame open</button>`,
    "/outer": `<title>Outer</title><iframe src="${app}/inner" width="500" height="200"></iframe>`,
  }));
  const second = serve(() => ({ "/framed": `<form method="post" action="/sent"><button>Framed</button></form>` }));

  const config = (name: string, until?: string) => {
    const XDG_CONFIG_HOME = join(root, name);
    mkdirSync(join(XDG_CONFIG_HOME, "open-eyes"), { recursive: true });
    if (until) writeFileSync(join(XDG_CONFIG_HOME, "open-eyes", "policy.json"), JSON.stringify({ trust: [{ origin: app, until }] }));
    return { XDG_CONFIG_HOME, OPEN_EYES_CONFIRM: "risky" };
  };
  let trusting: Record<string, string>;
  let wary: Record<string, string>;

  before(async () => {
    for (const s of [server, second]) await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    app = `http://localhost:${port}`;
    other = `http://127.0.0.1:${port}`;
    sibling = `http://localhost:${(second.address() as AddressInfo).port}`;
    trusting = config("trusting", "2999-01-01T00:00:00.000Z");
    wary = config("wary");
  });
  after(() => {
    for (const s of [server, second]) {
      s.close();
      s.closeAllConnections();
    }
  });

  type Human = Awaited<ReturnType<typeof humanAt>>;
  const session = async (url: string, body: (human: Human) => Promise<void>) => {
    received.length = 0;
    await cli("open", url);
    const human = await humanAt();
    try {
      await body(human);
    } finally {
      human.close();
    }
  };
  const start = async (human: Human, extra: Record<string, string>, args: string[]) => {
    const running = execFileAsync(process.execPath, [CLI, ...args], { env: { ...env, ...extra }, timeout: 20_000 }).then(
      ({ stdout }) => `ran: ${stdout.trim()}`,
      (error: { stderr: string }) => `failed: ${error.stderr.trim()}`,
    );
    const question = human.question().catch(() => new Promise<string>(() => {}));
    return { running, first: await Promise.race([question.then((q) => ({ q, out: "" })), running.then((out) => ({ q: "", out }))]) };
  };
  const quiet = async (human: Human, extra: Record<string, string>, ...args: string[]) => {
    const { running, first } = await start(human, extra, args);
    if (first.q) {
      await human.answer(false);
      await running;
      assert.fail(`open-eyes ${args.join(" ")} asked: ${first.q}`);
    }
    assert.match(first.out, /^ran: /);
    return first.out;
  };
  const asks = async (human: Human, choice: "allow" | "deny", extra: Record<string, string>, ...args: string[]) => {
    const { running, first } = await start(human, extra, args);
    assert.ok(first.q, `open-eyes ${args.join(" ")} asked nothing: ${first.out}`);
    await human.click(choice);
    const out = await running;
    assert.match(out, choice === "allow" ? /^ran: / : /the user denied/);
    return out;
  };
  const ref = async (entry: string) => refOf(await cli("snapshot", "--full"), entry);
  const title = () => cli("eval", "document.title");
  const sent = (count: number) => until(async () => received.length === count, `${count} request(s), got ${received}`);
  const lastLog = () => cli("log", "--limit", "1");

  test("on a trusted origin, risky actions do not ask, happen, and the log says trust allowed them", () =>
    session(`${app}/app`, async (human) => {
      await quiet(human, trusting, "click", await ref("button Save"));
      await sent(1);
      assert.match(await lastLog(), /OK +click +button "Save".*\(allowed by trust, without asking the user: click button "Save"/);
      assert.doesNotMatch(await lastLog(), /the user allowed/);

      await cli("open", `${app}/app`);
      await cli("fill", await ref("textbox Q"), "x");
      await quiet(human, trusting, "press", "Enter");
      await sent(2);
      assert.match(await lastLog(), /press.*allowed by trust/);

      await cli("open", `${app}/app`);
      await quiet(human, trusting, "drag", await ref("button Delete"), await ref("button Bin"));
      assert.match(await lastLog(), /drag.*allowed by trust/);
      assert.equal(await title(), "dropped");

      await quiet(human, trusting, "fill", await ref("textbox Secret"), "hunter2-trusted");
      assert.match(await lastLog(), /fill.*allowed by trust/);
      assert.equal(await cli("eval", "document.querySelector('[type=password]').value"), "hunter2-trusted");
      assert.doesNotMatch(await cli("log", "--limit", "20"), /hunter2-trusted/);

      await cli("click", await ref("button Open"));
      await quiet(human, trusting, "dialog", "accept");
      assert.match(await lastLog(), /dialog.*allowed by trust/);
      assert.equal(await title(), "deleted");
    }));

  test("the same page without trust asks or refuses each of them, and the log never says trust", () =>
    session(`${app}/app`, async (human) => {
      await asks(human, "deny", wary, "click", await ref("button Save"));
      await cli("fill", await ref("textbox Q"), "x");
      await asks(human, "deny", wary, "press", "Enter");
      await asks(human, "deny", wary, "drag", await ref("button Delete"), await ref("button Bin"));
      await asks(human, "deny", wary, "fill", await ref("textbox Secret"), "hunter2-wary");
      await cli("click", await ref("button Open"));
      assert.match(await cliErrorWith(wary, "dialog", "accept"), /needs the user's own answer/);
      await cli("dialog", "dismiss");
      assert.equal(await title(), "kept");
      assert.equal(received.length, 0);
      await asks(human, "allow", wary, "click", await ref("button Save"));
      await sent(1);
      assert.match(await lastLog(), /the user allowed: click button "Save"/);
      assert.doesNotMatch(await lastLog(), /trust/);
    }));

  test("forms as React 19 renders them do not ask on a trusted origin, by click or Enter", () =>
    session(`${app}/react`, async (human) => {
      await asks(human, "deny", wary, "click", await ref("button Keep draft"));
      for (const [field, button] of [["textbox Title", "button Keep draft"], ["textbox Note", "button Keep note"]]) {
        await quiet(human, trusting, "click", await ref(button));
        await cli("fill", await ref(field), "x");
        await quiet(human, trusting, "press", "Enter");
      }
      assert.equal(await cli("eval", "submits.join()"), "Keep draft,Keep draft,Keep note,Keep note");
    }));

  test("from a trusted page, what goes to another origin still asks", () =>
    session(`${app}/cross`, async (human) => {
      for (const [field, button] of [["textbox Out", "button Go out"], ["textbox Alt", "button Elsewhere"], ["textbox Named", "button Named go"]]) {
        await asks(human, "deny", trusting, "click", await ref(button));
        await cli("fill", await ref(field), "x");
        await asks(human, "deny", trusting, "press", "Enter");
      }
      await asks(human, "deny", trusting, "click", await ref("link Delete account"));
      assert.equal(received.length, 0, "nothing was sent after Cancel");
      await asks(human, "allow", trusting, "click", await ref("button Go out"));
      await sent(1);
      assert.equal(received[0], `POST ${new URL(other).host}`);
      assert.doesNotMatch(await lastLog(), /trust/);
    }));

  test("on a trusted page, another port's iframe, a sandboxed iframe and an upload still ask", () =>
    session(`${app}/cross`, async (human) => {
      await asks(human, "deny", trusting, "click", await ref("button Framed"));
      await asks(human, "deny", trusting, "click", await ref("button Boxed"));
      const file = join(root, "trusted-upload.txt");
      writeFileSync(file, "x");
      await asks(human, "deny", trusting, "upload", await ref("textbox Resume").catch(() => ref("button Resume")), file);
      assert.equal(received.length, 0);
    }));

  test("a trusted page inside an iframe of an untrusted page still asks", () =>
    session(`${other}/outer`, async (human) => {
      await asks(human, "deny", trusting, "click", await ref("button Inner save"));
      await cli("fill", await ref("textbox Inside"), "x");
      await asks(human, "deny", trusting, "press", "Enter");
      assert.equal(received.length, 0);
    }));

  test("an expired trust asks again and is not listed", () =>
    session(`${app}/app`, async (human) => {
      const expired = config("expired", "2020-01-01T00:00:00.000Z");
      await asks(human, "deny", expired, "click", await ref("button Save"));
      assert.equal(received.length, 0);
      assert.match(await cliWith(expired, "policy"), /^trusted apps: none$/m);
    }));

  test("a destination or a page that changes after the snapshot does not get the trust", () =>
    session(`${app}/app`, async (human) => {
      let save = await ref("button Save");
      await human.evaluate(`document.getElementById("save").form.action = ${JSON.stringify(`${other}/sent`)}`);
      await asks(human, "deny", trusting, "click", save);

      await cli("open", `${app}/app`);
      save = await ref("button Save");
      await human.navigate(`${other}/app`);
      assert.match(await cliErrorWith(trusting, "click", save), /no longer loaded|the user denied|changed/);
      await cli("fill", await ref("textbox Q"), "x");
      await asks(human, "deny", trusting, "press", "Enter");
      assert.equal(received.length, 0);
    }));

  test("confirm always does not ask for a plain click on a trusted origin, and asks elsewhere", () =>
    session(`${app}/app`, async (human) => {
      const always = { ...trusting, OPEN_EYES_CONFIRM: "always" };
      await quiet(human, always, "click", await ref("button Plain"));
      assert.match(await lastLog(), /allowed by trust/);
      assert.equal(await title(), "plain");
      await cli("open", `${other}/app`);
      await asks(human, "deny", always, "click", await ref("button Plain"));
      assert.equal(await title(), "App");
    }));

  // A command that went ahead may have left a new page: "wait" draws "Hand back" on it again.
  const handBack = async (human: Human) => {
    const waiting = cli("wait", "--timeout", "20").catch(() => {});
    await sleep(500);
    await human.click("back").catch(() => {});
    await waiting;
  };
  /** The person clicks the page's own button, as the agent did not. */
  const personOpensConfirm = async (human: Human) => {
    const at = await human.evaluate(`(() => { const r = document.querySelector("button").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    const mouse = (type: string) => human.send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
    await mouse("mousePressed");
    mouse("mouseReleased").catch(() => {}); // It does not return while the confirm is open.
    await until(async () => (await cli("dialog")).includes("Delete it?"), "the confirm");
  };

  for (const [name, field, args, command] of [
    ["press Enter in a form", "textbox Q", () => ["press", "Enter"], "press Enter"],
    ["fill of a password field", "textbox Secret", (secret: string) => ["fill", secret, "hunter2-taken"], "typing into"],
  ] as const) {
    test(`Take control during the pause stops a trusted ${name}`, () =>
      session(`${app}/app`, async (human) => {
        const target = await ref(field);
        if (command === "press Enter") await cli("fill", target, "x");
        const slow = { ...trusting, OPEN_EYES_SLOWMO: "5000" };
        const running = cliWith(slow, ...args(target)).then(
          (out) => `ran: ${out}`,
          (error: { stderr: string }) => `failed: ${error.stderr.trim()}`,
        );
        await until(async () => (await human.overlay(`${OVERLAY_STATE}?.root?.textContent`)).includes(command), "the announced action");
        await human.click("take");
        const out = await running;
        const password = await human.evaluate(`document.querySelector("[type=password]")?.value`);
        await handBack(human);
        assert.match(out, /^failed: .*the user has taken control/s);
        assert.equal(received.length, 0);
        assert.equal(password, "");
      }));
  }

  test("trust does not accept a confirm the person opened", () =>
    session(`${app}/confirms`, async (human) => {
      await personOpensConfirm(human);
      try {
        assert.match(await cliErrorWith(trusting, "dialog", "accept"), /needs the user's own answer/);
      } finally {
        await human.answer(false).catch(() => {});
      }
      assert.equal(await title(), "kept");
    }));

  test("trust does not accept a confirm while the person has control", () =>
    session(`${app}/confirms`, async (human) => {
      await human.click("take");
      await personOpensConfirm(human);
      try {
        assert.match(await cliErrorWith(trusting, "dialog", "accept"), /taken control|needs the user's own answer/);
      } finally {
        await human.answer(false).catch(() => {});
        await handBack(human);
      }
    }));

  test("trust does not accept a confirm that an iframe opened, though the agent clicked there", () =>
    session(`${app}/confirms`, async () => {
      assert.match(await cliWith(trusting, "click", await ref("button Frame open")), /the page is showing a confirm: "Delete it\?"/);
      try {
        assert.match(await cliErrorWith(trusting, "dialog", "accept"), /needs the user's own answer/);
      } finally {
        await cli("dialog", "dismiss").catch(() => {});
      }
      assert.equal(await title(), "kept");
    }));

  test("a script that is already running asks once the trust is removed", () =>
    session(`${app}/app`, async (human) => {
      const revocable = config("revocable", "2999-01-01T00:00:00.000Z");
      const script = join(root, "revoked.js");
      writeFileSync(
        script,
        `await page.click({ name: "Plain", role: "button" });
         await page.waitForText("trust removed");
         await page.click({ name: "Save", role: "button" });`,
      );
      const running = asks(human, "deny", revocable, "run", script);
      running.catch(() => {}); // Awaited below.
      await until(async () => (await human.evaluate("document.title")) === "plain", "the script to start waiting");
      await cliWith(revocable, "policy", "untrust", app);
      await human.evaluate(`document.body.append("trust removed"), 1`);
      await running;
      assert.equal(received.length, 0);
    }));

  test("confirm always asks before eval, on a trusted origin too", () =>
    session(`${app}/app`, async (human) => {
      await asks(human, "deny", { ...trusting, OPEN_EYES_CONFIRM: "always" }, "eval", "document.title = 'ran'");
      assert.equal(await title(), "App");
    }));

  test("the banner says trusted page on a trusted page only", () =>
    session(`${app}/app`, async (human) => {
      const banner = () => human.overlay(`${OVERLAY_STATE}?.root?.textContent`) as Promise<string>;
      await quiet(human, trusting, "click", await ref("button Plain"));
      assert.match(await banner(), /open-eyes · trusted page · /);
      await cli("open", `${other}/app`);
      await quiet(human, trusting, "click", await ref("button Plain"));
      assert.match(await banner(), /open-eyes · /);
      assert.doesNotMatch(await banner(), /trusted page/);
    }));

  test("only a terminal can trust an app; policy lists it, and untrust and reset remove it", async () => {
    const fresh = config("no-terminal");
    const file = join(fresh.XDG_CONFIG_HOME, "open-eyes", "policy.json");
    assert.match(await cliErrorWith(fresh, "policy", "trust", "http://localhost:3000"), /yourself in a terminal/);
    assert.match(await cliErrorWith(fresh, "policy", "trust", "http://localhost:3000", "--for", "2h"), /yourself in a terminal/);
    for (const time of ["0h", "2d", "-1h", "soon"]) {
      assert.match(await cliErrorWith(fresh, "policy", "trust", "http://localhost:3000", "--for", time), /--for needs/);
    }
    assert.match(await cliErrorWith(fresh, "policy", "trust", "https://example.com"), /not a development address/);
    assert.ok(!existsSync(file), "nothing was saved");

    const until = "2999-01-01T00:00:00.000Z";
    for (const remove of [["untrust", `${app}/some/path`], ["reset"]]) {
      const saved = config("removed", until);
      assert.ok((await cliWith(saved, "policy")).includes(`trusted apps: ${app} until ${new Date(until).toLocaleString()}`));
      assert.match(await cliWith(saved, "policy", ...remove), /^trusted apps: none$/m);
      assert.match(await cliWith(saved, "policy"), /^trusted apps: none$/m);
    }
    assert.match(await cliErrorWith(fresh, "policy", "untrust", app), /was not trusted/);

    const damaged = config("public-host");
    writeFileSync(join(damaged.XDG_CONFIG_HOME, "open-eyes", "policy.json"), JSON.stringify({ trust: [{ origin: "https://example.com", until }] }));
    assert.match(await cliErrorWith(damaged, "open", fixture("links.html")), /policy cannot be read, so nothing is allowed/);
  });
  });

  test("a damaged policy file allows nothing", async () => {
    const config = { XDG_CONFIG_HOME: join(root, "damaged") };
    mkdirSync(join(root, "damaged", "open-eyes"), { recursive: true });
    writeFileSync(join(root, "damaged", "open-eyes", "policy.json"), '{"allow":["example.com"],}');
    assert.match(await cliErrorWith(config, "open", fixture("links.html")), /policy cannot be read, so nothing is allowed/);
  });

  test("clicking a form's submit button asks as Enter does", async () => {
    const ask = { OPEN_EYES_CONFIRM: "risky" };
    for (const button of ["button Go", "button Look up"]) {
      await cli("open", fixture("site-search.html"));
      assert.match(await cliWith(ask, "click", refOf(await cli("snapshot"), button)), /the page changed to .*second\.html/);
    }
    // "Log in" has none of the risky words; its form has a password field.
    await cli("open", fixture("site-search.html"));
    const snapshot = await cli("snapshot");
    await cli("fill", refOf(snapshot, "textbox User"), "ana");
    const human = await humanAt();
    try {
      const clicking = cliErrorWith(ask, "click", refOf(snapshot, "button Log in"));
      await human.click("deny");
      assert.match(await clicking, /the user denied: click button "Log in", which submits a form/);
    } finally {
      human.close();
    }
  });

  test("click on a disabled control fails instead of reporting a click", async () => {
    await cli("open", fixture("disabled.html"));
    const snapshot = await cli("snapshot");
    for (const button of ["button Pay", "button Save", "button Next step"]) {
      assert.match(await cliError("click", refOf(snapshot, button)), /is disabled, so clicking it does nothing/, button);
    }
    assert.match(await cli("click", refOf(snapshot, "button Reset")), /^clicked button "Reset"/);
    assert.equal(await cli("eval", "result.textContent"), "reset");
  });

  test("open takes a file path as well as a URL", async () => {
    const path = join(import.meta.dirname, "fixtures", "second.html");
    assert.equal(await cli("open", path), fixture("second.html"));
    assert.equal(await cli("open", "./test/fixtures/second.html"), fixture("second.html")); // From the working directory.
    assert.match(await cliError("open", join(import.meta.dirname, "fixtures", "missing.html")), /no such file: .*missing\.html/);
  });

  test("open waits for a page that renders after loading, or loads again", async () => {
    await cli("open", fixture("late.html"));
    assert.match(await cli("snapshot"), /heading Rendered\nbutton Go @\d+/);
    await cli("open", fixture("reloads.html"));
    assert.match(await cli("snapshot"), /heading Second load/);
  });

  test("press sends key combinations", async () => {
    await cli("open", fixture("form.html"));
    await cli("fill", refOf(await cli("snapshot"), "textbox Name"), "Ana María");
    await cli("press", process.platform === "darwin" ? "Meta+a" : "Control+a");
    await cli("press", "Backspace");
    assert.equal(await cli("eval", "document.getElementById('name').value"), "");
    await cli("press", "Tab");
    assert.equal(await cli("eval", "document.activeElement.id"), "tos");
    assert.match(await cli("press", "Shift+Tab"), /^pressed Shift\+Tab/);
    assert.equal(await cli("eval", "document.activeElement.id"), "name");
    assert.match(await cliError("press", "Hyper+a"), /unknown key "Hyper\+a"; .*Alt\+, Control\+, Meta\+ or Shift\+/);
  });

  test("open refuses the browser's own pages", async () => {
    assert.match(await cliError("open", "chrome://password-manager/passwords"), /chrome: pages are the browser's own/);
    assert.doesNotMatch(await cli("status"), /password-manager/);
  });

  test("click --right opens a context menu, --double double-clicks", async () => {
    await cli("open", fixture("clicks.html"));
    const cell = refOf(await cli("snapshot"), "button Cell");
    const right = await cli("click", cell, "--right");
    assert.match(right, /^right-clicked button "Cell"/);
    assert.match(right, /\+ +menuitem Rename @\d+/);
    assert.match(await cli("click", cell, "--double"), /^double-clicked button "Cell"[^]*\+ +button Editing/);
    assert.match(await cliError("click", cell, "--right", "--double"), /not both/);
  });

  test("rich-text editors and named images get refs", async () => {
    await cli("open", fixture("editor.html"));
    const snapshot = await cli("snapshot");
    assert.match(await cli("fill", refOf(snapshot, "Message"), "Hola"), /^filled generic "Message"/);
    assert.equal(await cli("eval", "document.querySelector('[contenteditable]').textContent"), "Hola");
    // The same inside an iframe, whose body is the editor.
    assert.match(await cli("fill", refOf(snapshot, "Old comment"), "Nuevo"), /^filled /);
    assert.equal(await cli("eval", "document.querySelector('iframe').contentDocument.body.textContent"), "Nuevo");
    assert.match(await cli("hover", refOf(snapshot, "image User avatar")), /\+ +"Ana María, admin"/);
  });

  test("drag moves an element onto another, by drag and drop or by mouse", async () => {
    await cli("open", fixture("drag.html"));
    const snapshot = await cli("snapshot");
    // draggable="true" elements get refs; Chromium calls them groups.
    const [card, done] = [...snapshot.matchAll(/^group @(\d+)$/gm)].map((m) => `@${m[1]}`);
    assert.match(await cli("drag", card, done), /^dragged group "" to group ""/);
    assert.match(await cli("eval", "document.getElementById('done').textContent"), /got Card 1/);
    await cli("drag", refOf(snapshot, "button Knob"), refOf(snapshot, "button Slot"));
    assert.equal(await cli("eval", "document.getElementById('slot').textContent"), "Knob here");
    assert.match(await cliError("drag", card), /usage: open-eyes drag <@N> <@M>/);
  });

  test("snapshot --find shows a table cell with its whole row", async () => {
    await cli("open", fixture("table.html"));
    assert.doesNotMatch(await cli("snapshot"), /^\s*row$/m, "other snapshots stay without row lines");
    const found = await cli("snapshot", "--find", "jsmith");
    assert.match(found, /row\n +"Smith"\n +"jsmith@example\.com"\n +"\$50\.00"\n +link edit @\d+/);
    assert.doesNotMatch(found, /Bach/);
  });

  test("a page behind HTTP authentication says how to log in, and its password is kept nowhere", async () => {
    const login = `Basic ${Buffer.from("admin:s3cret-pw").toString("base64")}`;
    const server = createServer((request, response) => {
      if (request.headers.authorization === login) return response.end("<h1>Inside</h1>");
      response.writeHead(401, { "www-authenticate": 'Basic realm="intranet"' }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      assert.match(await cliError("open", `http://${host}/admin`), /asks for a user name and password \(HTTP authentication\); if the user gives them to you, open http:\/\/USER:PASSWORD@/);
      assert.equal(await cli("open", `http://admin:s3cret-pw@${host}/admin`), `http://${host}/admin`);
      const inside = await cli("snapshot");
      assert.match(inside, /heading Inside/);
      assert.match(inside, /^url: http:\/\/127\.0\.0\.1:\d+\/admin\ntitle: ""$/m, "a page without a title has none, and its URL keeps no password");
      assert.doesNotMatch(await cli("log", "--limit", "5"), /s3cret-pw/);
      await cliError("open", `${host}/admin?token=s3cret-pw`);
      await cliError("open", `view-source:http://admin:s3cret-pw@${host}/admin`).catch(() => {});
      await cliError("open", `${host}/go/https://admin:s3cret-pw@example.com/`);
      await cliError("open", `${host}/go/https%3A%2F%2Fadmin%3As3cret-pw%40example.com%2F`);
      await cli("open", "file:///https://alice:s3cret-pw#word@example.com/").catch(() => {});
      const usage = await cli("usage");
      assert.doesNotMatch(usage, /s3cret-pw/);
      assert.match(usage, /^open view-source:\s+\d/m);
      await cli("trace", "start", "Log in to the intranet");
      await cli("open", `http://admin:s3cret-pw@${host}/admin`);
      const id = (await cli("trace", "stop", "done")).match(/stopped trace ([\w-]+)/)![1];
      assert.doesNotMatch(readFileSync(join(root, "state", "open-eyes", "traces", `${id}.jsonl`), "utf8"), /s3cret-pw/);
      await cli("trace", "delete", id);
    } finally {
      server.close();
    }
  });

  test("hover opens menus and tooltips and reports them", async () => {
    await cli("open", fixture("hover.html"));
    const snapshot = await cli("snapshot");
    assert.doesNotMatch(snapshot, /Laptops/);

    const menu = await cli("hover", refOf(snapshot, "link Products"));
    assert.match(menu, /^hovered over link "Products"\nchanges:/);
    assert.match(menu, /\+ +link Laptops @\d+/);
    assert.match(menu, /\+ +link Phones @\d+/);

    const tip = await cli("hover", refOf(snapshot, "button Help"));
    assert.match(tip, /\+ +tooltip Opens the user guide/);
  });

  test("upload attaches files after the user allows it, and logs only their names", async () => {
    const file = join(root, "cv-secret-contents.pdf");
    writeFileSync(file, "top secret file body");
    await cli("open", fixture("files.html"));
    const snapshot = await cli("snapshot");
    const resume = refOf(snapshot, "button Resume");

    assert.match(await cli("upload", resume, file), /^uploaded cv-secret-contents\.pdf to button "Resume"/);
    assert.equal(await cli("eval", "document.getElementById('names').textContent"), "cv: cv-secret-contents.pdf");

    // A styled button whose file input is hidden: the form's only file input is used.
    await cli("upload", refOf(snapshot, "button Attach"), file);
    assert.equal(await cli("eval", "document.getElementById('names').textContent"), "hidden: cv-secret-contents.pdf");

    assert.match(await cliError("upload", resume, join(root, "missing.pdf")), /no such file/);
    assert.match(await cliError("upload", refOf(snapshot, "link Download notes"), file), /no file input belongs to it/);

    const human = await humanAt();
    try {
      const asking = cliErrorWith({ OPEN_EYES_CONFIRM: "risky" }, "upload", resume, file);
      await human.click("deny");
      assert.match(await asking, /the user denied: upload cv-secret-contents\.pdf/);
    } finally {
      human.close();
    }
    const log = await cli("log", "--limit", "10");
    assert.match(log, /upload +button "Resume" <- cv-secret-contents\.pdf/);
    assert.doesNotMatch(log, /top secret file body/);
  });

  test("downloads are saved to a known folder and reported", async () => {
    await cli("open", fixture("files.html"));
    const link = refOf(await cli("snapshot"), "link Download notes");
    const first = await cli("click", link);
    const saved = first.match(/\ndownloaded (.+)$/)?.[1] ?? "";
    assert.equal(dirname(saved), env.OPEN_EYES_DOWNLOADS);
    assert.match(basename(saved), /^notes( \(\d+\))?\.txt$/);
    assert.equal(readFileSync(saved, "utf8"), "hello from open-eyes");
    // Another download never overwrites an earlier one.
    const second = (await cli("click", link)).match(/\ndownloaded (.+)$/)?.[1];
    assert.ok(second && second !== saved, `a new file, not ${saved}`);
    assert.equal(readFileSync(second, "utf8"), "hello from open-eyes");
    assert.match(await cli("log", "--limit", "1"), /click +link "Download notes" \(downloaded notes \(\d+\)\.txt\)/);
  });

  // A download that starts and never ends.
  async function endlessDownload(onclick = "") {
    const server = createServer((request, response) => {
      if (request.url === "/") return response.end(`<!doctype html><title>Slow</title><a href="/file" onclick="${onclick}">Download big</a>`);
      response.writeHead(200, { "content-disposition": 'attachment; filename="big.bin"', "content-length": "1000000" });
      response.write("x".repeat(100_000));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` };
  }

  test("a dialog that opens while a download is awaited ends the click at once", async () => {
    const { server, url } = await endlessDownload("setTimeout(() => alert('Meanwhile'), 2000)");
    try {
      await cli("open", url);
      const clicking = execFileAsync(process.execPath, [CLI, "click", refOf(await cli("snapshot"), "link Download big")], { env });
      let printed = 0;
      clicking.child.stdout!.once("data", () => (printed = Date.now()));
      const click = await clicking;
      assert.ok(Date.now() - printed < 5000, `click exited ${Date.now() - printed} ms after its answer`);
      assert.match(click.stdout, /the page is showing an alert: "Meanwhile"/);
      assert.equal(click.stderr, "");
      assert.match(await cli("dialog", "accept"), /^closed the alert "Meanwhile"/);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("a download cut by a lost connection is not reported as timed out", async () => {
    const { server, url } = await endlessDownload();
    try {
      await cli("connect", "--endpoint", (await browserVersion(port))!.webSocketDebuggerUrl);
      const daemonPid = JSON.parse(readFileSync(join(env.XDG_STATE_HOME, "open-eyes", "shared", "daemonPid.json"), "utf8")).value;
      await cli("open", url);
      const link = refOf(await cli("snapshot"), "link Download big");
      const started = Date.now();
      const clicking = execFileAsync(process.execPath, [CLI, "click", link], { env });
      clicking.catch(() => {});
      await sleep(3000);
      process.kill(daemonPid);
      const { stdout, stderr } = await clicking.catch((error: { stdout: string; stderr: string }) => error);
      assert.ok(Date.now() - started < 20_000, `click took ${Date.now() - started} ms`);
      assert.match(stdout + stderr, /did not finish|connection closed/);
      assert.doesNotMatch(stdout + stderr, /timed out/);
    } finally {
      await cli("disconnect").catch(() => {});
      server.closeAllConnections();
      server.close();
    }
  });

  test("actions wait for the content they fetched, but never hang on a request", async () => {
    // A search box that, like Wikipedia's, fetches suggestions after a debounce.
    const page = `<!doctype html><title>Search</title><input aria-label="Query"><button>Poll forever</button><ul></ul>
      <script>
        let timer;
        document.querySelector("input").addEventListener("input", (event) => {
          clearTimeout(timer);
          timer = setTimeout(async () => {
            const items = await (await fetch("/suggest?q=" + event.target.value)).json();
            document.querySelector("ul").innerHTML = items.map((i) => "<li>" + i + "</li>").join("");
          }, 200);
        });
        document.querySelector("button").addEventListener("click", () => fetch("/never"));
      </script>`;
    const server = createServer((request, response) => {
      if (request.url === "/") return response.end(page);
      if (request.url?.startsWith("/suggest")) {
        return setTimeout(() => response.end(JSON.stringify(["Chromium browser", "Chromium element"])), 700);
      }
      // /never: keep the request open.
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    try {
      await cli("open", `http://127.0.0.1:${port}/`);
      const snapshot = await cli("snapshot");
      const filled = await cli("fill", refOf(snapshot, "textbox Query"), "chromium");
      assert.match(filled, /\+ +"Chromium browser"/, "suggestions fetched after a debounce are reported");

      const started = Date.now();
      await cli("click", refOf(snapshot, "button Poll forever"));
      assert.ok(Date.now() - started < 6000, "a request that never ends does not hold the action");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("screenshot writes a PNG", async () => {
    const file = await cli("screenshot", join(root, "shot.png"));
    assert.ok(existsSync(file));
    assert.equal(readFileSync(file).subarray(1, 4).toString(), "PNG");
  });

  test("screenshot --scope captures only that element, even off screen", async () => {
    await cli("open", fixture("tall.html"));
    const ref = (await cli("snapshot", "--find", "Bottom button")).match(/button Bottom button @(\d+)/)?.[1];
    assert.ok(ref, "the button has a ref");
    const file = await cli("screenshot", join(root, "button.png"), "--scope", `@${ref}`);
    const png = readFileSync(file);
    const size = JSON.parse(await cli("eval", "JSON.stringify((({ width, height }) => [width, height])(document.querySelector('button').getBoundingClientRect()))"));
    const captured = [png.readUInt32BE(16), png.readUInt32BE(20)];
    captured.forEach((px, i) => assert.ok(Math.abs(px - size[i]) <= 1, `captured ${captured} for an element of ${size}`)); // Fractional sizes round either way.
    assert.match(await cliError("screenshot", "--scope", "@99999"), /@99999/);
  });

  test("actions find elements by name, without a snapshot", async () => {
    await cli("open", fixture("form.html"));
    assert.match(await cli("fill", "--name", "Name", "Eva"), /filled textbox "Name"/);
    await cli("click", "--name", "accept terms", "--role", "checkbox");
    await cli("click", "--name", "Send");
    assert.equal(await cli("eval", "document.getElementById('out').textContent"), "Hello, Eva (accepted)");
    const ambiguous = await cliError("click", "--name", "e");
    assert.match(ambiguous, /elements match "e"; use a ref or add a role/);
    assert.match(ambiguous, /button "Send" @\d+/);
    assert.match(await cliError("click", "--name", "Nowhere"), /nothing named "Nowhere"/);
    assert.match(await cliError("click", "--name", "Send", "--role", "link"), /nothing named link "Send"/);
    const script = join(root, "by-name.js");
    writeFileSync(script, `await page.click({ name: "Next page", role: "link" }); return page.url();`);
    assert.match(await cli("run", script), /second\.html$/);
  });
  test("iframes, same-origin and cross-origin, are read and driven like the page", async () => {
    // localhost and 127.0.0.1 are different sites, so the second iframe runs in its own process.
    const server = createServer((request, response) => {
      const port = (server.address() as { port: number }).port;
      const pages: Record<string, string> = {
        "/": `<title>Shop</title><h1>Checkout</h1>
          <iframe src="/same" title="Coupon" style="border: 4px solid; margin: 20px"></iframe>
          <div style="height: 1500px"></div>
          <iframe src="http://127.0.0.1:${port}/cross" style="margin-left: 120px" width="400" height="200"></iframe>`,
        "/same": `<button onclick="this.textContent = 'Applied'">Apply coupon</button>`,
        "/cross": `<title>Payment</title><div style="height: 100px"></div>
          <label>Card number <input></label>
          <button onclick="document.querySelector('p').textContent = 'Paid with ' + document.querySelector('input').value">Pay</button><p></p>`,
      };
      response.setHeader("content-type", "text/html");
      response.end(pages[request.url ?? ""] ?? "");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    try {
      await cli("open", `http://localhost:${port}/`);
      const full = await cli("snapshot", "--full");
      assert.match(full, /^iframe Coupon\n  button Apply coupon @\d+$/m);
      assert.match(full, /^iframe Payment\n  "Card number"\n  textbox Card number @\d+\n  button Pay @\d+$/m);
      assert.match(await cli("snapshot", "--find", "Card"), /iframe Payment\n  "Card number"\n  textbox Card number @\d+/);
      const onScreen = await cli("snapshot");
      assert.doesNotMatch(onScreen, /Card number/);
      assert.match(onScreen, /off screen: 4 more lines\. Outline:\niframe Payment \(below\)/);

      // Clicks land at the element's real position in the window, also below the fold.
      assert.match(await cli("click", refOf(full, "button Apply coupon")), /\+ +button Applied( \[focused\])? @\d+/);
      await cli("fill", refOf(full, "textbox Card number"), "42424");
      await cli("press", "Backspace"); // Keys go to the focused field, inside the iframe.
      assert.match(await cli("click", "--name", "Pay"), /\+ +"Paid with 4242"/);
      assert.match(await cli("snapshot", "--scope", refOf(full, "button Pay")), /^button Pay( \[focused\])? @\d+$/m);

      await cli("policy", "block", "127.0.0.1");
      assert.match(await cliError("click", refOf(full, "button Pay")), /in an iframe from http:\/\/127\.0\.0\.1:\d+\/cross, but 127\.0\.0\.1 is blocked/);
    } finally {
      await cli("policy", "reset");
      server.close();
    }
  });

  describe("fill reads the field back (#313)", () => {
    // Input.insertText sends no keydown of its own.
    const KEYS_ONLY = `onkeydown="this.last=event.key" onbeforeinput="if(event.inputType==='insertText'&&event.data!==this.last)event.preventDefault()"`;
    const CLEARS = `oninput="const t=this;setTimeout(()=>t.value='',30)"`;
    const JUMPS_ONCE = `onfocus="if(!this.done){this.done=1;const o=this.nextElementSibling;setTimeout(()=>o.focus(),0)}"`;
    const JUMPS = `onfocus="const o=this.nextElementSibling;setTimeout(()=>o.focus(),0)"`;
    const other = (name: string) => `<input aria-label="${name}">`;
    const widget = `<input aria-label="Jump" ${JUMPS_ONCE}>${other("Beside")}<input aria-label="Keys" ${KEYS_ONLY}>
      <input aria-label="Reverted" ${CLEARS}><input type="date" aria-label="Departure">
      <select aria-label="Country"><option>Choose one</option><option>Ecuador</option></select>`;
    const shadow = (mode: string) =>
      `<div id="host"></div><script>host.attachShadow({ mode: "${mode}" }).innerHTML = ${JSON.stringify(widget)}</script>`;

    const pages: Record<string, string> = {
      "/plain": `<input aria-label="Plain"><textarea aria-label="Area"></textarea>
        <div contenteditable role="textbox" aria-label="Editor">old</div>
        <input type="email" aria-label="Mail"><input type="number" aria-label="Amount"><input type="search" aria-label="Query">`,
      "/focus": `<input aria-label="Once" ${JUMPS_ONCE}>${other("First")}
        <input type="password" aria-label="Pin" ${JUMPS_ONCE}>${other("Second")}
        <input aria-label="Always" ${JUMPS}>${other("Third")}
        <input type="date" aria-label="Departure" ${JUMPS}>${other("Fourth")}
        <input aria-label="Late" id="late">
        <script>late.addEventListener("focus", () => { const next = late.cloneNode(); late.replaceWith(next); next.focus(); }, { once: true })</script>`,
      "/formats": `<input type="tel" aria-label="Phone" oninput="const d=this.value.replace(/\\D/g,'');if(d.length===10)this.value='('+d.slice(0,3)+') '+d.slice(3,6)+'-'+d.slice(6)">
        <input maxlength="3" aria-label="Code">`,
      "/refused": `<input aria-label="Reverted" ${CLEARS}>
        <input aria-label="Digits" onbeforeinput="if(/\\D/.test(event.data??''))event.preventDefault()">
        <input aria-label="React" value="old" oninput="const t=this;setTimeout(()=>t.value='old',30)">
        <input aria-label="Keys" value="before" ${KEYS_ONLY}>
        <input aria-label="Wipe" value="old"><input type="number" aria-label="Count" value="5">
        <textarea aria-label="Lines" ${KEYS_ONLY}></textarea><input aria-label="Same" value="abc" maxlength="3">
        <script>window.keys = []; for (const type of ["keydown", "keyup"]) addEventListener(type, (e) => keys.push([e.key, e.keyCode]), true)</script>`,
      "/replaced": `<input aria-label="Keyed" oninput="this.replaceWith(Object.assign(this.cloneNode(), { value: '' }))">
        <input aria-label="Removed" oninput="this.remove()">
        <input aria-label="Accepted" oninput="const v=this.value,t=this;setTimeout(()=>t.outerHTML='<p>Saved: '+v+'</p>',30)">
        <input type="search" aria-label="Go" oninput="location.href='/next'">`,
      "/next": "<title>Results</title><h1>Results</h1>",
      "/secret": `<input type="password" aria-label="Secret" ${CLEARS}><input type="password" aria-label="Short" maxlength="3">`,
      // React hears of a value only if the native setter set it.
      "/dates": `<input type="date" aria-label="Departure" min="2030-01-01" max="2030-12-31"><input type="time" aria-label="Alarm">
        <input type="datetime-local" aria-label="Meeting"><input type="month" aria-label="Billing"><input type="week" aria-label="Sprint">
        <input type="date" aria-label="Frozen" value="2020-01-01" readonly><input type="date" aria-label="Off" value="2020-01-01" disabled>
        <script>
          window.seen = {};
          for (const input of document.querySelectorAll("input")) {
            const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
            let tracked = input.value, state = input.value;
            Object.defineProperty(input, "value", { get() { return native.get.call(this); }, set(v) { tracked = String(v); native.set.call(this, v); } });
            const heard = (event) => {
              (seen[input.ariaLabel] ??= new Set()).add(event.type);
              if (input.value !== tracked) state = tracked = input.value;
              setTimeout(() => (input.value = state), 0);
            };
            input.addEventListener("input", heard);
            input.addEventListener("change", heard);
          }
        </script>`,
      "/in-frame": `<iframe src="/widget" width="600" height="200"></iframe>`,
      "/open-shadow": shadow("open"),
      "/closed-shadow": shadow("closed"),
      "/widget": widget,
    };
    const server = createServer((request, response) => {
      const { port } = server.address() as AddressInfo;
      response.setHeader("content-type", "text/html");
      // localhost and 127.0.0.1 are different sites, so this iframe runs in its own process.
      const cross = `<iframe src="http://127.0.0.1:${port}/widget" width="600" height="200"></iframe>`;
      response.end(request.url === "/cross-frame" ? cross : (pages[request.url!] ?? ""));
    });
    let site = "";
    before(async () => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      site = `http://localhost:${(server.address() as AddressInfo).port}`;
    });
    after(() => {
      server.closeAllConnections();
      server.close();
    });

    const open = async (path: string) => {
      await cli("open", site + path);
      return cli("snapshot", "--full");
    };
    const field = (snapshot: string, name: string) => {
      const line = snapshot.split("\n").find((l) => new RegExp(`^ *(?!spinbutton |button )\\S+ ${name}( .*)? @\\d+$`).test(l));
      assert.ok(line, `no ref for the field ${name} in:\n${snapshot}`);
      return line.match(/@\d+$/)![0];
    };
    const tried = (...args: string[]) =>
      cli(...args).then(
        (out) => `ran: ${out}`,
        (error: { stderr: string }) => `failed: ${error.stderr.trim()}`,
      );
    const value = (name: string) =>
      cli("eval", `document.querySelector('[aria-label="${name}"]').value`);

    test("plain fields, line breaks, spaces and the same text again still say filled", async () => {
      const snapshot = await open("/plain");
      for (const [name, text] of [
        ["Plain", "Ana"],
        ["Plain", "Ana"],
        ["Area", "one\r\ntwo\nthree"],
        ["Editor", "two  spaces\nand a line"],
        ["Editor", "two  spaces\nand a line"],
        ["Mail", "ana@example.com"],
        ["Amount", "12.5"],
        ["Query", "open eyes"],
      ]) {
        // A number input is itself a spinbutton.
        const ref = name === "Amount" ? refOf(snapshot, "spinbutton Amount") : field(snapshot, name);
        const out = await cli("fill", ref, text);
        assert.match(out.split("\n")[0], new RegExp(`^filled \\S+ "${name}"$`), name);
      }
      assert.equal(await value("Area"), "one\ntwo\nthree");
      assert.equal(await value("Amount"), "12.5");
    });

    test("focus the page moves once is put back, for a text and a password field", async () => {
      const snapshot = await open("/focus");
      for (const [name, beside] of [["Once", "First"], ["Pin", "Second"]]) {
        assert.match(await tried("fill", field(snapshot, name), "1234"), /^ran: filled/, name);
        assert.equal(await value(name), "1234", name);
        assert.equal(await value(beside), "", beside);
      }
    });

    test("focus the page keeps moving fails, and the text goes into no other field", async () => {
      const snapshot = await open("/focus");
      for (const [name, beside, text] of [["Always", "Third", "hello"], ["Departure", "Fourth", "2026-12-31"]]) {
        assert.match(await tried("fill", field(snapshot, name), text), /^failed: .*the keyboard focus moved before the text was typed;/, name);
        assert.equal(await value(name), "", name);
        assert.equal(await value(beside), "", beside);
      }
    });

    test("a field replaced as it takes the focus does not pass the text to the new one", async () => {
      const snapshot = await open("/focus");
      assert.match(await tried("fill", field(snapshot, "Late"), "hello"), /^failed: .*(gone|replaced|moved).*snapshot/);
      assert.equal(await value("Late"), "");
    });

    test("a field that formats or cuts the text is filled, and says what it shows now", async () => {
      const snapshot = await open("/formats");
      assert.match(await tried("fill", field(snapshot, "Phone"), "5551234567"), /^ran: filled [^\n]*\(555\) 123-4567/);
      const cut = await tried("fill", field(snapshot, "Code"), "abcdef");
      assert.match(cut, /^ran: filled [^\n]*abc(?!def)/);
      assert.match(cut.split("\n")[0], /part/);
    });

    test("a field that does not take the text fails, by command and in a run script", async () => {
      const snapshot = await open("/refused");
      for (const [name, text] of [["Reverted", "hello"], ["Digits", "hello"], ["React", "new"]]) {
        assert.match(await tried("fill", field(snapshot, name), text), /^failed: /, name);
      }
      const script = join(root, "not-taken.js");
      writeFileSync(script, `await page.fill({ name: "Reverted" }, "hello"); return "went on";`);
      assert.match(await tried("run", script), /^failed: /);
    });

    test("a field that only takes real key presses gets the text, punctuation included", async () => {
      const snapshot = await open("/refused");
      const text = "O'Brien #1.50! (ok)";
      assert.match(await tried("fill", field(snapshot, "Keys"), text), /^ran: filled textbox "Keys"(\n|$)/);
      assert.equal(await value("Keys"), text);
      await cli("press", ".");
      await cli("press", "!");
      const keys = JSON.parse(await cli("eval", "JSON.stringify(keys)")) as [string, number][];
      for (const key of [".", "!"]) assert.ok(keys.some(([k]) => k === key), `no key event for ${key}`);
      // The key codes of Page Up to Down arrow, Insert and Delete.
      const commands = keys.filter(([k, code]) => /^[^a-z0-9 ]$/i.test(k) && ((code >= 33 && code <= 40) || code === 45 || code === 46));
      assert.deepEqual(commands, []);
    });

    test("text with a line break or a tab is never typed with key presses, so no Enter or Tab is sent", async () => {
      const snapshot = await open("/refused");
      for (const [name, text] of [["Lines", "one\ntwo"], ["Lines", "one\r\ntwo"], ["Lines", "one\ttwo"], ["Keys", "one\ntwo"]]) {
        assert.match(await tried("fill", field(snapshot, name), text), /^failed: /, JSON.stringify(text));
      }
      assert.doesNotMatch(await cli("eval", "JSON.stringify(keys)"), /"(Enter|Tab|\\r|\\n|\\t)"/);
    });

    test("a text cut to what the field already held is filled, and says only a part fits", async () => {
      const snapshot = await open("/refused");
      const out = await tried("fill", field(snapshot, "Same"), "abcdef");
      assert.match(out, /^ran: filled textbox "Same"/);
      assert.match(out.split("\n")[0], /part/);
      assert.equal(await value("Same"), "abc");
    });

    test("letters in a number field that had a value fail, and say the old value was erased", async () => {
      const snapshot = await open("/refused");
      assert.match(await tried("fill", refOf(snapshot, "spinbutton Count"), "abc"), /^failed: .*old value was erased/);
      assert.equal(await value("Count"), "");
    });

    test("an empty text clears the field, and fails on one that writes its value back", async () => {
      const snapshot = await open("/refused");
      assert.match(await tried("fill", field(snapshot, "Wipe"), ""), /^ran: filled textbox "Wipe"/);
      assert.equal(await value("Wipe"), "");
      assert.match(await tried("fill", field(snapshot, "React"), ""), /^failed: /);
    });

    const gone = (name: string) =>
      new RegExp(`^ran: typed into textbox "${name}", but the field is no longer on the page; check what the page did with the text\\n`);

    test("a field gone after typing is neither an error nor \"filled\", and its replacement gets no text", async () => {
      const snapshot = await open("/replaced");
      assert.match(await tried("fill", field(snapshot, "Keyed"), "hello"), gone("Keyed"));
      assert.equal(await value("Keyed"), "");
      assert.match(await tried("fill", field(snapshot, "Removed"), "hello"), gone("Removed"));
      const accepted = await tried("fill", field(snapshot, "Accepted"), "Ana");
      assert.match(accepted, gone("Accepted"));
      assert.match(accepted, /Saved: Ana/);
    });

    test("a search box whose page navigates is filled, and reports the new page", async () => {
      const snapshot = await open("/replaced");
      assert.match(await tried("fill", field(snapshot, "Go"), "x"), /^ran: filled [^]*the page changed to .*\/next/);
    });

    test("a password that is not taken fails without showing it in a message, log or trace", async () => {
      const snapshot = await open("/secret");
      await cli("trace", "start", "Secret");
      let refused = "";
      let cut = "";
      try {
        refused = await tried("fill", field(snapshot, "Secret"), "hunter2-secret");
        cut = await tried("fill", field(snapshot, "Short"), "hunter2-secret");
      } finally {
        const id = (await cli("trace", "stop", "failed")).match(/stopped trace ([\w-]+)/)![1];
        const stored = readFileSync(join(root, "state", "open-eyes", "traces", `${id}.jsonl`), "utf8");
        await cli("trace", "delete", id);
        assert.doesNotMatch(stored, /hunter2/);
      }
      assert.match(refused, /^failed: .*"Secret".*did not take/);
      assert.match(cut.split("\n")[0], /^ran: filled textbox "Short".*\b3\b/);
      assert.doesNotMatch(refused + cut, /hun/);
      assert.doesNotMatch(await cli("log", "--limit", "5"), /hunter2/);
    });

    test("date and time fields have a ref with their name and value", async () => {
      await open("/dates");
      await cli("eval", "const set = (name, v) => (document.querySelector('[aria-label=' + name + ']').value = v); set('Departure', '2030-05-06'); set('Alarm', '08:30')");
      const snapshot = await cli("snapshot", "--full");
      for (const name of ["Departure", "Alarm", "Meeting", "Billing", "Sprint"]) field(snapshot, name);
      assert.match(snapshot, /Departure value=.*2030.* @\d+$/m);
      assert.match(snapshot, /Alarm value=.*30.* @\d+$/m);
    });

    test("fill takes date and time values in the input's format, and React sees them", async () => {
      const snapshot = await open("/dates");
      for (const [name, text] of [
        ["Departure", "2026-12-31"],
        ["Alarm", "08:30"],
        ["Meeting", "2026-12-31T08:30"],
        ["Billing", "2026-12"],
        ["Sprint", "2026-W52"],
      ]) {
        assert.match(await tried("fill", field(snapshot, name), text), new RegExp(`^ran: filled [^\\n]*"${name}"`), name);
        assert.equal(await value(name), text, name);
        assert.equal(await cli("eval", `[...seen.${name}].sort().join()`), "change,input", name);
        assert.match(await tried("fill", field(snapshot, name), text), /^ran: filled/, `${name} again`);
        assert.match(await tried("fill", field(snapshot, name), ""), /^ran: filled/, `clear ${name}`);
        assert.equal(await value(name), "", name);
      }
    });

    test("a date or time value in the wrong format fails with the right one, and keeps the old value", async () => {
      const snapshot = await open("/dates");
      for (const [name, good, bad, example] of [
        ["Departure", "2030-05-06", "31/12/2026", /\d{4}-\d{2}-\d{2}/],
        ["Departure", "2030-05-06", "2026-02-30", /\d{4}-\d{2}-\d{2}/],
        ["Alarm", "08:30", "8.30 pm", /\d{2}:\d{2}/],
        ["Meeting", "2030-05-06T08:30", "2026-12-31", /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/],
        ["Billing", "2030-05", "December 2026", /\d{4}-\d{2}/],
        ["Sprint", "2030-W05", "52", /\d{4}-W\d{2}/],
      ] as const) {
        const ref = field(snapshot, name);
        await cli("fill", ref, good);
        const out = await tried("fill", ref, bad);
        assert.match(out, /^failed: /, `${name} ${bad}`);
        assert.match(out.replaceAll(bad, ""), example, name);
        assert.equal(await value(name), good, name);
      }
    });

    test("fill on a part of a date or time field, or its picker button, fills the whole field", async () => {
      const lines = (await open("/dates")).split("\n");
      const from = lines.findIndex((l) => / Alarm( |$)/.test(l));
      for (const [what, text] of [[/^ *spinbutton .*Hours.* @\d+$/, "09:45"], [/^ *button .* @\d+$/, "17:05"]] as const) {
        const line = lines.slice(from + 1).find((l) => what.test(l));
        assert.ok(line, `no ${what} after Alarm in:\n${lines.join("\n")}`);
        assert.match(await tried("fill", line.match(/@\d+$/)![0], text), /^ran: filled/, line);
        assert.equal(await value("Alarm"), text, line);
      }
    });

    test("read-only and disabled date fields are refused", async () => {
      const snapshot = await open("/dates");
      for (const name of ["Frozen", "Off"]) {
        assert.match(await tried("fill", field(snapshot, name), "2026-12-31"), /^failed: .*read-only/, name);
        assert.equal(await value(name), "2020-01-01");
      }
    });

    for (const path of ["/in-frame", "/cross-frame", "/open-shadow", "/closed-shadow"]) {
      test(`the same in ${path.replace("/", "")}`, async () => {
        const snapshot = await open(path);
        const wrong: string[] = [];
        for (const [name, text, expected] of [
          ["Jump", "one", /^ran: filled/],
          ["Keys", "two", /^ran: filled/],
          ["Reverted", "three", /^failed: .*did not take/],
          ["Departure", "2026-12-31", /^ran: filled/],
          ["Country", "Ecuador", /^ran: chose "Ecuador"/],
        ] as const) {
          const out = await tried("fill", field(snapshot, name), text);
          if (!expected.test(out)) wrong.push(`${name}: ${out}`);
        }
        assert.deepEqual(wrong, []);
        const now = await cli("snapshot", "--full");
        assert.match(now, /Jump value=one( |$)/m);
        assert.match(now, /Keys value=two( |$)/m);
        assert.doesNotMatch(now, /Beside value=/);
        assert.match(now, /Departure value=.*2026/);
        assert.match(now, /Country value=Ecuador/);
      });
    }
  });
});
