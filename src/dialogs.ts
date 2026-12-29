import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { CDP } from "./cdp.ts";
import { forgetDeadQuestion, QUESTION_START, questionWaiting, readQuestion } from "./question.ts";
import { isAlive, readJson, socketPathFor, spaceDir } from "./state.ts";

/**
 * A dialog (alert, confirm, prompt) stops the page until it is answered, and Chromium lets
 * only the DevTools connection that saw it open answer it. Each CLI command is a new
 * connection, so a watcher process keeps one open to the agent window: it records the open
 * dialog in `dialogFile` and answers it when `open-eyes dialog` asks.
 */
export type Dialog = { targetId: string; type: string; message: string; defaultPrompt?: string; origin?: string; id?: string; openedByAgent?: boolean };

// Each space has its own window, so its own watcher.
const dialogFile = () => join(spaceDir(), "dialog.json");
const watcherFile = () => join(spaceDir(), "dialog-watcher.json");
const WATCHER_READY_MS = 2000;

const dialogSocketPath = () => socketPathFor(join(spaceDir(), "dialogs"));

function watcher(): { pid: number; targetId: string } | undefined {
  const found = readJson<{ pid: number; targetId: string }>(watcherFile());
  return found && Number.isInteger(found.pid) && isAlive(found.pid) ? found : undefined;
}

/** The dialog open in the agent window `targetId`, if a live watcher saw one. */
export function openDialog(targetId?: string): Dialog | undefined {
  const dialog = readJson<Dialog>(dialogFile());
  if (!dialog || (targetId && dialog.targetId !== targetId)) return undefined;
  if (!watcher()) {
    rmSync(dialogFile(), { force: true }); // Its watcher is gone: nobody can answer it any more.
    return undefined;
  }
  return dialog;
}

/** How the agent answers a dialog, for messages. */
export function describeDialog({ type, message }: Dialog): string {
  const answer =
    type === "alert"
      ? 'close it with "open-eyes dialog accept"'
      : type === "prompt"
        ? 'answer it with "open-eyes dialog accept <text>" or "open-eyes dialog dismiss"'
        : 'answer it with "open-eyes dialog accept" (OK) or "open-eyes dialog dismiss" (Cancel)';
  return `the page is showing ${type === "alert" ? "an" : "a"} ${type}: ${JSON.stringify(message)}. It stays open until answered: ${answer}`;
}

/** Makes sure a watcher sees the dialogs of `targetId`, starting one if needed. */
export async function ensureWatcher(endpoint: string, targetId: string): Promise<void> {
  const running = watcher();
  if (running?.targetId === targetId) return;
  if (running) process.kill(running.pid, "SIGTERM"); // It watched a window the agent left.
  mkdirSync(spaceDir(), { recursive: true, mode: 0o700 });
  rmSync(watcherFile(), { force: true });
  const log = openSync(join(spaceDir(), "dialogs.log"), "a");
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1], "__dialogs", endpoint, targetId], {
    detached: true,
    stdio: ["ignore", log, log],
  });
  closeSync(log);
  child.unref();
  // It is ready once it watches the page; with a dialog already open it never is, and the
  // page reports itself blocked.
  const deadline = Date.now() + WATCHER_READY_MS;
  while (Date.now() < deadline && watcher()?.targetId !== targetId) await sleep(50);
}

type WatcherRequest = { id?: string; accept?: boolean; text?: string; openedByAgent?: true };

function tellWatcher(request: WatcherRequest): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(dialogSocketPath());
    socket.setEncoding("utf8");
    let reply = "";
    socket.on("data", (chunk: string) => (reply += chunk));
    socket.on("end", () => {
      let error: string | undefined;
      try {
        error = (JSON.parse(reply) as { error?: string }).error;
      } catch {
        error = "the dialog watcher gave no answer";
      }
      if (error) reject(new Error(error));
      else resolve();
    });
    socket.on("error", () => reject(new Error("the dialog watcher is not answering; ask the user to answer the dialog")));
    socket.write(`${JSON.stringify(request)}\n`);
  });
}

