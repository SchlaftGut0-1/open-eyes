import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CDP } from "./cdp.ts";
import { OVERLAY_WORLD } from "./overlay.ts";
import { isAlive, readJson, spaceDir } from "./state.ts";

export const QUESTION_WAITING = "a question is waiting for the user in a dialog over the agent's tab; wait until they answer it, then try again";

const TOO_SOON_MS = 1000;

type Asking = { pid: number; message: string };
const questionFile = () => join(spaceDir(), "question.json");

export const readQuestion = () => readJson<Asking>(questionFile());
export const forgetQuestion = () => rmSync(questionFile(), { force: true });

export function questionWaiting(): boolean {
  const asking = readQuestion();
  return Number.isInteger(asking?.pid) && isAlive(asking!.pid);
}

/** Unicode control and format characters can reorder or hide text. */
const plain = (text: string) => text.replace(/\s+/g, " ").replace(/[\p{Cc}\p{Cf}]/gu, "");

/** Chromium cuts a dialog at 24 rows of 80 columns. */
const MAX_ACTION = 600;

function claim(message: string): void {
  mkdirSync(spaceDir(), { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      return writeFileSync(questionFile(), JSON.stringify({ pid: process.pid, message }), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (questionWaiting()) throw new Error(QUESTION_WAITING);
    forgetQuestion();
  }
}

export async function ask(cdp: CDP, targetId: string, action: string, timeoutMs: number): Promise<"allow" | "deny" | "timeout"> {
  const shown = plain(action);
  if (shown.length > MAX_ACTION) {
    const hint = action.startsWith("upload ") ? "; fewer files at a time would fit" : "";
    throw new Error(`the action is too long to show the user whole, so nothing was done${hint}`);
  }
  const message = `open-eyes: the agent wants to ${shown}. Allow it?\n\nOK allows it. Cancel denies it.`;
  // Detaching a CDP session drops a dialog it has not shown yet.
  const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  let openedAt = NaN;
  let claimed = false;
  let timedOut = false;
  let navigating = false;
  let timer: NodeJS.Timeout | undefined;
  let stops: (() => void)[] = [];
  const interrupted = new Promise<never>((_, reject) => {
    stops = [
      cdp.on("Page.javascriptDialogOpening", (dialog, session) => {
        if (session !== sessionId) return;
        if (dialog.message === message) openedAt = performance.now();
        else reject(new Error(`the page opened a dialog first (${dialog.type})`));
      }),
      cdp.on("Page.frameStartedNavigating", ({ frameId }, session) => {
        if (session === sessionId && frameId === targetId) navigating = true;
      }),
      cdp.on("Target.detachedFromTarget", (params) => {
        if (params.sessionId === sessionId) reject(new Error("the agent window was closed"));
      }),
    ];
  });
  const send = (method: string, params: object = {}, limitMs?: number) => Promise.race([cdp.send(method, params, sessionId, limitMs), interrupted]);
  try {
    const { frameTree } = await send("Page.getFrameTree");
    const { executionContextId: contextId } = await send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: OVERLAY_WORLD });
    await send("Page.enable");
    claim(message);
    claimed = true;
    timer = setTimeout(() => {
      timedOut = true;
      cdp.send("Page.handleJavaScriptDialog", { accept: false }, sessionId).catch(() => {});
    }, timeoutMs);
    for (;;) {
      openedAt = NaN;
      const { result } = await send("Runtime.evaluate", { expression: `confirm(${JSON.stringify(message)})`, contextId }, timeoutMs + 5000);
      if (Number.isNaN(openedAt)) throw new Error("the page does not let dialogs open");
      if (timedOut) return "timeout";
      if (result.value !== true && navigating) throw new Error("the page changed");
      if (result.value !== true) return "deny";
      if (performance.now() - openedAt >= TOO_SOON_MS) return "allow";
    }
  } catch (error) {
    const reason = (error as Error).message;
    if (reason === QUESTION_WAITING) throw error;
    const problem = Number.isNaN(openedAt) ? "could not be shown to the user" : "closed before the user answered";
    throw new Error(`the question ${problem}, so nothing was done: ${reason}`);
  } finally {
    clearTimeout(timer);
    for (const stop of stops) stop();
    if (claimed && readQuestion()?.pid === process.pid) forgetQuestion();
    await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
  }
}
