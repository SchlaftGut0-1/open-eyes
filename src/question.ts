import { linkSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CDP } from "./cdp.ts";
import { OVERLAY_WORLD } from "./overlay.ts";
import { isAlive, readJson, spaceDir } from "./state.ts";

export const QUESTION_WAITING = "a question is waiting for the user in a dialog over the agent's tab; wait until they answer it, then run \"open-eyes snapshot\" and do only what is left, as this command may already have acted";

const TOO_SOON_MS = 1000;

export const QUESTION_START = "open-eyes: the agent wants to ";

const questionFile = () => join(spaceDir(), "question.json");

export const readQuestion = () => readJson<{ pid: number }>(questionFile());

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

export function forgetDeadQuestion(): void {
  const taken = `${questionFile()}.${process.pid}.old`;
  try {
    renameSync(questionFile(), taken);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  try {
    if (isAlive(readJson<{ pid: number }>(taken)?.pid ?? NaN)) linkSync(taken, questionFile());
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
  } finally {
    rmSync(taken, { force: true });
  }
}

export function questionWaiting(): boolean {
  const asking = readQuestion();
  return Number.isInteger(asking?.pid) && isAlive(asking!.pid);
}

/** Unicode control and format characters can reorder or hide text. */
const plain = (text: string) => text.replace(/\s+/g, " ").replace(/[\p{Cc}\p{Cf}]/gu, "");

/**
 * Chromium's dialog shows 7 lines of about 39 digits before it scrolls.
 * shortcut: a larger system font shows fewer lines, measure again if one cuts a question.
 */
function fitsDialog(message: string): boolean {
  const units = (char: string) => (/[ -?A-~]/.test(char) && !/[A-Zmw%]/.test(char) ? 1 : /[@%\p{L}\p{M}\p{N}\u{A0}-\u{FF}\u{2010}-\u{2026}\u{20A0}-\u{20BF}]/u.test(char) ? 2 : 18);
  const sum = (widths: number[]) => widths.reduce((total, width) => total + width, 0);
  let lines = 1;
  let left = 36;
  for (const word of message.split(" ")) {
    // NFKC turns a full-width letter into a narrow one, so nothing outside ASCII counts under 2.
    const width = sum([...word].map((char) => Math.max(char.length === 2 ? 18 : char > "~" ? 2 : 1, sum([...char.normalize("NFKC")].map(units)))));
    if (width > 36) {
      lines += Math.ceil(width / 18);
      left = 0;
    } else {
      if (width > left) {
        lines++;
        left = 36;
      }
      left -= width + 1;
    }
  }
  return lines <= 7;
}

function claim(): void {
  mkdirSync(spaceDir(), { recursive: true, mode: 0o700 });
  const whole = `${questionFile()}.${process.pid}.tmp`;
  writeFileSync(whole, JSON.stringify({ pid: process.pid }), { mode: 0o600 });
  try {
    for (;;) {
      try {
        return linkSync(whole, questionFile());
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
      }
      if (questionWaiting()) throw new Error(QUESTION_WAITING);
      forgetDeadQuestion();
    }
  } finally {
    rmSync(whole, { force: true });
  }
}

export async function ask(cdp: CDP, targetId: string, action: string, timeoutMs: number): Promise<"allow" | "deny" | "timeout"> {
  const message = `${QUESTION_START}${plain(action)}. Allow it?`;
  if (!fitsDialog(message)) {
    const hint = action.startsWith("upload ") ? "fewer files at a time would fit" : 'use "open-eyes handoff" so the user does it';
    throw new Error(`the action is too long to show the user whole, so nothing was done; ${hint}`);
  }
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
    claim();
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
      if (result.value !== true && navigating) {
        const { frameTree: now } = await send("Page.getFrameTree");
        if (now.frame.loaderId !== frameTree.frame.loaderId) throw new Error("the page changed");
      }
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
    if (claimed && readQuestion()?.pid === process.pid) rmSync(questionFile(), { force: true });
    await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
  }
}