/** Answers `dialog` through its watcher, if it is still the open one. */
export async function answerDialog(dialog: Dialog | undefined, accept: boolean, text?: string): Promise<Dialog> {
  if (!dialog) throw new Error("no dialog is open");
  // Accepting a prompt without text keeps what the page suggested, as pressing OK does.
  const promptText = dialog.type === "prompt" && accept ? (text ?? dialog.defaultPrompt ?? "") : undefined;
  await tellWatcher({ id: dialog.id, accept, text: promptText });
  return dialog;
}

export async function markOpenedByAgent({ id }: Dialog): Promise<void> {
  if (id) await tellWatcher({ id, openedByAgent: true }).catch(() => {});
}

/** The watcher process: `open-eyes __dialogs <endpoint> <targetId>`. */
export async function runWatcher(endpoint: string, targetId: string): Promise<void> {
  const cdp = await CDP.connect(endpoint);
  const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  let current: Dialog | undefined;
  let asking: number | undefined;

  const server = createServer((socket) => {
    socket.setEncoding("utf8");
    let request = "";
    // A newline ends the request: Windows pipes cannot close only one direction.
    socket.on("data", async (chunk: string) => {
      request += chunk;
      if (!request.endsWith("\n")) return;
      let error: string | undefined;
      try {
        const { id, accept, text, openedByAgent } = JSON.parse(request) as WatcherRequest;
        if (!current) throw new Error("no dialog is open");
        if (current.id !== id) throw new Error("that dialog is no longer open");
        if (openedByAgent) {
          current.openedByAgent = true;
          writeFileSync(dialogFile(), JSON.stringify(current), { mode: 0o600 });
        } else await cdp.send("Page.handleJavaScriptDialog", { accept, ...(text !== undefined && { promptText: text }) }, sessionId);
      } catch (e) {
        error = (e as Error).message;
      }
      socket.end(JSON.stringify(error ? { error } : {}));
    });
    socket.on("error", () => socket.destroy());
  });

  const shutdown = () => {
    server.close();
    if (readJson<Dialog>(dialogFile())?.targetId === targetId) rmSync(dialogFile(), { force: true });
    // The socket path is shared: once a newer watcher took over, it is that one's.
    if (readJson<{ pid: number }>(watcherFile())?.pid === process.pid) {
      rmSync(watcherFile(), { force: true });
      if (process.platform !== "win32") rmSync(dialogSocketPath(), { force: true });
    }
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  cdp.on("Target.detachedFromTarget", (params) => {
    if (params.sessionId === sessionId) shutdown(); // The window was closed.
  });
  // Also leave when the browser is gone, which closes the connection without an event.
  setInterval(async () => {
    const alive = await Promise.race([
      cdp.send("Target.getTargetInfo", { targetId }).then(() => true, () => false),
      sleep(3000).then(() => false),
    ]);
    if (!alive) shutdown();
  }, 5000).unref();
  setInterval(() => {
    if (asking === undefined || isAlive(asking)) return;
    asking = undefined;
    forgetDeadQuestion();
    cdp.send("Page.handleJavaScriptDialog", { accept: false }, sessionId).catch(() => {});
  }, 1000).unref();
  cdp.on("Page.javascriptDialogOpening", ({ type, message, defaultPrompt, url, frameId }, session) => {
    if (session !== sessionId) return;
    if (type === "confirm" && message.startsWith(QUESTION_START) && questionWaiting()) {
      asking = readQuestion()?.pid;
      return;
    }
    current = { targetId, type, message, defaultPrompt, origin: frameId === targetId ? URL.parse(url)?.origin : undefined, id: randomUUID() };
    writeFileSync(dialogFile(), JSON.stringify(current), { mode: 0o600 });
  });
  cdp.on("Page.javascriptDialogClosed", (_, session) => {
    if (session !== sessionId) return;
    current = undefined;
    asking = undefined;
    rmSync(dialogFile(), { force: true });
  });

  if (process.platform !== "win32" && existsSync(dialogSocketPath())) rmSync(dialogSocketPath(), { force: true });
  process.umask(0o077);
  await new Promise<void>((resolve) => server.listen(dialogSocketPath(), resolve));
  if (process.platform !== "win32") chmodSync(dialogSocketPath(), 0o600);
  await cdp.send("Page.enable", {}, sessionId);
  writeFileSync(watcherFile(), JSON.stringify({ pid: process.pid, targetId }), { mode: 0o600 });
}
