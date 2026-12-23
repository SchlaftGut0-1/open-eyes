import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";

const root = mkdtempSync(join(tmpdir(), "open-eyes-question-"));
after(() => rmSync(root, { recursive: true, force: true }));
const dir = join(root, "open-eyes");
const file = join(dir, "question.json");

const ASKER = `
  import { createInterface } from "node:readline";
  const { ask } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "..", "src", "question.ts")).href)});
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  let opening;
  const cdp = {
    on(event, handler) { if (event === "Page.javascriptDialogOpening") opening = handler; return () => {}; },
    async send(method, params) {
      if (method === "Target.attachToTarget") return { sessionId: "s" };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "t", loaderId: "l" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
      if (method !== "Runtime.evaluate") return {};
      opening({ type: "confirm", message: JSON.parse(params.expression.slice("confirm(".length, -1)) }, "s");
      console.log("asking");
      await lines.next();
      return { result: { value: false } };
    },
  };
  console.log("ready");
  await lines.next();
  console.log(await ask(cdp, "t", "rest", 60000).catch((error) => error.message));
  process.exit();
`;

function asker() {
  const child = spawn(process.execPath, ["--input-type=module", "-e", ASKER], {
    env: { ...process.env, XDG_STATE_HOME: root, OPEN_EYES_SPACE: "" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return { child, next: async () => (await lines.next()).value as string, send: () => child.stdin.write("go\n") };
}

test("of two commands asking at once after a command died, one asks and question.json stays its own, whole", { timeout: 120_000 }, async () => {
  mkdirSync(dir, { recursive: true });
  const dead = spawn(process.execPath, ["-e", ""]);
  await once(dead, "exit");
  for (let round = 0; round < 15; round++) {
    writeFileSync(file, JSON.stringify({ pid: dead.pid }));
    const askers = [asker(), asker()];
    try {
      await Promise.all(askers.map((a) => a.next()));
      for (const a of askers) a.send();
      const said = await Promise.all(askers.map((a) => a.next()));
      const winner = said.indexOf("asking");
      assert.equal(said.filter((line) => line === "asking").length, 1, `round ${round}: ${said.join(" | ")}`);
      assert.match(said[1 - winner], /a question is waiting for the user/);
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { pid: askers[winner].child.pid });
      askers[winner].send();
      assert.equal(await askers[winner].next(), "deny");
      assert.deepEqual(readdirSync(dir), [], "nothing is left behind");
    } finally {
      for (const a of askers) a.child.kill();
    }
  }
});

const READER = `
  const { Page } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "..", "src", "page.ts")).href)});
  const { UNANSWERED_METHOD, CALL, REPLY_AFTER_MS } = process.env;
  const keepProcessAlive = setInterval(() => {}, 1000);
  const lost = [];
  let frozen = false;
  const replies = {
    "Page.getFrameTree": { frameTree: { frame: { id: "t", loaderId: "l", url: "https://example.com/" } } },
    "Page.createIsolatedWorld": { executionContextId: 1 },
    "Runtime.evaluate": { result: { value: null } },
    "Accessibility.getFullAXTree": { nodes: [] },
    "DOM.getDocument": { root: { nodeId: 1 } },
    "DOM.querySelectorAll": { nodeIds: [] },
    "Page.getLayoutMetrics": { cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 }, cssContentSize: { height: 600 } },
    "DOMSnapshot.captureSnapshot": { documents: [] },
    "Page.getNavigationHistory": { currentIndex: 0, entries: [{ title: "Slow page" }] },
  };
  const cdp = {
    closed: false,
    on: () => () => {},
    send(method) {
      const reply = replies[method] ?? {};
      if (!frozen && method !== UNANSWERED_METHOD) return Promise.resolve(reply);
      if (!frozen) console.log("waiting");
      if (REPLY_AFTER_MS && frozen) return Promise.resolve(reply);
      frozen = true;
      if (REPLY_AFTER_MS) return new Promise((resolve) => setTimeout(resolve, Number(REPLY_AFTER_MS), reply));
      return new Promise((_, reject) => lost.push(reject));
    },
  };
  const state = { port: 1, targetId: "t", refs: { 1: { backendNodeId: 1, label: 'button "Go"' } }, refsLoaderId: "l" };
  const page = new Page(cdp, "s", state);
  const call = { init: () => page.init(), snapshot: () => page.snapshot(), click: () => page.click("@1") }[CALL];
  console.log(await call().then((out) => "done " + JSON.stringify(out ?? ""), (error) => "refused " + error.message));
  clearInterval(keepProcessAlive);
  for (const reject of lost) reject(new Error("connection closed"));
`;

type Holder = "another command" | "this command" | "a dead command" | "nobody";

async function read(call: "init" | "snapshot" | "click", hang: string, holder: Holder, replyAfter = "") {
  mkdirSync(dir, { recursive: true });
  rmSync(file, { force: true });
  const other = spawn(process.execPath, ["-e", holder === "a dead command" ? "" : "setTimeout(() => {}, 60000)"]);
  if (holder === "a dead command") await once(other, "exit");
  const child = spawn(process.execPath, ["--input-type=module", "-e", READER], {
    env: { ...process.env, XDG_STATE_HOME: root, XDG_CONFIG_HOME: root, OPEN_EYES_SPACE: "", OPEN_EYES_SLOWMO: "0", CALL: call, UNANSWERED_METHOD: hang, REPLY_AFTER_MS: replyAfter },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const giveUp = setTimeout(() => child.kill(), 6000);
  try {
    assert.equal((await lines.next()).value, "waiting", stderr);
    const since = performance.now();
    if (holder !== "nobody") writeFileSync(file, JSON.stringify({ pid: holder === "this command" ? child.pid : other.pid }));
    const said: string = (await lines.next()).value ?? "no answer in 6 s";
    const took = performance.now() - since;
    const [code] = await exited;
    return { said, took, code, stderr };
  } finally {
    clearTimeout(giveUp);
    child.kill();
    other.kill();
    rmSync(file, { force: true });
  }
}

const REFUSED = /^refused a question is waiting for the user in a dialog/;

for (const [call, hang] of [
  ["snapshot", "Page.getFrameTree"],
  ["init", "Runtime.evaluate"],
  ["snapshot", "Accessibility.getFullAXTree"],
  ["snapshot", "DOMSnapshot.captureSnapshot"],
  ["click", "DOM.resolveNode"],
  ["init", "Emulation.setFocusEmulationEnabled"],
] as const) {
  test(`${call}() with ${hang} unanswered is refused soon after another command asks, leaving nothing behind`, { timeout: 20_000 }, async () => {
    const { said, took, code, stderr } = await read(call, hang, "another command");
    assert.match(said, REFUSED);
    assert.ok(took < 2500, `refused after ${Math.round(took)} ms`);
    assert.equal(code, 0, `the process must end by itself, without an unhandled rejection: ${stderr}`);
  });
}

for (const holder of ["nobody", "this command", "a dead command"] as const) {
  test(`a reply after 1.5 s is waited for when the question is held by ${holder}`, { timeout: 20_000 }, async () => {
    const { said, code, stderr } = await read("snapshot", "Accessibility.getFullAXTree", holder, "1500");
    assert.match(said, /^done .*Slow page/);
    assert.equal(code, 0, stderr);
  });
}

// The browser closes a dialog as soon as a navigation starts, so a Cancel that meets a navigation
// still loading cannot be timed against a real one.
test("Cancel while a navigation is still loading is a denial; a document that did change is reported as such", async () => {
  process.env.XDG_STATE_HOME = root;
  process.env.OPEN_EYES_SPACE = "";
  const { ask } = await import("../src/question.ts");
  const cancelled = (documentAfter: string) => {
    const handlers = new Map<string, (params: object, session: string) => void>();
    let loaderId = "asked";
    const cdp = {
      on: (event: string, handler: (params: object, session: string) => void) => (handlers.set(event, handler), () => {}),
      async send(method: string, params: { expression: string }) {
        if (method === "Target.attachToTarget") return { sessionId: "s" };
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "t", loaderId } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
        if (method !== "Runtime.evaluate") return {};
        handlers.get("Page.javascriptDialogOpening")!({ type: "confirm", message: JSON.parse(params.expression.slice("confirm(".length, -1)) }, "s");
        handlers.get("Page.frameStartedNavigating")!({ frameId: "t" }, "s");
        loaderId = documentAfter;
        return { result: { value: false } };
      },
    };
    return ask(cdp as unknown as Parameters<typeof ask>[0], "t", "rest", 60_000);
  };
  assert.equal(await cancelled("asked"), "deny");
  await assert.rejects(cancelled("another"), /the page changed/);
});

/** Runs ask() against a stubbed browser whose user presses Cancel; returns the dialogs opened and how ask() ended. */
async function askOnce(action: string) {
  process.env.XDG_STATE_HOME = root;
  process.env.OPEN_EYES_SPACE = "";
  const { ask } = await import("../src/question.ts");
  const dialogs: string[] = [];
  let opening: (params: object, session: string) => void;
  const cdp = {
    on: (event: string, handler: typeof opening) => (event === "Page.javascriptDialogOpening" && (opening = handler), () => {}),
    async send(method: string, params: { expression: string }) {
      if (method === "Target.attachToTarget") return { sessionId: "s" };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "t", loaderId: "l" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
      if (method !== "Runtime.evaluate") return {};
      const message = JSON.parse(params.expression.slice("confirm(".length, -1));
      dialogs.push(message);
      opening({ type: "confirm", message }, "s");
      return { result: { value: false } };
    },
  };
  const outcome = await ask(cdp as unknown as Parameters<typeof ask>[0], "t", action, 60_000).catch((error: Error) => error.message);
  return { dialogs, outcome };
}

const words = (length: number) => "the quick brown fox jumps over the lazy dog ".repeat(20).slice(0, length - 1) + "s";
const click = (name: string) => `click button "${name}"`;
const files = (count: number) => Array.from({ length: count }, (_, i) => `quarterly-report-202${i}.pdf`).join(", ");
const hyphenated = ["internationalization-mode", "telecommunications-office", "counterrevolutionary-plan", "uncharacteristically-long", "disproportionately-large", "electroencephalograph-lab"].join("-");
// U+FDFD has no decomposition; U+FDFA is spelled out as 18 characters by NFKC.
const [BISMILLAH, SALLA] = [0xfdfd, 0xfdfa].map((code) => String.fromCodePoint(code));

for (const [what, action] of [
  ["a submit button named with 120 characters of normal words", `${click(words(120))}, which submits a form`],
  ["a drag between two names of 60 characters", `drag button "${words(60)}" to button "${words(60)}"`],
  ["an upload of 4 files with names of 25 characters", `upload ${files(4)} to example.com`],
  ["50 capital W", click("WWWWW ".repeat(10).trim())],
  ["50 letters m", click("mmmmm ".repeat(10).trim())],
  ["90 digits", click("123456789 ".repeat(10).trim())],
  ["32 Chinese characters", click("中文名字 ".repeat(8).trim())],
  ["6 emoji", click("🎉 ".repeat(6).trim())],
  ["one word of 40 letters", click("x".repeat(40))],
]) {
  test(`asked whole: ${what}`, async () => {
    assert.deepEqual(await askOnce(action), { dialogs: [`open-eyes: the agent wants to ${action}. Allow it?`], outcome: "deny" });
  });
}

const TOO_LONG = "the action is too long to show the user whole, so nothing was done";
const HANDOFF = `${TOO_LONG}; use "open-eyes handoff" so the user does it`;
const FEWER = `${TOO_LONG}; fewer files at a time would fit`;

for (const [what, action, error] of [
  ["300 characters of normal words", click(words(300)), HANDOFF],
  ["150 capital W", click("WWWWW ".repeat(30).trim()), HANDOFF],
  ["150 letters m", click("mmmmm ".repeat(30).trim()), HANDOFF],
  ["270 digits", click("123456789 ".repeat(30).trim()), HANDOFF],
  ["120 Chinese characters", click("中文名字 ".repeat(30).trim()), HANDOFF],
  ["60 emoji", click("🎉🎉🎉🎉🎉 ".repeat(12).trim()), HANDOFF],
  ["30 U+FDFD", click(BISMILLAH.repeat(30)), HANDOFF],
  ["20 U+FDFA, measured as NFKC spells it out", click(SALLA.repeat(20)), HANDOFF],
  ["60 cuneiform letters", click(String.fromCodePoint(0x1202b).repeat(60)), HANDOFF],
  ["300 full-width letters", click(String.fromCodePoint(0xff41).repeat(300)), HANDOFF],
  ["one word of 200 letters", click("x".repeat(200)), HANDOFF],
  ["hyphenated words joined into one long word", click(hyphenated), HANDOFF],
  // Found by qa: the destination and "Allow it?" were out of view.
  ["a drag of a very long name to Delete account", `drag button "${"quarterly-statements ".repeat(8).trim()}" to button "Delete account"`, HANDOFF],
  ["a password field with a very long name", `type into textbox "${words(300)}", a password field`, HANDOFF],
  ["an upload of 10 files", `upload ${files(10)} to example.com`, FEWER],
]) {
  test(`refused with no dialog: ${what}`, async () => {
    assert.deepEqual(await askOnce(action), { dialogs: [], outcome: error });
  });
}

type Ask = typeof import("../src/question.ts").ask;
type Handler = (params: object, session: string) => void;

/** One stubbed browser for several ask() calls: a page request sent while a dialog is open gets no answer. */
function browser(intercept: (method: string) => Promise<never> | Promise<void> | undefined = () => undefined) {
  process.env.XDG_STATE_HOME = root;
  process.env.OPEN_EYES_SPACE = "";
  mkdirSync(dir, { recursive: true });
  rmSync(file, { force: true });
  let open: ((accept: boolean) => void) | undefined;
  const lost: ((error: Error) => void)[] = [];
  const unanswered = () => new Promise<never>((_, reject) => lost.push(reject));
  /** A command's own connection: the page requests it sent, its open sessions and its event handlers. */
  const command = () => {
    const handlers = new Map<string, Handler>();
    const sent: string[] = [];
    const sessions = { attached: 0, detached: 0 };
    const cdp = {
      on: (event: string, handler: Handler) => (handlers.set(event, handler), () => {}),
      async send(method: string, params: { expression: string }, session?: string) {
        if (method === "Target.attachToTarget") return (sessions.attached++, { sessionId: "s" });
        if (method === "Target.detachFromTarget") return (sessions.detached++, {});
        if (session !== "s") return {};
        sent.push(method);
        await intercept(method);
        if (open) return unanswered();
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "t", loaderId: "l" } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
        if (method !== "Runtime.evaluate") return {};
        handlers.get("Page.javascriptDialogOpening")!({ type: "confirm", message: JSON.parse(params.expression.slice("confirm(".length, -1)) }, "s");
        return new Promise((resolve) => (open = (accept) => ((open = undefined), resolve({ result: { value: accept } }))));
      },
    };
    return { cdp: cdp as unknown as Parameters<Ask>[0], handlers, sent, sessions };
  };
  const cancel = () => open?.(false);
  const close = () => lost.forEach((reject) => reject(new Error("connection closed")));
  return { command, cancel, close };
}

const claimed = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : "no claim");
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const outcome = (asking: Promise<string>) => {
  const state = { said: "no answer" };
  asking.then((answer) => (state.said = answer), (error: Error) => (state.said = error.message));
  return state;
};

test("question.json already holds the pid when ask() sends its first request to the page", async () => {
  const { ask } = await import("../src/question.ts");
  let held: unknown;
  const page = browser(() => void (held ??= claimed()));
  const first = page.command();
  const asking = outcome(ask(first.cdp, "t", "rest", 60_000));
  await settle();
  page.cancel();
  await settle();
  assert.equal(asking.said, "deny");
  assert.deepEqual(held, { pid: process.pid });
});

test("a second command asking while the first prepares its question is refused at once, and the first asks", async () => {
  const { ask, QUESTION_WAITING } = await import("../src/question.ts");
  let answerFirstRequest: (() => void) | undefined;
  const page = browser(() => (answerFirstRequest ? undefined : new Promise<void>((resolve) => (answerFirstRequest = resolve))));
  const [first, second] = [page.command(), page.command()];
  try {
    const one = outcome(ask(first.cdp, "t", "rest", 60_000));
    await settle();
    const two = outcome(ask(second.cdp, "t", "rest", 60_000));
    await settle();
    const atOnce = { second: two.said, itsPageRequests: [...second.sent] };
    answerFirstRequest!();
    await settle();
    page.cancel();
    await settle();
    assert.deepEqual({ ...atOnce, first: one.said }, { second: QUESTION_WAITING, itsPageRequests: [], first: "deny" });
    assert.deepEqual(second.sessions.detached, second.sessions.attached);
  } finally {
    page.cancel();
    page.close();
    await settle();
    rmSync(file, { force: true });
  }
});

for (const method of ["Page.getFrameTree", "Page.createIsolatedWorld", "Page.enable"]) {
  for (const [how, reason] of [
    ["fails", "boom"],
    ["meets a closed window", "the agent window was closed"],
  ]) {
    test(`a preparing request that ${how} (${method}) leaves no claim and no session`, async () => {
      const { ask } = await import("../src/question.ts");
      let handlers: Map<string, Handler>;
      const page = browser((sent) => {
        if (sent !== method) return undefined;
        if (how === "fails") return Promise.reject(new Error(reason));
        handlers.get("Target.detachedFromTarget")!({ sessionId: "s" }, "");
        return new Promise<never>(() => {});
      });
      const first = page.command();
      handlers = first.handlers;
      await assert.rejects(ask(first.cdp, "t", "rest", 60_000), { message: `the question could not be shown to the user, so nothing was done: ${reason}` });
      assert.equal(claimed(), "no claim");
      assert.deepEqual(first.sessions, { attached: 1, detached: 1 });
    });
  }
}

test("an action too long to show leaves no claim behind", async () => {
  mkdirSync(dir, { recursive: true });
  rmSync(file, { force: true });
  await askOnce(click(words(300)));
  assert.equal(claimed(), "no claim");
});
