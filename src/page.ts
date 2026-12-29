import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { audit, type AuditEntry } from "./audit.ts";
import { describeDialog, markOpenedByAgent, openDialog, type Dialog } from "./dialogs.ts";
import type { CDP } from "./cdp.ts";
import { browserControl, overlayControl, TAKEN_BY_USER, type Control } from "./control.ts";
import { OVERLAY_WORLD, OWNER_EXPRESSION, overlayExpression, type OverlayAction, type OverlayCommand, type Owner } from "./overlay.ts";
import { blockedReason, isRiskyClick, isTrusted, loadPolicy, PolicyError, type Policy } from "./policy.ts";
import { ask, QUESTION_WAITING, questionWaiting, readQuestion } from "./question.ts";
import { formatSnapshot, nodeKey, truncate, type AXNode, type Frame, type LineNode } from "./snapshot.ts";
import { space, spaceDir, stateDir, type Ref, type State } from "./state.ts";
import { diffLines, findLines, interactiveIndexes, paginate, refsByName, subtree, viewportView, type Position } from "./view.ts";

type Point = { x: number; y: number };
export type Box = { x: number; y: number; width: number; height: number };

/** An element to act on: a ref from a snapshot ("@3"), or its accessible name and role. */
export type Target = string | { name: string; role?: string };
/** from[0] is the origin of the action's own frame; the rest are the frames around it. */
type Reach = { from: string[]; to: string[] };
type FieldAt = { backendNodeId: number; frame?: string; objectId: string };
type Effect = { document: string; label: string; control?: string; submits: boolean; reach?: Reach };
const describeTarget = (target: Target) =>
  typeof target === "string" ? target : `${target.role ? `${target.role} ` : ""}${JSON.stringify(target.name)}`;

/** Pause after showing an action so the human can follow along. 0 disables it. */
const SLOWMO_MS = Number(process.env.OPEN_EYES_SLOWMO ?? 400);

/** Default snapshot page size in lines; 0 shows everything. */
const SNAPSHOT_LIMIT = Number(process.env.OPEN_EYES_SNAPSHOT_LIMIT ?? 400);
/** After an action, report what changed on the page (off with OPEN_EYES_OBSERVE=0). */
const OBSERVE = process.env.OPEN_EYES_OBSERVE !== "0";
const OBSERVE_LIMIT = 80;
/** A diff this large (in changed lines, and as a share of the page) is reported as a page change. */
const PAGE_CHANGE_LINES = 40;
const PAGE_CHANGE_SHARE = 0.5;

/** The URL without its #fragment: jumping to a section is not a page change. */
const withoutHash = (url: string) => url.replace(/#.*$/, "");
/** The last snapshot's text, the baseline for diffs. */
const baselineFile = () => join(spaceDir(), "snapshot.txt");

export type SnapshotOptions = {
  /** The whole page instead of what is on screen. */
  full?: boolean;
  /** Only elements with refs, headings and the containers that place them. */
  interactive?: boolean;
  /** Only what changed since the last snapshot of this page. */
  diff?: boolean;
  /** Page size in lines; 0 shows everything. */
  limit?: number;
  page?: number;
  /** Only the element with this ref and what is inside it. */
  scope?: string;
  /** Only lines containing this text, with their ancestors. */
  find?: string;
};

export const USER_IN_CONTROL =
  'the user has taken control of the agent window; run "open-eyes wait" to wait until they hand it back';

const KEYS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  Space: { code: "Space", keyCode: 32, text: " " },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
};

// CDP's modifier bits for Input.dispatchKeyEvent.
const MODIFIERS: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
// macOS runs these Meta+ shortcuts from its menu bar, which CDP's key events never reach.
const MAC_COMMANDS: Record<string, string> = { a: "selectAll", c: "copy", v: "paste", x: "cut", z: "undo" };

// Resolves once the DOM has gone QUIET_MS without changes (or after MAX_MS for pages that
// never stop, like carousels), so frameworks can finish re-rendering after an action.
const QUIET_MS = 300;
const MAX_QUIET_WAIT_MS = 2000;
const WAIT_FOR_QUIET_DOM = `new Promise((resolve) => {
  let timer;
  const done = () => { observer.disconnect(); clearTimeout(timer); clearTimeout(cap); resolve(true); };
  const observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(done, ${QUIET_MS}); });
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  timer = setTimeout(done, ${QUIET_MS});
  const cap = setTimeout(done, ${MAX_QUIET_WAIT_MS});
})`;

// Picks the <option> matching `wanted` (exact text, then ignoring case, then contained) in a
// native <select>, through the native setter so frameworks like React see the change.
const CHOOSE_OPTION = `function (wanted) {
  if (!(this instanceof HTMLSelectElement)) return { native: false };
  const options = [...this.options];
  const norm = (text) => text.trim().toLowerCase();
  const option =
    options.find((o) => o.text.trim() === wanted) ??
    options.find((o) => norm(o.text) === norm(wanted)) ??
    options.find((o) => norm(o.text).includes(norm(wanted)));
  if (!option) return { native: true, available: options.map((o) => o.text.trim()) };
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(this, option.value);
  this.dispatchEvent(new Event("input", { bubbles: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return { native: true, chosen: option.text.trim() };
}`;

// A native <select> shows its options in a browser popup, where a click on an option does
// nothing; clicking one should choose it instead. Lists (multiple or size > 1) take real clicks.
const DROPDOWN_OF_OPTION = `function () {
  const select = this instanceof HTMLOptionElement && this.closest("select");
  return select && !select.multiple && select.size <= 1 ? select : null;
}`;
const CHOOSE_THIS_OPTION = `function () {
  const select = this.closest("select");
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "selectedIndex").set.call(select, this.index);
  select.dispatchEvent(new Event("input", { bubbles: true }));
  select.dispatchEvent(new Event("change", { bubbles: true }));
  return this.text.trim();
}`;

// After an action, wait until the page has had no content request (fetch or XHR) in flight
// for QUIET_MS, at most MAX_NETWORK_WAIT_MS: searches often fire after a debounce, and their
// results should be in the page before its changes are reported. Images, sockets and the
// like are ignored, so they never hold an action up.
const MAX_NETWORK_WAIT_MS = 2000;
const CONTENT_REQUESTS = new Set(["Fetch", "XHR"]);

const DATE_FORMATS = {
  date: "YYYY-MM-DD, such as 2026-12-31",
  time: "HH:MM (24 hours), such as 08:30",
  "datetime-local": "YYYY-MM-DDTHH:MM, such as 2026-11-30T08:30",
  month: "YYYY-MM, such as 2026-12",
  week: "YYYY-Www, such as 2026-W07",
};

// What fill can do with an element: type into it, choose in it (a native <select>), set it (a date or time), or
// nothing, with what to use instead. Agents and small models trust a "filled" report, so
// fill must fail on a link or a checkbox instead of pretending it typed.
const FIELD_KIND = `function () {
  if (this instanceof HTMLSelectElement) return { kind: "select" };
  if (this instanceof HTMLTextAreaElement || this instanceof HTMLInputElement) {
    const type = this instanceof HTMLInputElement ? this.type : "textarea";
    if (type === "file") return { kind: "none", instead: "upload" };
    if (["checkbox", "radio", "button", "submit", "reset", "image", "range", "color", "hidden"].includes(type)) {
      return { kind: "none", instead: "click" };
    }
    if (this.readOnly || this.disabled) return { kind: "none", readOnly: true };
    const format = ${JSON.stringify(DATE_FORMATS)}[type];
    if (format) return { kind: "date", format };
    return { kind: type === "password" ? "password" : "text" };
  }
  if (this.isContentEditable && !this.closest("button")) return { kind: "text" };
  return { kind: "none", instead: "click" };
}`;

// The parts and the picker button of a date or time input are in its shadow root.
const DATE_FIELD_OF_PART = `function () {
  const root = this.getRootNode();
  const host = root instanceof ShadowRoot ? root.host : null;
  return host instanceof HTMLInputElement && host.type in ${JSON.stringify(DATE_FORMATS)} ? host : null;
}`;

// In an isolated world "value" is the native setter, so frameworks like React see the change.
const SET_DATE = `function (wanted) {
  const probe = document.createElement("input");
  probe.type = this.type;
  probe.value = wanted;
  if (wanted && !probe.value) return null;
  this.value = probe.value;
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return probe.value;
}`;

/** A password's content never leaves the page: `shown` is not set. */
type FieldNow = { state: "holds" | "cut" | "other" | "refused" | "gone"; length: number; erased?: boolean; shown?: string };

// The browser and editors change the spaces in rich text.
const FIELD_CHECK = `function (secret) {
  const rich = !(this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement);
  const norm = (text) => (rich ? text.replace(/[\\s\\u{200B}]+/gu, " ").trim() : text);
  const read = () => norm(rich ? this.innerText : this.value);
  const before = read();
  return (text) => {
    if (!this.isConnected) return { state: "gone", length: 0 };
    const now = read();
    const wanted = norm(text);
    let state = "other";
    if (now === wanted) state = "holds";
    else if (now && wanted.startsWith(now)) state = "cut";
    else if (!now || now === before) state = "refused";
    return { state, length: now.length, erased: !now && !!before, ...(secret || this.type === "password" ? {} : { shown: now }) };
  };
}`;

/** Only to find the frame a node is in, see #placeOf; nothing else may run there. */
const FINDER_WORLD = `${OVERLAY_WORLD}-finder`;

const IS_ACTIVE = "function () { return this.getRootNode().activeElement === this; }";
const FOCUS_MOVED = 'the keyboard focus moved before the text was typed; run "open-eyes snapshot" again';

// Whether submitting a form is worth asking about. A search is not: a form in a search
// landmark, or one whose only field is a search box. A form with a password field always
// is, and so is any other form. Enter and a click on the form's submit button use the same
// rule, so neither is a way around the other.
const RISKY_FORM = `(form) => {
  // A field named like a method of the form hides it.
  const { querySelector, querySelectorAll, closest } = Element.prototype;
  if (querySelector.call(form, "input[type=password]")) return true;
  if (closest.call(form, "search, [role=search]")) return false;
  const fields = [...querySelectorAll.call(form, "input, textarea, select")]
    .filter((f) => !["hidden", "submit", "button", "reset", "image"].includes(f.type));
  return !(fields.length === 1 && fields[0].type === "search");
}`;

// Whether Enter in the focused field submits a form worth asking about.
const ENTER_SUBMITS_RISKY_FORM = `function () {
  const form = this instanceof Element && Element.prototype.closest.call(this, "form");
  return !!form && (${RISKY_FORM})(form);
}`;

// Whether clicking this element submits a form worth asking about: a submit button (a
// <button> without a type is one) or a submit/image input, of a form.
const CLICK_SUBMITS_RISKY_FORM = `function () {
  const button = this instanceof Element && Element.prototype.closest.call(this, "button, input");
  const submits =
    (button instanceof HTMLButtonElement && button.type === "submit") ||
    (button instanceof HTMLInputElement && (button.type === "submit" || button.type === "image"));
  return submits && !!button.form && (${RISKY_FORM})(button.form);
}`;

// A field named like a property of its form hides that property, so the prototypes read it.
const REACH = `function (key) {
  const read = (type, name, node) => Object.getOwnPropertyDescriptor(type.prototype, name).get.call(node);
  const submits = (el) => {
    // An element of another document's world matches no instanceof here: fail, so the user is asked, instead of "goes nowhere".
    if (!(el instanceof Node)) throw new Error("cannot tell what this element is");
    return (el instanceof HTMLButtonElement || el instanceof HTMLInputElement) && ["submit", "image"].includes(el.type);
  };
  const action = (form, button) => (button?.hasAttribute("formaction") ? button.formAction : read(HTMLFormElement, "action", form));
  const to = [];
  const follow = (start) => {
    let node = start;
    while (node) {
      const el = (node instanceof HTMLLabelElement && node.control) || node;
      if (submits(el)) {
        if (el.form) to.push(action(el.form, el));
      } else if (el instanceof HTMLAnchorElement || el instanceof HTMLAreaElement) {
        if (el.hasAttribute("href")) to.push(el.href);
      } else if (el instanceof SVGAElement) {
        to.push(new URL(el.href.animVal, el.baseURI).href);
      } else if (el instanceof Element && Element.prototype.matches.call(el, "iframe, frame, object, embed")) {
        to.push("about:blank");
      }
      if (node instanceof ShadowRoot) node = node.host;
      else node = (node instanceof Element && read(Element, "assignedSlot", node)) || read(Node, "parentNode", node);
    }
  };
  if ([undefined, "Enter", "Space", " "].includes(key)) follow(this);
  if (key === undefined) {
    const { x, y, width, height } = this.getBoundingClientRect();
    const point = [x + width / 2, y + height / 2];
    let hit = this.getRootNode().elementFromPoint(...point);
    for (let inner; (inner = hit?.shadowRoot?.elementFromPoint(...point)) && inner !== hit; ) hit = inner;
    follow(hit);
  }
  const form = key === "Enter" && this instanceof Element && (this.form ?? Element.prototype.closest.call(this, "form"));
  if (form) to.push(action(form, [...this.getRootNode().querySelectorAll("button, input")].find((el) => submits(el) && el.form === form)));
  // A javascript: URL runs in this page; React gives one to a form whose action is a function.
  const origins = to.map((url) => new URL(url)).map(({ protocol, origin }) => (protocol === "javascript:" ? self.origin : origin));
  return { from: [self.origin, ...location.ancestorOrigins], to: [...new Set(origins)] };
}`;

// Whether the element is a disabled control: disabled itself or by its fieldset (:disabled),
// or marked aria-disabled, as custom buttons are.
const IS_DISABLED = `function () {
  return this.matches?.(":disabled") || this.getAttribute?.("aria-disabled") === "true";
}`;

/** What a click on an icon or text inside it presses. */
const CONTROLS = [
  "button, a, label, summary",
  ...["button", "link", "checkbox", "radio", "switch", "tab", "option", "menuitem", "menuitemcheckbox", "menuitemradio", "treeitem", "gridcell"].map((role) => `[role=${role}]`),
].join(", ");

// Whether a click in the middle of the element would land on something else. What is inside it
// or its label passes the click on. When the element lets pointer events through, what is
// around it gets the click: only the control the element belongs to may.
const IS_COVERED = `function () {
  const { x, y, width, height } = this.getBoundingClientRect();
  const point = [x + width / 2, y + height / 2];
  let hit = this.getRootNode().elementFromPoint(...point);
  if (!hit) return false;
  if ([this, ...(this.labels ?? [])].some((el) => el.contains(hit))) return false;
  for (const slot of this.querySelectorAll("slot")) {
    // For text put straight into a slot, elementFromPoint gives the element the text was written in.
    const text = getComputedStyle(slot).pointerEvents !== "none";
    if (slot.assignedNodes({ flatten: true }).some((node) => node.contains(hit) || (text && node instanceof Text && node.parentElement === hit))) return false;
  }
  for (let inner; (inner = hit.shadowRoot?.elementFromPoint(...point)) && inner !== hit; ) hit = inner;
  let reached = false;
  for (let el = this, root; el; el = el.assignedSlot ?? el.parentElement ?? (root instanceof ShadowRoot ? root.host : null)) {
    root = el.getRootNode();
    reached ||= el === hit;
    if (el.matches(${JSON.stringify(CONTROLS)})) return !reached;
  }
  return true;
}`;

// Loaded and showing something. Some sites load again right after the first load, so the
// document may still be loading here.
const HAS_CONTENT = `document.readyState === "complete" && ((document.body?.innerText.trim() ?? "") !== "" || !!document.body?.querySelector("a[href], button, input, select, textarea, [role]"))`;

const SELECT_CONTENTS = `function () {
  if (typeof this.select === "function") return this.select();
  if (this.isContentEditable) {
    const range = document.createRange();
    range.selectNodeContents(this);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }
}`;

// Scrolls the element into view so a person sees the page move, and resolves once it stopped
// (or after a second, for pages that never say so).
const SMOOTH_INTO_VIEW = `function () {
  const r = this.getBoundingClientRect();
  if (r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth) return;
  return new Promise((resolve) => {
    const done = () => resolve();
    document.addEventListener("scrollend", done, { once: true, capture: true });
    setTimeout(done, 1000);
    this.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
  });
}`;

/** Where downloads started by agent actions are saved. */
const DOWNLOADS_DIR = process.env.OPEN_EYES_DOWNLOADS ?? join(homedir(), "Downloads", "open-eyes");
const DOWNLOAD_TIMEOUT_MS = 120_000;

// The file input an upload goes to: the element itself, one inside it, the control of a
// label, or the only file input of its form or page (styled "Attach" buttons hide theirs).
const FIND_FILE_INPUT = `function () {
  const isFile = (el) => el instanceof HTMLInputElement && el.type === "file";
  if (isFile(this)) return this;
  const inside = this.querySelector?.('input[type="file"]');
  if (inside) return inside;
  if (isFile(this.control)) return this.control;
  for (const scope of [this.closest?.("form"), document]) {
    const inputs = scope ? scope.querySelectorAll('input[type="file"]') : [];
    if (inputs.length === 1) return inputs[0];
  }
  return null;
}`;

/** How long a risky action waits for the user to allow it before it is denied. */
const CONFIRM_TIMEOUT_MS = 120_000;

/** How long a page may take to answer before open-eyes says it is blocked. */
const BLOCKED_MS = 5000;
const QUESTION_CHECK_MS = 250;

const unlessRefused = <T>(value: T) => (error: unknown): T => {
  if ((error as Error).message === QUESTION_WAITING) throw error;
  return value;
};

const unlessStopped = <T>(value: T) => (error: unknown): T => {
  if ((error as Error).message === USER_IN_CONTROL) throw error;
  return unlessRefused(value)(error);
};

/** The browser keeps the user name and password of http://user:password@host/ in the URL; the page's location does not. */
function withoutLogin(url: string): string {
  const parsed = URL.parse(url);
  if (!parsed?.username && !parsed?.password) return url;
  parsed.username = "";
  parsed.password = "";
  return parsed.href;
}

const BLOCKED_BY_DIALOG =
  "the page is not responding: it is running a script that never ends, or showing a dialog " +
  "(alert, confirm or prompt) that open-eyes cannot answer. Ask the user to answer it in the " +
  'agent window, or run "open-eyes close" to close the window';

/**
 * What `open` should load for what the agent typed: a URL as is, a file path (absolute,
 * ./ ../ ~/, or a Windows drive) as a file:// URL, and anything else as https://.
 */
export function toUrl(input: string, cwd = process.cwd()): string {
  const drive = /^[a-z]:[\\/]/i.test(input);
  const path = drive || /^(\/(?!\/)|\.{1,2}[\\/]|~[\\/])/.test(input);
  if (!path) return /^[a-z][a-z0-9+.-]*:/i.test(input) ? input : input.startsWith("//") ? `https:${input}` : `https://${input}`;
  const file = input.startsWith("~") ? join(homedir(), input.slice(2)) : resolve(cwd, input);
  if (!existsSync(file)) throw new Error(`no such file: ${file}`);
  return pathToFileURL(file).href;
}

/** The agent's window. Every action is drawn on the page before it happens. */
export class Page {
  /** Set once text is typed into a password field, so traces can leave it out. */
  typedSecret = false;
  /** What the user allowed during the current action, for the audit log. */
  #allowed: string[] = [];
  #trusted: string[] = [];
  /** Tabs the agent's window opened during the current action. */
  #opened: string[] = [];
  #cdp: CDP;
  #sessionId: string;
  #state: State;
  #policy: Policy;
  #browserDecides: boolean;
  #control: Control;
  /** Cross-origin iframes, by frame id: their session, the frame holding them, and their <iframe>. */
  #frames = new Map<string, { session: string; parent?: string; owner?: number }>();
  /** Sessions already told to attach to their cross-origin iframes. */
  #autoAttached = new Set<string>();

  constructor(cdp: CDP, sessionId: string, state: State, browserDecides = false) {
    this.#cdp = cdp;
    this.#sessionId = sessionId;
    this.#state = state;
    this.#policy = loadPolicy();
    this.#browserDecides = browserDecides;
    const draw = (cmd: OverlayCommand, owner?: Owner) => this.#overlay(cmd, owner);
    this.#control = browserDecides
      ? browserControl((method, params) => cdp.send(method, params), () => this.#state.targetId, draw)
      : overlayControl(draw, async () => {
          const owner = ((await this.#evaluateInOverlayWorld(OWNER_EXPRESSION).catch(unlessRefused(null))) as Owner) ?? null;
          if (owner) this.#state.owner = owner; // The page may forget it in a navigation.
          return owner ?? (this.#state.owner === "user" ? "user" : null);
        });
    cdp.on("Target.attachedToTarget", ({ sessionId: session, targetInfo }, parentSession) => {
      if (targetInfo.type !== "iframe") return;
      const parent = [...this.#frames].find(([, info]) => info.session === parentSession)?.[0];
      if (parentSession === this.#sessionId || parent) this.#frames.set(targetInfo.targetId, { session, parent });
    });
    cdp.on("Target.detachedFromTarget", ({ sessionId: session }) => {
      for (const [frame, info] of this.#frames) if (info.session === session) this.#frames.delete(frame);
    });
    cdp.on("Target.targetCreated", ({ targetInfo }) => {
      if (targetInfo.type === "page" && targetInfo.openerId === this.#state.targetId) this.#opened.push(targetInfo.targetId);
    });
  }

  async init(): Promise<void> {
    this.#refuseIfDialog();
    // A dialog nobody watched (opened before open-eyes was) blocks the page: say so in
    // seconds instead of hanging.
    let timer: NodeJS.Timeout | undefined;
    const blocked = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(questionWaiting() ? QUESTION_WAITING : BLOCKED_BY_DIALOG)), BLOCKED_MS)));
    try {
      await Promise.race([
        (async () => {
          // The agent's window is usually not focused; make the page behave as if it were.
          await this.#send("Emulation.setFocusEmulationEnabled", { enabled: true });
          await this.#evaluateInOverlayWorld("1").catch((error: Error) => {
            if (error.message !== USER_IN_CONTROL) throw error;
          });
        })(),
        blocked,
      ]);
    } finally {
      clearTimeout(timer);
    }
    await this.#cdp.send("Target.setDiscoverTargets", { discover: true });
  }

  #refuseIfDialog(): void {
    this.#refuseWhileAsking();
    const dialog = openDialog(this.#state.targetId);
    if (dialog) throw new Error(describeDialog(dialog));
  }

  #refuseWhileAsking(): void {
    if (questionWaiting()) throw new Error(QUESTION_WAITING);
  }

  /** Resolves with the dialog the page opens, if it opens one before `stop` is called. */
  #watchForDialog(): { opened: Promise<Dialog>; stop: () => void } {
    let timer: NodeJS.Timeout | undefined;
    const opened = new Promise<Dialog>((resolve) => {
      timer = setInterval(() => {
        const dialog = openDialog(this.#state.targetId);
        if (dialog) resolve(dialog);
      }, 100);
    });
    return { opened, stop: () => clearInterval(timer) };
  }

  /**
   * After an action that opened a tab from the agent's window (a link with target=_blank,
   * window.open), the agent follows it: that tab becomes the agent window.
   */
  async #followOpenedTab(): Promise<string> {
    const targetId = this.#opened.at(-1);
    this.#opened = [];
    if (!targetId) return "";
    await this.#overlay({ type: "hide" }); // The old tab is no longer the agent's.
    const { sessionId } = await this.#cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    this.#sessionId = sessionId;
    this.#frames.clear();
    this.#autoAttached.clear();
    Object.assign(this.#state, { targetId, refs: {}, refsLoaderId: undefined });
    await this.init();
    await this.#settle(10_000);
    await this.#leaveIfBlocked();
    const url = await this.url();
    await this.#announce({ label: `on ${url}` }, false);
    return `\nit opened a new tab, which is now the agent window: ${url}; run "open-eyes snapshot" to see it`;
  }

  goto(url: string): Promise<string> {
    let target: string;
    try {
      target = toUrl(url);
    } catch (error) {
      return Promise.reject(error);
    }
    const parsed = URL.parse(target);
    // A password in the URL (https://user:password@host/) is never stored in a trace.
    if (parsed?.password) this.typedSecret = true;
    return this.#audited("open", target, async () => {
      const reason = blockedReason(this.#policy, target);
      if (reason) throw new PolicyError("blocked", reason);
      await this.#announce({ label: `opening ${parsed ? `${parsed.origin}${parsed.pathname}` : target}` });
      this.#refuseWhileAsking();
      const { errorText } = await this.#send<{ errorText?: string }>("Page.navigate", { url: target });
      if (errorText === "net::ERR_INVALID_AUTH_CREDENTIALS" && parsed) {
        throw new Error(
          `${parsed.origin}${parsed.pathname} asks for a user name and password (HTTP authentication)` +
            (parsed.password ? ", and these were refused" : `; if the user gives them to you, open ${parsed.protocol}//USER:PASSWORD@${parsed.host}${parsed.pathname}`),
        );
      }
      if (errorText) throw new Error(`could not open ${target}: ${errorText}`);
      this.#state.refs = {};
      await this.#settle(30_000);
      // Single-page apps load an empty shell first, and some sites (Amazon on a cold start)
      // load again right away: wait until the page shows something.
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !(await this.#evaluateInOverlayWorld(HAS_CONTENT).catch(unlessRefused(true)))) await sleep(100);
      await this.#leaveIfBlocked(); // A redirect may have gone somewhere else.
      const current = await this.url();
      await this.#announce({ label: `on ${current}` }, false);
      return current;
    });
  }

  async snapshot(options: SnapshotOptions = {}): Promise<string> {
    this.#refuseIfDialog();
    await this.#guard();
    if (options.interactive && options.diff) throw new Error("--interactive cannot be combined with --diff");
    // Only --find needs table rows; other snapshots stay as small as they were.
    const captured = await this.#capture({ rows: options.find !== undefined });
    const { previous } = captured;
    let { lines, lineNodes } = captured;
    if (options.interactive) {
      const keep = interactiveIndexes(lines, lineNodes.map((n) => n.role));
      lines = keep.map((i) => lines[i]);
      lineNodes = keep.map((i) => lineNodes[i]);
    }
    let header = "";
    let body: string[];
    let footer: string[] = [];
    if (!options.full && !options.diff && !options.scope && !options.find) {
      // The default: what the user would see, which is usually what the agent needs.
      const { positions, viewport } = await this.#positions(lineNodes);
      const { shown, hidden, outline } = viewportView(lines, lineNodes.map((n) => n.role), positions);
      body = shown;
      if (viewport.pageHeight > viewport.height) {
        const percent = Math.round((100 * viewport.height) / viewport.pageHeight);
        header = `\non screen: ${viewport.top}-${viewport.top + viewport.height} px of ${viewport.pageHeight.toLocaleString("en-US")} (${percent}%)`;
      }
      if (hidden) {
        footer = [
          "",
          `off screen: ${hidden.toLocaleString("en-US")} more lines${outline.length ? ". Outline:" : ""}`,
          ...outline,
          "search them with --find <text>, or see everything with --full",
        ];
      }
    } else if (options.diff) {
      const changes = previous && diffLines(previous, lines);
      if (!previous) body = ["(first snapshot of this page, so all of it)", ...lines];
      else if (!changes) body = ["(too many changes to diff, so all of it)", ...lines];
      else body = changes.length ? changes : ["no changes since the last snapshot"];
    } else {
      body = options.scope ? subtree(lines, options.scope) : lines;
      if (options.find) {
        body = findLines(body, options.find);
        if (!body.length) body = [`nothing matches "${options.find}"`];
      }
    }
    const title = await this.#title();
    const shown = [...paginate(body, options.limit ?? SNAPSHOT_LIMIT, options.page), ...footer];
    return `url: ${await this.url()}\ntitle: ${JSON.stringify(title)}${header}\n\n${shown.join("\n")}`;
  }

  click(target: Target, how: "left" | "right" | "double" = "left"): Promise<string> {
    const verb = { left: "click", right: "right-click", double: "double-click" }[how];
    return this.#audited(verb, describeTarget(target), async (entry) => {
      await this.#guard();
      const { backendNodeId, label, ref, frame } = await this.#resolve(target);
      entry.target = label;
      if (how === "left" && label.startsWith("option ")) {
        const chosen = await this.#chooseNativeOption(backendNodeId, label, frame, entry);
        if (chosen) return chosen;
      }
      // A click on a disabled control does nothing: say so, or the agent goes on as if it worked.
      if ((await this.#callOn(backendNodeId, frame, IS_DISABLED)) === true) {
        throw new Error(`${label} is disabled, so clicking it does nothing; something else on the page may need doing first (a required field, a checkbox), then take a new snapshot`);
      }
      const box = await this.#locate(backendNodeId, ref, frame);
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      const effect = await this.#effect(backendNodeId, frame);
      const { control, submits } = this.#policy.confirm === "risky" && effect ? effect : { submits: false };
      const action = { label: `${verb} ${label}`, x, y, busy: true };
      await this.#announce(action);
      let asked = false;
      // A right click opens a menu; the other two act like a click.
      if (how !== "right") {
        const current = effect?.label ?? label;
        const on = control && control !== current ? ` on ${control}` : "";
        asked = await this.#confirm(`${verb} ${current}${on}${submits ? ", which submits a form" : ""}`, submits || control !== undefined, effect?.reach);
      }
      return this.#withDownloads(entry, async () => {
        let network: () => Promise<boolean>;
        try {
          if (asked) {
            await this.#announce(action, false);
            await this.#stillAsAsked({ backendNodeId, ref, frame }, effect, box);
          }
          network = await this.#trackNetwork();
          await this.#send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
          // A double click is two clicks, the second with clickCount 2, as Chromium needs for dblclick.
          for (const clickCount of how === "double" ? [1, 2] : [1]) {
            for (const type of ["mousePressed", "mouseReleased"]) {
              await this.#send("Input.dispatchMouseEvent", { type, x, y, button: how === "right" ? "right" : "left", clickCount });
            }
          }
        } finally {
          await this.#overlay({ type: "idle" });
        }
        await sleep(150);
        await this.#settle(10_000);
        await this.#leaveIfBlocked();
        return `${verb}ed ${label}${await this.#observe(entry.url, network)}`;
      });
    });
  }

  fill(target: Target, text: string): Promise<string> {
    const typedBefore = this.typedSecret;
    this.typedSecret = true; // Until the kind of the field is known: a fill that fails before may hold a password.
    return this.#audited("fill", describeTarget(target), async (entry) => {
      await this.#guard();
      let { backendNodeId, label, ref, frame } = await this.#resolve(target);
      const gone = () => new Error(`${label} is gone; the page changed, run "open-eyes snapshot" again`);
      let objectId = (await this.#placeOf(backendNodeId, frame))?.objectId;
      if (!objectId) throw gone();
      type Kind = { kind: string; instead?: string; readOnly?: boolean; format?: string };
      let field = await this.#callIn<Kind>(frame, objectId, FIELD_KIND);
      if (field.instead === "click") {
        const { result: whole } = await this.#sendIn<{ result: { objectId?: string } }>(frame, "Runtime.callFunctionOn", { objectId, functionDeclaration: DATE_FIELD_OF_PART });
        if (whole.objectId) {
          objectId = whole.objectId;
          backendNodeId = (await this.#sendIn<{ node: { backendNodeId: number } }>(frame, "DOM.describeNode", { objectId })).node.backendNodeId;
          const [key, known] = this.#refOf(backendNodeId, frame) ?? [];
          if (key && known) [ref, label] = [`@${key}`, known.label];
          field = await this.#callIn<Kind>(frame, objectId, FIELD_KIND);
        }
      }
      entry.target = `${label} (${text.length} characters)`; // Never the text: it may be a secret.
      const { kind, instead, readOnly, format } = field;
      const secret = kind === "password";
      this.typedSecret = typedBefore || secret; // Before the question: a denied password must not be stored either.
      if (kind === "none") {
        if (readOnly) throw new Error(`${label} is read-only, so nothing can be typed into it`);
        const hint = instead === "upload" ? `use upload ${ref} <file>` : `use click ${ref}; if that opens a field, fill the field`;
        throw new Error(`${label} cannot be typed into; ${hint}`);
      }
      const box = await this.#locate(backendNodeId, ref, frame);
      if (kind === "select") {
        // Typing into a native dropdown means choosing the option with that text.
        entry.action = "select";
        entry.target = `${label} → ${text}`;
        await this.#announce({ label: `choose "${text}" in ${label}`, x: box.x + box.width / 2, y: box.y + box.height / 2 });
        this.#refuseWhileAsking();
        const { result } = await this.#sendIn(frame, "Runtime.callFunctionOn", {
          objectId,
          functionDeclaration: CHOOSE_OPTION,
          arguments: [{ value: text }],
          returnByValue: true,
        });
        const chosen = result.value as { chosen?: string; available: string[] };
        if (!chosen.chosen) throw new Error(`no option "${text}" in ${label}; options: ${chosen.available.join(", ")}`);
        return `chose "${chosen.chosen}" in ${label}${await this.#observe(entry.url)}`;
      }
      await this.#announce({ label: `typing into ${label}`, x: box.x + 8, y: box.y + box.height / 2 });
      const effect = await this.#effect(backendNodeId, frame);
      await this.#confirm(`type into ${effect?.label ?? label}, a password field`, secret, effect?.reach);
      const at = { backendNodeId, frame, objectId };
      let wanted = text.replace(/\r\n?/g, "\n");
      let check: string | undefined;
      const connected = () => this.#callIn<boolean>(frame, at.objectId, "function () { return this.isConnected; }").catch(unlessStopped(false));
      const pageLeft = async () => this.#state.refsLoaderId !== (await this.#loaderId());
      let typed = false;
      const sameKind = async () => {
        const now = await this.#callIn<Kind>(frame, at.objectId, FIELD_KIND).catch(unlessStopped(undefined));
        if (!now || isDeepStrictEqual(now, field)) return;
        if (now.kind === "password") this.typedSecret = true;
        throw new Error(`${label} changed ${typed ? "while fill typed, so fill stopped" : "when it took the focus, so nothing was typed"}; run "open-eyes snapshot" again`);
      };
      const write = async (put: () => Promise<unknown>): Promise<FieldNow | undefined> => {
        const network = await this.#trackNetwork();
        try {
          for (const again of [false, true]) {
            if (!(await connected())) throw gone();
            const focused = await this.#focusField(at, kind === "date", again ? 200 : 50);
            await sameKind();
            if (focused) break;
            if (again) throw new Error(FOCUS_MOVED);
          }
          check ??= (await this.#sendIn<{ result: { objectId: string } }>(frame, "Runtime.callFunctionOn", {
            objectId: at.objectId,
            functionDeclaration: FIELD_CHECK,
            arguments: [{ value: secret }],
          })).result.objectId;
          typed = true;
          await put();
        } catch (error) {
          await network().catch(() => {});
          throw error;
        }
        await this.#settleAfterAction(network);
        return this.#callIn<FieldNow>(frame, check, "function (wanted) { return this(wanted); }", wanted).catch(unlessStopped(undefined));
      };

      let now = await write(async () => {
        if (kind === "date") {
          this.#refuseWhileAsking();
          const taken = await this.#callIn<string | null>(frame, at.objectId, SET_DATE, wanted);
          if (taken === null) throw new Error(`${label} does not take that value, so it was not changed; use the format ${format}`);
          wanted = taken;
        } else if (wanted) {
          // Inserting over the selection replaces existing content and fires real input events.
          await this.#send("Input.insertText", { text: wanted });
        } else await this.press("Backspace", false);
      });
      // Some fields listen to keys only. Never with a line break or a tab: Enter may submit without the question press asks.
      if (now?.state === "refused" && kind !== "date" && !/[\t\n\v\f\u{2028}\u{2029}]/u.test(wanted)) {
        if ((await this.#control.owner()) === "user") throw new Error(USER_IN_CONTROL);
        now = await write(async () => {
          await this.press("Backspace", false);
          for (const char of wanted) {
            await sameKind();
            if (!(await this.#hasFocus(at))) {
              if (await connected()) throw new Error(FOCUS_MOVED);
              return;
            }
            if (char.length === 1) await this.press(char, false);
            else await this.#send("Input.insertText", { text: char });
          }
        }).catch(async (error: Error) => {
          if ([USER_IN_CONTROL, QUESTION_WAITING].includes(error.message) || !(await pageLeft())) throw error;
          return undefined;
        });
      }

      let note = "";
      if (!now || now.state === "gone" || now.state === "refused") {
        if (!(await pageLeft())) {
          if (now?.state !== "refused") {
            return `typed into ${label}, but the field is no longer on the page; check what the page did with the text${await this.#changes(entry.url, secret)}`;
          }
          if (secret) throw new Error(`${label}: the field did not take it`);
          if (!wanted) throw new Error(`${label} was not cleared: the page put its content back`);
          throw new Error(`${label} did not take the text: it ${now.length ? "still holds what it held before" : now.erased ? "is empty, and its old value was erased" : "is empty"}`);
        }
      } else if (now.state !== "holds") {
        const shows = now.shown === undefined ? "" : `; the field now shows ${JSON.stringify(truncate(now.shown))}`;
        if (now.state === "cut") note = `, but only a part of the text fits (${now.length} of ${wanted.length} characters)${shows}`;
        else note = shows || `, but the page changed what was typed; the field holds ${now.length} characters`;
      }
      return `filled ${label}${note}${await this.#changes(entry.url, secret)}`;
    });
  }

  async press(key: string, announce = true): Promise<string> {
    // "Control+Shift+a": modifiers, then the key (which may itself be "+").
    const [, held, base] = /^((?:(?:Alt|Control|Meta|Shift)\+)*)(.+)$/.exec(key)!;
    const modifiers = held.split("+").reduce((bits, name) => bits | (MODIFIERS[name] ?? 0), 0);
    // The character code of "." is the key code of Delete, and that of "!" is Page Up.
    const known = KEYS[base] ?? (base.length === 1 ? { code: "", keyCode: /[a-z0-9 ]/i.test(base) ? base.toUpperCase().charCodeAt(0) : 0, text: base } : null);
    if (!known) {
      throw new Error(`unknown key "${key}"; use a single character or one of: ${Object.keys(KEYS).join(", ")}, after Alt+, Control+, Meta+ or Shift+ if needed`);
    }
    // With Alt, Control or Meta held, a key is a shortcut and types nothing.
    const def = modifiers & ~MODIFIERS.Shift ? { ...known, text: undefined } : known;
    const command = process.platform === "darwin" && modifiers === MODIFIERS.Meta ? MAC_COMMANDS[base] : undefined;
    const dispatch = async () => {
      const common = { key: base === "Space" ? " " : base, code: def.code, windowsVirtualKeyCode: def.keyCode, modifiers };
      await this.#send("Input.dispatchKeyEvent", { type: def.text ? "keyDown" : "rawKeyDown", text: def.text, commands: command && [command], ...common });
      await this.#send("Input.dispatchKeyEvent", { type: "keyUp", ...common });
    };
    if (!announce) {
      await dispatch(); // Part of another action, which was already checked.
      return `pressed ${key}`;
    }
    return this.#audited("press", key, async (entry) => {
      await this.#guard();
      await this.#announce({ label: `press ${key}` });
      const presses = ["Enter", "Space", " "].includes(base);
      const mode = this.#policy.confirm;
      const rule = presses ? (base === "Enter" ? ENTER_SUBMITS_RISKY_FORM : CLICK_SUBMITS_RISKY_FORM) : undefined;
      const focus = async () => (mode === "always" || (mode === "risky" && rule) ? this.#focused(rule, base) : undefined);
      const before = await focus();
      const asked = await this.#confirm(`press ${key}${before?.on ?? ""}`, before?.on !== undefined, before?.reach);
      return this.#withDownloads(entry, async () => {
        const network = await this.#trackNetwork();
        const now = await focus().catch(unlessRefused(null));
        const moved = now === null || now?.node !== before?.node;
        if (moved || (asked && !isDeepStrictEqual(now, before))) {
          await network().catch(() => {});
          const problem = moved ? `the keyboard focus moved before ${key} was pressed` : "the focused element is no longer what the user was asked about";
          throw new Error(`${problem}; run "open-eyes snapshot" again`);
        }
        await dispatch();
        await this.#settle(10_000);
        await this.#leaveIfBlocked();
        return `pressed ${key}${await this.#observe(entry.url, network)}`;
      });
    });
  }

  /**
   * Sets local files on a file input, after the user allows it: it sends files to the site.
   * The audit log gets the file names, never their contents.
   */
  upload(target: Target, files: string[]): Promise<string> {
    return this.#audited("upload", describeTarget(target), async (entry) => {
      await this.#guard();
      const paths = files.map((file) => resolve(file));
      for (const path of paths) {
        if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`no such file: ${path}`);
      }
      const names = paths.map((path) => basename(path)).join(", ");
      const { backendNodeId, label, ref, frame } = await this.#resolve(target);
      entry.target = `${label} <- ${names}`;
      const box = await this.#locate(backendNodeId, ref, frame);
      await this.#announce({ label: `upload ${names} to ${label}`, x: box.x + box.width / 2, y: box.y + box.height / 2 });
      const { object } = await this.#sendIn<{ object: { objectId: string } }>(frame, "DOM.resolveNode", { backendNodeId });
      const { result } = await this.#sendIn(frame, "Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: FIND_FILE_INPUT });
      if (!result.objectId) throw new Error(`${label} is not a file input and no file input belongs to it`);
      const path = (await this.#placeOf(backendNodeId, frame))?.path;
      // An iframe without an address of its own (srcdoc, about:blank) belongs to the page around it.
      const address = path?.findLast(({ url }) => !/^(about:|$)/.test(url))?.url ?? "";
      const host = URL.parse(address)?.host || (path?.length === 1 && !frame ? "this page" : "an iframe on this page");
      await this.#confirm(`upload ${names} to ${host}`, true);
      await this.#sendIn(frame, "DOM.setFileInputFiles", { files: paths, objectId: result.objectId });
      return `uploaded ${names} to ${label}${await this.#observe(entry.url)}`;
    });
  }

  /** Moves the mouse over an element (menus, tooltips) and reports what appeared. */
  hover(target: Target): Promise<string> {
    return this.#audited("hover", describeTarget(target), async (entry) => {
      await this.#guard();
      const { backendNodeId, label, ref, frame } = await this.#resolve(target);
      entry.target = label;
      const box = await this.#locate(backendNodeId, ref, frame);
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await this.#announce({ label: `hover over ${label}`, x, y, busy: true });
      // A real mouse move fires CSS :hover and mouseenter/mouseover listeners alike.
      const network = await this.#trackNetwork();
      await this.#send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await this.#overlay({ type: "idle" });
      return `hovered over ${label}${await this.#observe(entry.url, network)}`;
    });
  }

  /**
   * Drags `from` onto `to` as a person does: press, move in steps, release. Pages using HTML5
   * drag and drop get their drop through CDP's drag interception; pages listening to mouse
   * events see the same moves.
   */
  drag(from: Target, to: Target): Promise<string> {
    return this.#audited("drag", `${describeTarget(from)} to ${describeTarget(to)}`, async (entry) => {
      await this.#guard();
      const source = await this.#resolve(from);
      const target = await this.#resolve(to);
      entry.target = `${source.label} to ${target.label}`;
      // shortcut: both must fit on screen together; a drag that needs scrolling midway is not supported yet.
      await this.#locate(source.backendNodeId, source.ref, source.frame);
      const end = await this.#locate(target.backendNodeId, target.ref, target.frame);
      const start = await this.#locate(source.backendNodeId, source.ref, source.frame, { scroll: false });
      const [a, b] = [start, end].map((box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 }));
      const lifted = await this.#effect(source.backendNodeId, source.frame);
      const landed = await this.#effect(target.backendNodeId, target.frame);
      const risky = lifted?.submits === true || lifted?.control !== undefined || landed?.control !== undefined;
      const action = { label: `drag ${source.label} to ${target.label}`, ...a, busy: true };
      await this.#announce(action);
      const asked = await this.#confirm(`drag ${lifted?.label ?? source.label} to ${landed?.label ?? target.label}`, risky, lifted?.reach, landed?.reach);
      let network: () => Promise<boolean>;
      let dragged: unknown;
      const stop = this.#cdp.on("Input.dragIntercepted", ({ data }, session) => {
        if (session === this.#sessionId) dragged = data;
      });
      try {
        if (asked) {
          await this.#announce(action, false);
          await this.#stillAsAsked(source, lifted, start);
          await this.#stillAsAsked(target, landed, end);
        }
        network = await this.#trackNetwork();
        await this.#send("Input.setInterceptDrags", { enabled: true });
        const mouse = (type: string, p: { x: number; y: number }) =>
          this.#send("Input.dispatchMouseEvent", { type, ...p, button: "left", clickCount: 1, buttons: type === "mouseReleased" ? 0 : 1 });
        await mouse("mousePressed", a);
        for (let step = 1; step <= 10; step++) {
          await mouse("mouseMoved", { x: a.x + ((b.x - a.x) * step) / 10, y: a.y + ((b.y - a.y) * step) / 10 });
          await sleep(20);
        }
        if (dragged) for (const type of ["dragEnter", "dragOver", "drop"]) await this.#send("Input.dispatchDragEvent", { type, ...b, data: dragged });
        await mouse("mouseReleased", b);
      } finally {
        stop();
        await this.#send("Input.setInterceptDrags", { enabled: false }).catch(unlessRefused(undefined));
        await this.#overlay({ type: "idle" });
      }
      return `dragged ${source.label} to ${target.label}${await this.#observe(entry.url, network)}`;
    });
  }

  /**
   * A click on an option of a native dropdown chooses it, like `select` does, since the click
   * itself would do nothing. Returns undefined for any other option, which takes a real click.
   */
  async #chooseNativeOption(backendNodeId: number, label: string, frame: string | undefined, entry: AuditEntry): Promise<string | undefined> {
    const { object } = await this.#sendIn<{ object: { objectId: string } }>(frame, "DOM.resolveNode", { backendNodeId });
    const { result: select } = await this.#sendIn<{ result: { objectId?: string } }>(frame, "Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: DROPDOWN_OF_OPTION,
    });
    if (!select.objectId) return undefined;
    const { node } = await this.#sendIn<{ node: { backendNodeId: number } }>(frame, "DOM.describeNode", { objectId: select.objectId });
    const [selectRef, selectInfo] = this.#refOf(node.backendNodeId, frame) ?? [];
    const selectLabel = selectInfo?.label ?? "a dropdown";
    const name = label.replace(/^option /, "");
    entry.action = "select";
    entry.target = `${selectLabel} → ${name.replace(/^"|"$/g, "")}`;
    const box = await this.#locate(node.backendNodeId, selectRef ? `@${selectRef}` : "the dropdown", frame);
    await this.#announce({ label: `choose ${name} in ${selectLabel}`, x: box.x + box.width / 2, y: box.y + box.height / 2 });
    this.#refuseWhileAsking();
    const { result } = await this.#sendIn(frame, "Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: CHOOSE_THIS_OPTION,
      returnByValue: true,
    });
    return `chose "${result.value}" in ${selectLabel}${await this.#observe(entry.url)}`;
  }

  /**
   * Chooses `option` (by its visible text) in a dropdown: a native <select> directly, or a
   * custom listbox/combobox by opening it and clicking the matching option.
   */
  select(target: Target, option: string): Promise<string> {
    return this.#audited("select", describeTarget(target), async (entry) => {
      await this.#guard();
      const { backendNodeId, label, ref, frame } = await this.#resolve(target);
      entry.target = `${label} → ${option}`;
      const box = await this.#locate(backendNodeId, ref, frame);
      await this.#announce({ label: `choose "${option}" in ${label}`, x: box.x + box.width / 2, y: box.y + box.height / 2 });
      const { object } = await this.#sendIn<{ object: { objectId: string } }>(frame, "DOM.resolveNode", { backendNodeId });
      this.#refuseWhileAsking();
      const { result } = await this.#sendIn(frame, "Runtime.callFunctionOn", {
        objectId: object.objectId,
        functionDeclaration: CHOOSE_OPTION,
        arguments: [{ value: option }],
        returnByValue: true,
      });
      const native = result.value as { native: boolean; chosen?: string; available?: string[] };
      if (native.native) {
        if (!native.chosen) throw new Error(`no option "${option}" in ${label}; options: ${native.available!.join(", ")}`);
        return `chose "${native.chosen}" in ${label}${await this.#observe(entry.url)}`;
      }

      // A custom dropdown: open it, then click one of the options that appeared. Options that
      // were already there belong to other dropdowns on the page.
      const isOption = (line: string) => /^\s*option /.test(line) && / @\d+$/.test(line);
      const before = new Set((await this.#capture()).lines.filter(isOption));
      await this.click(ref);
      const shown = (await this.#capture()).lines.filter(isOption);
      const appeared = shown.filter((line) => !before.has(line));
      const optionLines = appeared.length ? appeared : shown;
      const nameOf = (line: string) => line.trim().replace(/^option /, "").replace(/( \[[^\]]*\])? @\d+$/, "").replace(/^"|"$/g, "");
      const norm = (text: string) => text.trim().toLowerCase();
      const match =
        optionLines.find((line) => nameOf(line) === option) ??
        optionLines.find((line) => norm(nameOf(line)) === norm(option)) ??
        optionLines.find((line) => norm(nameOf(line)).includes(norm(option)));
      if (!match) {
        const available = optionLines.map(nameOf);
        throw new Error(
          available.length
            ? `no option "${option}" in ${label}; options: ${available.join(", ")}`
            : `${label} did not show any options after opening it`,
        );
      }
      const clicked = await this.click(match.match(/@\d+$/)![0]);
      // Keep the changes the click reported, under a line that says what was chosen.
      return `chose "${nameOf(match)}" in ${label}${clicked.replace(/^clicked [^\n]*/, "")}`;
    });
  }

  /**
   * Scrolls with real mouse-wheel events, so lazy loading triggers and apps that scroll
   * inside a container move too. Without a ref the wheel turns at the center of the page;
   * with one it turns over that element, scrolling whatever container holds it; a ref and
   * no direction brings the element into view. Returns what is on screen afterwards.
   */
  scroll(ref?: string, direction?: "down" | "up", pixels?: number): Promise<string> {
    const target = [ref, direction, pixels].filter((part) => part !== undefined).join(" ") || "down";
    return this.#audited("scroll", target, async (entry) => {
      await this.#guard();
      const [width, height, before] = (await this.#evaluateInOverlayWorld("[innerWidth, innerHeight, scrollY]")) as number[];
      let summary: string;
      let network: (() => Promise<boolean>) | undefined;
      let check: (() => Promise<void>) | undefined;
      if (ref && !direction) {
        const { backendNodeId, label, frame } = await this.#resolve(ref);
        entry.target = label;
        await this.#smoothIntoView(backendNodeId, frame);
        const box = await this.#locate(backendNodeId, ref, frame); // Already in view, unless in an iframe.
        await this.#announce({ label: `scroll to ${label}`, x: box.x + box.width / 2, y: box.y + box.height / 2 });
        summary = `scrolled to ${label}`;
        // Only claim it once it is still on screen when the page has settled.
        check = async () => {
          const now = await this.#locate(backendNodeId, ref, frame, { scroll: false });
          if (await this.#inWindow(now)) return;
          const where = now.y + now.height <= 0 ? "above" : "below";
          summary = `could not bring ${label} into view: it is still ${where} the screen; try scroll ${where === "above" ? "up" : "down"}`;
        };
      } else {
        let x = width / 2;
        let y = height / 2;
        let where = "the page";
        if (ref) {
          const { backendNodeId, label, frame } = await this.#resolve(ref);
          const box = await this.#locate(backendNodeId, ref, frame);
          x = box.x + box.width / 2;
          y = box.y + box.height / 2;
          where = `the area of ${label}`;
        }
        const distance = Math.round(pixels ?? height * 0.85);
        const dir = direction ?? "down";
        await this.#announce({ label: `scroll ${dir} ${where}`, x, y, busy: true });
        network = await this.#trackNetwork(); // Lazy loading fetches as the page moves.
        await this.#wheel(x, y, dir === "down" ? distance : -distance);
        await this.#overlay({ type: "idle" });
        summary = `scrolled ${dir} ${distance} px in ${where}`;
      }
      await this.#settleAfterAction(network);
      await sleep(150); // Let smooth scrolling settle.
      await check?.();
      const after = (await this.#evaluateInOverlayWorld("scrollY")) as number;
      if (!ref && after === before) {
        summary += ` but the page did not move (already at the ${direction === "up" ? "top" : "bottom"}, or the content scrolls inside a container: try scroll @N ${direction ?? "down"})`;
      }
      return `${summary}\n${await this.snapshot()}`;
    });
  }

  /**
   * Turns the mouse wheel by `delta` pixels over (x, y) in small steps that speed up and slow
   * down, as a person scrolling does, instead of one jump.
   */
  async #wheel(x: number, y: number, delta: number): Promise<void> {
    const steps = Math.min(Math.max(Math.round(Math.abs(delta) / 30), 6), 24);
    const pause = Math.min(Math.max(Math.abs(delta) * 0.6, 250), 600) / steps;
    const ease = (t: number) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);
    let done = 0;
    for (let step = 1; step <= steps; step++) {
      const next = Math.round(delta * ease(step / steps));
      await this.#send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY: next - done });
      done = next;
      await sleep(pause);
    }
  }

  /** Scrolls the element to the middle of its scroller smoothly, if it is not on screen. */
  async #smoothIntoView(backendNodeId: number, frame?: string): Promise<void> {
    const { object } = await this.#sendIn<{ object: { objectId: string } }>(frame, "DOM.resolveNode", { backendNodeId });
    await this.#sendIn(frame, "Runtime.callFunctionOn", {
      objectId: object.objectId,
      awaitPromise: true,
      functionDeclaration: SMOOTH_INTO_VIEW,
    }).catch(unlessRefused(undefined)); // #locate scrolls it anyway.
  }

  /**
   * Saves a PNG of the visible page (without the overlay) and returns its path. With a ref,
   * only that element, scrolled into view first: far fewer image tokens than a full screen.
   */
  async screenshot(path?: string, ref?: string): Promise<string> {
    await this.#guard();
    const file = path ?? join(stateDir, "screenshots", `${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
    let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
    if (ref) {
      const { backendNodeId, frame } = await this.#resolve(ref);
      const box = await this.#locate(backendNodeId, ref, frame); // Scrolls it into view.
      if (box.width < 1 || box.height < 1) throw new Error(`${ref} has no visible size to capture`);
      // The box is relative to the viewport; the clip is in page coordinates.
      const [scrollX, scrollY] = (await this.#evaluateInOverlayWorld("[scrollX, scrollY]")) as number[];
      clip = { x: box.x + scrollX, y: box.y + scrollY, width: box.width, height: box.height, scale: 1 };
    }
    await this.#overlay({ type: "hide" });
    try {
      const { data } = await this.#send<{ data: string }>("Page.captureScreenshot", { format: "png", ...(clip && { clip }) });
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, Buffer.from(data, "base64"));
    } finally {
      await this.#overlay({ type: "show" });
    }
    return file;
  }

  /** Evaluates a JavaScript expression in the page and returns its JSON value. */
  eval(expression: string): Promise<unknown> {
    // Never the code: it may set a field to a secret, as fill's text may be one.
    return this.#audited("eval", `(${expression.length} characters)`, async () => {
      await this.#guard();
      await this.#announce({ label: "run JavaScript" });
      await this.#confirm("run JavaScript in the page", false);
      this.#refuseWhileAsking();
      return this.#evaluateIn(expression);
    });
  }

  async waitForText(text: string, timeoutMs = 10_000): Promise<void> {
    await this.#guard();
    await this.#announce({ label: `waiting for "${text}"` });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = await this.#evaluateInOverlayWorld(`document.body?.innerText.includes(${JSON.stringify(text)})`).catch(unlessRefused(false));
      if (found) return;
      await sleep(200);
    }
    throw new Error(`"${text}" did not appear within ${timeoutMs}ms`);
  }

  wait(ms: number): Promise<void> {
    return sleep(ms);
  }

  /**
   * Waits until the user hands control back. With a message, first asks the user for help
   * (log in, solve a captcha...); without one, waits only if the user took control.
   */
  async handoff(message: string | undefined, timeoutMs = 600_000): Promise<string> {
    if (message !== undefined) this.#refuseWhileAsking();
    const owner = await this.#control.handoff(message);
    if (message !== undefined && owner === null) throw new Error("the message could not be shown in the agent window, so the user was not asked; try again");
    if (owner !== "user") return "the agent is in control; the user has not taken over";
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(500);
      if ((await this.#control.poll(message)) === "agent") {
        return `the user handed control back; now on ${await this.url()}. Take a new snapshot before acting.`;
      }
    }
    throw new Error(`the user has not handed control back after ${timeoutMs / 1000}s; run "open-eyes wait" to keep waiting`);
  }

  /** Shows the token counter in the agent window, or hides it with null. */
  async showUsage(text: string | null): Promise<void> {
    if (questionWaiting() || openDialog(this.#state.targetId)) return; // The overlay cannot draw until it is answered.
    await this.#overlay({ type: "usage", text });
  }

  owner(): Promise<Owner> {
    return this.#control.owner();
  }

  /** URL of the committed document, not of a pending navigation. */
  async url(): Promise<string> {
    const { targetId } = this.#state;
    // A dialog stops the page's scripts; the browser still knows where the page is.
    if (targetId && openDialog(targetId)) return this.#browserUrl();
    const { frame } = (await this.#send<{ frameTree: { frame: { url: string; urlFragment?: string } } }>("Page.getFrameTree")).frameTree;
    return withoutLogin(frame.url + (frame.urlFragment ?? ""));
  }

  /** While a navigation loads, this is already the next page's. */
  async #browserUrl(): Promise<string> {
    return withoutLogin((await this.#cdp.send<{ targetInfo: { url: string } }>("Target.getTargetInfo", { targetId: this.#state.targetId })).targetInfo.url);
  }

  async #title(): Promise<string> {
    const { currentIndex, entries } = await this.#send<{ currentIndex: number; entries: { title: string }[] }>("Page.getNavigationHistory");
    return entries[currentIndex]?.title ?? "";
  }

  #send<T = any>(method: string, params: object = {}): Promise<T> {
    return this.#sendIn<T>(undefined, method, params);
  }

  /** Sends to the session holding `frame`'s nodes: a cross-origin iframe's own, or the page's. */
  async #sendIn<T = any>(frame: string | undefined, method: string, params: object = {}): Promise<T> {
    if (frame && !this.#frames.has(frame)) await this.#frameContents(); // Attaches to the iframes.
    const session = frame ? this.#frames.get(frame)?.session : this.#sessionId;
    if (!session) throw new Error(`that iframe is gone; run "open-eyes snapshot" again`);
    if (/^(Input\.(dispatch|insert)|DOM\.(focus|setFileInputFiles)$)/.test(method)) this.#refuseWhileAsking(); // One may have appeared during the action.
    const reply = this.#cdp.send<T>(method, params, session).catch((error: Error) => {
      throw error.message.endsWith(TAKEN_BY_USER) ? new Error(USER_IN_CONTROL) : error;
    });
    // Chromium answers nothing about a page while a dialog is open in it.
    let timer: NodeJS.Timeout | undefined;
    const refused = new Promise<never>((_, reject) => {
      timer = setInterval(() => {
        if (readQuestion()?.pid !== process.pid && questionWaiting()) reject(new Error(QUESTION_WAITING));
      }, QUESTION_CHECK_MS);
    });
    try {
      return await Promise.race([reply, refused]);
    } finally {
      clearInterval(timer);
    }
  }

  /**
   * The accessibility trees of every iframe in the page, keyed by their <iframe> element.
   * Same-process frames are read through their parent's session; cross-origin ones run in
   * other processes, so each is attached and read through its own.
   */
  async #frameContents(): Promise<Map<string, Frame>> {
    const contents = new Map<string, Frame>();
    type FrameTree = { frame: { id: string; url: string }; childFrames?: FrameTree[] };
    const walk = async (frame: string | undefined) => {
      const send = <T = any>(method: string, params: object = {}) => this.#sendIn<T>(frame, method, params);
      const local = async (tree: FrameTree) => {
        for (const child of tree.childFrames ?? []) {
          try {
            const { backendNodeId } = await send("DOM.getFrameOwner", { frameId: child.frame.id });
            const { nodes } = await send("Accessibility.getFullAXTree", { frameId: child.frame.id });
            contents.set(nodeKey(frame, backendNodeId), { nodes, url: child.frame.url, frame });
          } catch (error) {
            unlessRefused(undefined)(error);
            continue; // It went away while we looked.
          }
          await local(child);
        }
      };
      await local((await send<{ frameTree: FrameTree }>("Page.getFrameTree")).frameTree);

      const session = frame ? this.#frames.get(frame)!.session : this.#sessionId;
      if (!this.#autoAttached.has(session)) {
        // Reports the iframes already there before it returns, and new ones as they appear.
        await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
        this.#autoAttached.add(session);
      }
      for (const [child, info] of [...this.#frames].filter(([, info]) => info.parent === frame)) {
        try {
          info.owner = (await send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId: child })).backendNodeId;
          await this.#sendIn(child, "Accessibility.enable");
          const { nodes } = await this.#sendIn<{ nodes: AXNode[] }>(child, "Accessibility.getFullAXTree");
          const { frameTree } = await this.#sendIn<{ frameTree: FrameTree }>(child, "Page.getFrameTree");
          contents.set(nodeKey(frame, info.owner), { nodes, url: frameTree.frame.url, frame: child });
        } catch (error) {
          unlessRefused(undefined)(error);
          continue;
        }
        await walk(child);
      }
    };
    await walk(undefined);
    return contents;
  }

  /**
   * Evaluates in open-eyes' own isolated world of the page (OVERLAY_WORLD): it shares the DOM
   * but not JavaScript with the page, so page scripts cannot read or forge the overlay's
   * state, such as the user's answer to a confirmation. Chromium hands back the same world on
   * every call for the same document, also to later CLI runs, so its state persists.
   */
  async #evaluateInOverlayWorld(expression: string): Promise<unknown> {
    const { frameTree } = await this.#send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree");
    const { executionContextId } = await this.#send<{ executionContextId: number }>("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: OVERLAY_WORLD,
    });
    return this.#evaluateIn(expression, executionContextId);
  }

  async #evaluateIn(expression: string, contextId?: number): Promise<unknown> {
    const { result, exceptionDetails } = await this.#send("Runtime.evaluate", {
      expression,
      contextId,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  /**
   * Reads the page and numbers its elements, keeping the refs of elements already seen
   * on this document. Returns the lines and, for the same document, the previous ones.
   */
  async #capture({ rows = false } = {}): Promise<{ lines: string[]; previous?: string[]; lineNodes: LineNode[] }> {
    const loaderId = await this.#loaderId();
    const sameDocument = this.#state.refsLoaderId === loaderId;
    const byNode = new Map<string, number>();
    if (sameDocument) {
      for (const [ref, { backendNodeId, frame }] of Object.entries(this.#state.refs)) byNode.set(nodeKey(frame, backendNodeId), Number(ref));
    }
    await this.#send("Accessibility.enable");
    const { nodes } = await this.#send<{ nodes: AXNode[] }>("Accessibility.getFullAXTree");
    const frames = await this.#frameContents();
    const { root } = await this.#send<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 0 });
    const { nodeIds } = await this.#send<{ nodeIds: number[] }>("DOM.querySelectorAll", { nodeId: root.nodeId, selector: '[draggable="true"]' });
    const draggable = new Set<number>();
    for (const nodeId of nodeIds) draggable.add((await this.#send<{ node: { backendNodeId: number } }>("DOM.describeNode", { nodeId })).node.backendNodeId);
    const { text, refs, nextRef, lineNodes } = formatSnapshot(
      nodes,
      { byNode, nextRef: sameDocument ? (this.#state.nextRef ?? 1) : 1 },
      frames,
      draggable,
      rows,
    );

    let previous: string[] | undefined;
    if (sameDocument) {
      try {
        const saved = readFileSync(baselineFile(), "utf8");
        previous = saved ? saved.split("\n") : [];
      } catch {
        // No baseline yet.
      }
    }
    Object.assign(this.#state, { refs, refsLoaderId: loaderId, nextRef });
    mkdirSync(spaceDir(), { recursive: true });
    if (!rows) writeFileSync(baselineFile(), text); // Diffs compare snapshots of the same shape.
    return { lines: text ? text.split("\n") : [], previous, lineNodes };
  }

  /** Where each line's element is relative to the viewport, from the page's layout. */
  async #positions(lineNodes: LineNode[]): Promise<{
    positions: Position[];
    viewport: { top: number; height: number; pageHeight: number };
  }> {
    const { cssLayoutViewport, cssContentSize } = await this.#send<{
      cssLayoutViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number };
      cssContentSize: { height: number };
    }>("Page.getLayoutMetrics");
    const { pageX: left, pageY: top, clientWidth: width, clientHeight: height } = cssLayoutViewport;
    const pageHeight = cssContentSize.height;
    // Layout bounds are in page coordinates; fixed elements appear at the current scroll.
    const { documents } = await this.#send<{
      documents: {
        nodes: { backendNodeId: number[] };
        layout: { nodeIndex: number[]; bounds: number[][] };
        contentHeight?: number;
      }[];
    }>("DOMSnapshot.captureSnapshot", { computedStyles: [] });
    const main = documents[0];
    // On a scaled screen (125%, 200%) the bounds are in device pixels, not the page's CSS
    // pixels (#99). The page's height in both units gives the factor.
    const scale = main?.contentHeight && pageHeight ? main.contentHeight / pageHeight : 1;
    const boxes = new Map<number, [number, number, number, number]>(); // left, top, right, bottom
    main?.layout.nodeIndex.forEach((nodeIndex, i) => {
      const [x, y, w, h] = main.layout.bounds[i].map((value) => value / scale);
      if (w <= 0 && h <= 0) return;
      const id = main.nodes.backendNodeId[nodeIndex];
      const box = boxes.get(id);
      boxes.set(id, box ? [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x + w), Math.max(box[3], y + h)] : [x, y, x + w, y + h]);
    });
    const positions = lineNodes.map(({ backendNodeId }): Position => {
      const box = backendNodeId === undefined ? undefined : boxes.get(backendNodeId);
      if (!box) return undefined;
      if (box[3] <= top) return "above";
      if (box[1] >= top + height) return "below";
      if (box[2] <= left || box[0] >= left + width) return "beside";
      return "visible";
    });
    return { positions, viewport: { top: Math.round(top), height: Math.round(height), pageHeight: Math.round(pageHeight) } };
  }

  async #observe(urlBefore?: string, network?: () => Promise<boolean>): Promise<string> {
    await this.#settleAfterAction(network);
    return this.#changes(urlBefore);
  }

  /**
   * What an action changed, so the agent rarely needs a separate snapshot. A move to another
   * page is one line, also when the site navigates without reloading (GitHub, most apps):
   * a diff of the whole page would cost hundreds of tokens and help nobody.
   */
  async #changes(urlBefore?: string, secret = false): Promise<string> {
    if (!OBSERVE || !this.#state.refsLoaderId) return "";
    const movedTo = (url: string) =>
      `\nthe page changed${secret ? "; its address is not shown: it may hold the password" : ` to ${url}`}; run "open-eyes snapshot" to see it`;
    if (this.#state.refsLoaderId !== (await this.#loaderId())) {
      return movedTo(await this.url());
    }
    // The page may show the password: it is neither printed nor written to the baseline.
    const captured = secret ? undefined : await this.#capture();
    if (captured && !captured.previous) return "";
    const url = await this.url();
    if (urlBefore && withoutHash(url) !== withoutHash(urlBefore)) {
      return movedTo(url);
    }
    if (!captured?.previous) return "\nwhat the page changed is not shown: it may hold the password";
    const { lines, previous } = captured;
    const changes = diffLines(previous, lines);
    if (!changes) return `\nthe page changed a lot; run "open-eyes snapshot" to see it`;
    if (!changes.length) return "\nno visible changes";
    const changed = changes.filter((line) => !line.startsWith("  ")).length;
    if (changed > Math.max(PAGE_CHANGE_LINES, PAGE_CHANGE_SHARE * Math.max(previous.length, lines.length))) {
      return `\nmost of the page changed (${changed} lines); run "open-eyes snapshot" to see it`;
    }
    const more = changes.length - OBSERVE_LIMIT;
    const tail = more > 0 ? [`… ${more} more changed lines; run "open-eyes snapshot" to see the page`] : [];
    return `\nchanges:\n${[...changes.slice(0, OBSERVE_LIMIT), ...tail].join("\n")}`;
  }

  /**
   * Counts the page's content requests from now on. The returned function waits until none
   * has been in flight for QUIET_MS after the action (at most MAX_NETWORK_WAIT_MS) and says
   * whether any were seen.
   */
  async #trackNetwork(): Promise<() => Promise<boolean>> {
    const inflight = new Set<string>();
    let seen = false;
    let lastChange = Date.now();
    const mine = (sessionId?: string) => sessionId === this.#sessionId;
    const done = (p: { requestId: string }, sessionId?: string) => {
      if (mine(sessionId) && inflight.delete(p.requestId)) lastChange = Date.now();
    };
    const stops = [
      this.#cdp.on("Network.requestWillBeSent", (p, sessionId) => {
        if (!mine(sessionId) || !CONTENT_REQUESTS.has(p.type)) return;
        inflight.add(p.requestId);
        seen = true;
        lastChange = Date.now();
      }),
      this.#cdp.on("Network.loadingFinished", done),
      this.#cdp.on("Network.loadingFailed", done),
    ];
    await this.#send("Network.enable").catch(unlessRefused(undefined));
    return async () => {
      // Count quiet time from the end of the action, so a debounced request still starts in it.
      lastChange = Math.max(lastChange, Date.now());
      const deadline = Date.now() + MAX_NETWORK_WAIT_MS;
      try {
        while (Date.now() < deadline && (inflight.size > 0 || Date.now() - lastChange < QUIET_MS)) await sleep(50);
      } finally {
        for (const stop of stops) stop();
      }
      return seen;
    };
  }

  /** Waits for the DOM, and the network if tracked, to settle; fails quietly mid-navigation. */
  async #settleAfterAction(network?: () => Promise<boolean>): Promise<void> {
    const quietDom = this.#evaluateInOverlayWorld(WAIT_FOR_QUIET_DOM).catch(unlessRefused(undefined));
    if (!network) return void (await quietDom);
    const [fetched] = await Promise.all([network(), quietDom]);
    if (fetched) await this.#evaluateInOverlayWorld(WAIT_FOR_QUIET_DOM).catch(unlessRefused(undefined));
  }

  /**
   * Runs an action and reports the file it downloads, and puts the browser's download behavior back however it ends.
   * open-eyes Browser saves downloads where the user chose; other browsers save them to DOWNLOADS_DIR.
   */
  async #withDownloads(entry: AuditEntry, run: () => Promise<string>): Promise<string> {
    let began: { guid: string; name: string } | undefined;
    let state: string | undefined;
    let filePath: string | undefined;
    const stopBegin = this.#cdp.on("Browser.downloadWillBegin", (p) => (began ??= { guid: p.guid, name: p.suggestedFilename }));
    const stopProgress = this.#cdp.on("Browser.downloadProgress", (p) => {
      if (began && p.guid === began.guid && p.state !== "inProgress") ({ state, filePath } = p);
    });
    let takenOver = false;
    const stopTakeover = this.#cdp.on("OpenEyes.downloadTakenOver", (p) => (takenOver ||= p.guid === began?.guid));
    try {
      if (this.#browserDecides) {
        await this.#cdp.send("Browser.setDownloadBehavior", { behavior: "default", eventsEnabled: true });
      } else {
        mkdirSync(DOWNLOADS_DIR, { recursive: true });
        await this.#cdp.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: DOWNLOADS_DIR, eventsEnabled: true });
      }
      const result = await run();
      if (!began) return result;
      const deadline = Date.now() + DOWNLOAD_TIMEOUT_MS;
      while (!state && !takenOver && !this.#cdp.closed && Date.now() < deadline) await sleep(100);
      if (!state && takenOver) {
        return `${result}\nthe user took control before the download of ${began.name} finished; it may still be saved, so check before downloading it again`;
      }
      if (state !== "completed") {
        const lost = this.#cdp.closed && "the connection to the browser was lost; the file may still be saved, so check before downloading it again";
        const why = state ?? (lost || (this.#browserDecides ? "timed out; the browser may be asking the user where to save it, so it may still be saved: check before downloading it again" : "timed out"));
        return `${result}\nthe download of ${began.name} did not finish (${why})`;
      }
      let saved = filePath ?? began.name;
      if (!this.#browserDecides) {
        // allowAndName saves the file under the download's guid.
        const name = basename(began.name) || "download";
        saved = join(DOWNLOADS_DIR, name);
        for (let n = 1; existsSync(saved); n++) {
          saved = join(DOWNLOADS_DIR, `${basename(name, extname(name))} (${n})${extname(name)}`);
        }
        renameSync(join(DOWNLOADS_DIR, began.guid), saved);
      }
      entry.target += ` (downloaded ${basename(saved)})`;
      return `${result}\ndownloaded ${saved}`;
    } finally {
      stopBegin();
      stopProgress();
      stopTakeover();
      await this.#cdp.send("Browser.setDownloadBehavior", { behavior: "default" }).catch(() => {});
    }
  }

  #refOf(backendNodeId: number, frame?: string): [string, Ref] | undefined {
    return Object.entries(this.#state.refs).find(([, ref]) => ref.backendNodeId === backendNodeId && ref.frame === frame);
  }

  /** False if the page moved the focus within `pause`. */
  async #focusField({ backendNodeId, frame, objectId }: FieldAt, date: boolean, pause: number): Promise<boolean> {
    this.#refuseWhileAsking();
    if (date) await this.#callIn(frame, objectId, "function () { this.focus(); }"); // Its parts take the focus, not the input.
    else await this.#sendIn(frame, "DOM.focus", { backendNodeId });
    await sleep(pause);
    // Checked before selecting too: in Chromium select() takes the focus back, which would hide that the page moved it.
    if (!(await this.#hasFocus({ backendNodeId, frame, objectId }))) return false;
    if (!date) await this.#callIn(frame, objectId, SELECT_CONTENTS).catch(unlessStopped(undefined));
    return this.#hasFocus({ backendNodeId, frame, objectId });
  }

  /**
   * Throws if the user took control. #frames holds only the iframes with a session of their own; for the others,
   * Chromium clears the focus of the old document when another one takes it.
   */
  async #hasFocus({ frame, objectId }: FieldAt): Promise<boolean> {
    const [owner, active] = await Promise.all([this.#control.owner(), this.#callIn(frame, objectId, IS_ACTIVE).catch(unlessStopped(false))]);
    if (owner === "user") throw new Error(USER_IN_CONTROL);
    if (!active) return false;
    for (let at = frame; at; at = this.#frames.get(at)?.parent) {
      const { parent, owner } = this.#frames.get(at) ?? {};
      if (owner === undefined || !(await this.#isActiveElement(owner, parent).catch(unlessStopped(false)))) return false;
    }
    return true;
  }

  /** Runs `functionDeclaration` with the element as `this` and returns its value. */
  async #callOn(backendNodeId: number, frame: string | undefined, functionDeclaration: string): Promise<unknown> {
    const { object } = await this.#sendIn<{ object: { objectId: string } }>(frame, "DOM.resolveNode", { backendNodeId });
    return this.#callIn(frame, object.objectId, functionDeclaration);
  }

  async #callIn<T = unknown>(frame: string | undefined, objectId: string, functionDeclaration: string, ...args: unknown[]): Promise<T> {
    const { result, exceptionDetails } = await this.#sendIn(frame, "Runtime.callFunctionOn", {
      objectId,
      functionDeclaration,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(`could not check the element: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    return result.value;
  }

  /** Runs an action and records it in the audit log, whatever the outcome. */
  async #audited<T>(action: string, target: string, run: (entry: AuditEntry) => Promise<T>): Promise<T> {
    this.#refuseIfDialog();
    const entry: AuditEntry = { action, target, outcome: "ok" };
    this.#allowed = [];
    this.#trusted = [];
    entry.url = await this.url().catch(unlessRefused(undefined));
    this.#opened = [];
    // An action that opens a dialog does not finish until it is answered: report it instead.
    const watch = this.#watchForDialog();
    try {
      this.#policy = loadPolicy();
      const running = run(entry);
      running.catch(() => {}); // If a dialog wins, the rest of the action is dropped.
      const outcome = await Promise.race([running.then((result) => ({ result })), watch.opened.then((dialog) => ({ dialog }))]);
      if ("result" in outcome) {
        const { result } = outcome;
        return typeof result === "string" ? (`${result}${await this.#followOpenedTab()}` as T) : result;
      }
      await markOpenedByAgent(outcome.dialog);
      entry.detail = `the page opened a ${outcome.dialog.type}`;
      return `${action} ${entry.target}: ${describeDialog(outcome.dialog)}` as T;
    } catch (error) {
      entry.outcome = error instanceof PolicyError ? error.outcome : "error";
      entry.detail = (error as Error).message;
      throw error;
    } finally {
      watch.stop();
      if (this.#allowed.length) entry.allowed = this.#allowed;
      if (this.#trusted.length) entry.trusted = this.#trusted;
      audit(entry);
    }
  }

  /** Refuses to read or act on a page the policy does not allow. */
  async #guard(): Promise<void> {
    const reason = blockedReason(this.#policy, await this.url());
    if (reason) throw new PolicyError("blocked", `${reason}; open a page that is allowed`);
  }

  /** After an action that may navigate: if it landed somewhere not allowed, leave. */
  async #leaveIfBlocked(): Promise<void> {
    const url = await this.url().catch(() => this.#browserUrl());
    const reason = blockedReason(this.#policy, url);
    if (!reason) return;
    await this.#send("Page.navigate", { url: "about:blank" });
    this.#state.refs = {};
    throw new PolicyError("blocked", `the page went to ${url}, but ${reason}; open-eyes left it`);
  }

  async #effect(backendNodeId: number, frame?: string): Promise<Effect | undefined> {
    if (this.#policy.confirm === "never") return undefined;
    const submits = (await this.#callOn(backendNodeId, frame, CLICK_SUBMITS_RISKY_FORM)) === true;
    const { frameTree } = await this.#sendIn<{ frameTree: { frame: { loaderId: string } } }>(frame, "Page.getFrameTree");
    const { nodes } = await this.#sendIn<{ nodes: AXNode[] }>(frame, "Accessibility.getPartialAXTree", { backendNodeId, fetchRelatives: true });
    const labelOf = (node?: AXNode) => `${node?.role?.value} "${node?.name?.value ?? ""}"`;
    let node = nodes.find((n) => n.backendDOMNodeId === backendNodeId);
    const effect: Effect = { document: frameTree.frame.loaderId, label: labelOf(node), submits, reach: await this.#reach(backendNodeId, frame) };
    // A click on an icon or text presses the button or link around it.
    while (node && !isRiskyClick(labelOf(node))) {
      const { parentId } = node;
      node = nodes.find((n) => n.nodeId === parentId);
    }
    if (node) effect.control = labelOf(node);
    return effect;
  }

  async #reach(backendNodeId: number, frame?: string, key?: string): Promise<Reach | undefined> {
    if (!this.#policy.trust.length) return undefined;
    const place = await this.#placeOf(backendNodeId, frame);
    if (!place) return undefined;
    const { result, exceptionDetails } = await this.#sendIn(frame, "Runtime.callFunctionOn", {
      objectId: place.objectId,
      functionDeclaration: REACH,
      arguments: [{ value: key }],
      returnByValue: true,
    });
    return exceptionDetails ? undefined : result.value;
  }

  async #focused(submitsRiskyForm?: string, key?: string): Promise<{ node: string; label: string; submits: boolean; reach?: Reach; on?: string } | undefined> {
    const { nodes } = await this.#send<{ nodes: AXNode[] }>("Accessibility.getFullAXTree");
    let found: { node: AXNode; frame?: string } | undefined;
    const reached = new Set<string | undefined>([undefined]);
    // Documents and iframes holding the focus are marked focused too; the innermost one, listed last, has it.
    for (const tree of [{ nodes, frame: undefined }, ...(await this.#frameContents()).values()]) {
      // Chromium can keep a field of another site's iframe marked after the page around it took the focus.
      if (!reached.has(tree.frame)) {
        const { parent, owner } = this.#frames.get(tree.frame!) ?? {};
        if (owner === undefined || !reached.has(parent) || !(await this.#isActiveElement(owner, parent))) continue;
        reached.add(tree.frame);
      }
      for (const node of tree.nodes) {
        if (node.backendDOMNodeId && node.properties?.some(({ name, value }) => name === "focused" && value.value)) found = { node, frame: tree.frame };
      }
    }
    if (!found) return undefined;
    const { node, frame } = found;
    const label = `${node.role?.value} "${node.name?.value ?? ""}"`;
    const backendNodeId = node.backendDOMNodeId!;
    const submits = submitsRiskyForm !== undefined && (await this.#callOn(backendNodeId, frame, submitsRiskyForm)) === true;
    const focused = { node: nodeKey(frame, backendNodeId), label, submits, reach: await this.#reach(backendNodeId, frame, key) };
    if (submitsRiskyForm && isRiskyClick(label)) return { ...focused, on: ` on ${label}` };
    if (submits) return { ...focused, on: ` on ${label}, which submits a form` };
    return focused;
  }

  async #isActiveElement(backendNodeId: number, frame?: string): Promise<boolean> {
    const place = await this.#placeOf(backendNodeId, frame);
    if (!place) throw new Error('an iframe on the page changed; run "open-eyes snapshot" again');
    return this.#callIn<boolean>(frame, place.objectId, IS_ACTIVE);
  }

  /** Waits for the user to allow a risky action on screen; throws if they deny it. True: check the target again before acting. */
  async #confirm(action: string, risky: boolean, ...reaches: (Reach | undefined)[]): Promise<boolean> {
    const mode = this.#policy.confirm;
    if (mode === "never" || (mode === "risky" && !risky)) return false;
    const trusted = (reach?: Reach) => reach?.from.every((origin) => isTrusted(this.#policy, origin)) && reach.to.every((origin) => origin === reach.from[0]);
    const asked = await this.#loaderId();
    const samePage = async () => {
      if ((await this.#control.owner()) === "user") throw new Error(USER_IN_CONTROL);
      if ((await this.#loaderId()) !== asked) throw new Error(`the page changed before the user answered "${action}"; run "open-eyes snapshot" again`);
    };
    if (reaches.length && reaches.every(trusted)) {
      await samePage();
      this.#trusted.push(action);
      return true;
    }
    await this.#overlay({ type: "idle" });
    await samePage();
    const answer = await ask(this.#cdp, this.#state.targetId!, action, CONFIRM_TIMEOUT_MS);
    if (answer !== "allow") {
      throw new PolicyError("denied", answer === "deny" ? `the user denied: ${action}` : `the user did not allow "${action}" within ${CONFIRM_TIMEOUT_MS / 1000}s`);
    }
    await samePage();
    this.#allowed.push(action);
    return true;
  }

  /** Updates the overlay and returns who is in control; never fails over drawing. */
  async #overlay(cmd: OverlayCommand, owner?: Owner): Promise<Owner> {
    const remembered = this.#browserDecides ? (owner ?? null) : this.#state.owner;
    const trust = this.#policy.trust.filter(({ origin }) => isTrusted(this.#policy, origin));
    const drawn = ((await this.#evaluateInOverlayWorld(overlayExpression(cmd, remembered, space(), !this.#browserDecides, trust)).catch(unlessRefused(null))) as Owner) ?? null;
    if (drawn && !this.#browserDecides) this.#state.owner = drawn;
    return drawn;
  }

  /** Shows the next action to the human, or refuses it if the human is in control. */
  async #announce(action: OverlayAction & { busy?: boolean }, pause = true): Promise<void> {
    if ((await this.#control.step(action)) === "user") throw new Error(USER_IN_CONTROL);
    if (pause && SLOWMO_MS > 0) await sleep(SLOWMO_MS);
  }

  async #resolve(target: Target): Promise<Ref & { ref: string }> {
    if (typeof target !== "string") {
      await this.#capture(); // Fresh refs for the page as it is now.
      const matches = refsByName(this.#state.refs, target.name, target.role);
      const what = describeTarget(target);
      if (!matches.length) throw new Error(`nothing named ${what} on the page; try "open-eyes snapshot --find"`);
      if (matches.length > 1) {
        const shown = matches.slice(0, 10).map((ref) => `  ${this.#state.refs[ref.slice(1)].label} ${ref}`);
        const more = matches.length > 10 ? [`  ... and ${matches.length - 10} more`] : [];
        throw new Error([`${matches.length} elements match ${what}; use a ref or add a role:`, ...shown, ...more].join("\n"));
      }
      target = matches[0];
    }
    const key = target.replace(/^@/, "");
    const found = this.#state.refs[key];
    if (!found) throw new Error(`unknown ref @${key}; run "open-eyes snapshot" to get current refs`);
    // Node ids can be reused by a new document, so a ref from before a navigation
    // could silently point at an unrelated element.
    if (this.#state.refsLoaderId !== (await this.#loaderId())) {
      throw new Error(`@${key} is from a page that is no longer loaded; run "open-eyes snapshot" again`);
    }
    // Content in an iframe comes from the iframe's site, which the policy may not allow.
    const reason = found.url && blockedReason(this.#policy, found.url);
    if (reason) throw new PolicyError("blocked", `@${key} is in an iframe from ${found.url}, but ${reason}`);
    return { ...found, ref: `@${key}` };
  }

  async #loaderId(): Promise<string> {
    const { frameTree } = await this.#send<{ frameTree: { frame: { loaderId: string } } }>("Page.getFrameTree");
    return frameTree.frame.loaderId;
  }

  /**
   * Where the element is in the window, after scrolling it (and any iframe holding it) into
   * view. Without `scroll`, only measures it.
   */
  async #locate(backendNodeId: number, ref: string, frame?: string, { scroll = true } = {}): Promise<Box> {
    try {
      // A cross-origin iframe measures from its own corner: find where each <iframe> sits.
      const owners: { frame?: string; owner: number }[] = [];
      for (let at = frame; at; at = this.#frames.get(at)?.parent) {
        const info = this.#frames.get(at);
        if (info?.owner === undefined) await this.#frameContents();
        const found = this.#frames.get(at);
        if (found?.owner === undefined) throw new Error("iframe gone");
        owners.unshift({ frame: found.parent, owner: found.owner });
      }
      const measure = async (): Promise<Box> => {
        let offsetX = 0;
        let offsetY = 0;
        for (const { frame: parent, owner } of owners) {
          const { model } = await this.#sendIn<{ model: { content: number[] } }>(parent, "DOM.getBoxModel", { backendNodeId: owner });
          offsetX += model.content[0];
          offsetY += model.content[1];
        }
        const { model } = await this.#sendIn<{ model: { border: number[] } }>(frame, "DOM.getBoxModel", { backendNodeId });
        const xs = model.border.filter((_, i) => i % 2 === 0);
        const ys = model.border.filter((_, i) => i % 2 === 1);
        const x = Math.min(...xs);
        const y = Math.min(...ys);
        return { x: x + offsetX, y: y + offsetY, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
      };
      if (!scroll) return await measure();
      for (const { frame: parent, owner } of owners) {
        await this.#sendIn(parent, "DOM.scrollIntoViewIfNeeded", { backendNodeId: owner });
      }
      await this.#sendIn(frame, "DOM.scrollIntoViewIfNeeded", { backendNodeId });
      return await measure();
    } catch (error) {
      if ([USER_IN_CONTROL, QUESTION_WAITING].includes((error as Error).message)) throw error;
      throw new Error(`${ref} is gone or not visible; the page changed, run "open-eyes snapshot" again`);
    }
  }

  async #stillAsAsked({ backendNodeId, ref, frame }: { backendNodeId: number; ref: string; frame?: string }, asked: Effect | undefined, box: Box): Promise<void> {
    const now = await this.#effect(backendNodeId, frame).catch(unlessRefused(undefined));
    const covered = await this.#covered(backendNodeId, frame, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    const at = await this.#locate(backendNodeId, ref, frame, { scroll: false }).catch((error: Error) => {
      if ([USER_IN_CONTROL, QUESTION_WAITING].includes(error.message)) throw error;
    });
    const keys = ["x", "y", "width", "height"] as const;
    if (at && covered) throw new Error(`something on the page covers ${ref}, so the click would not land on it; run "open-eyes snapshot" again`);
    if (at && !isDeepStrictEqual(now, asked)) throw new Error(`${ref} is no longer what the user was asked about; run "open-eyes snapshot" again`);
    if (!at || keys.some((k) => Math.abs(at[k] - box[k]) > 1)) throw new Error(`${ref} moved or is gone before the user's answer was used; run "open-eyes snapshot" again`);
  }

  /** Whether a click at `point` of the window would land on something else, in the element's document or one around it. */
  async #covered(backendNodeId: number, frame: string | undefined, point: Point): Promise<boolean> {
    const place = await this.#placeOf(backendNodeId, frame);
    if (!place) return true;
    if (frame || place.path.length > 1) {
      const inner = await this.#pointIn(frame, point);
      if (!inner || (await this.#hit(frame, inner))?.frameId !== place.path.at(-1)!.id) return true;
    }
    const { result } = await this.#sendIn(frame, "Runtime.callFunctionOn", { objectId: place.objectId, functionDeclaration: IS_COVERED, returnByValue: true });
    return result.value !== false;
  }

  /** The element in open-eyes' world, and the frames from the top of its session down to the one holding it. */
  async #placeOf(backendNodeId: number, frame?: string): Promise<{ objectId: string; path: { id: string; url: string }[] } | undefined> {
    type Tree = { frame: { id: string; url: string }; childFrames?: Tree[] };
    const paths = (tree: Tree, above: Tree["frame"][] = []): Tree["frame"][][] => {
      const path = [...above, tree.frame];
      return [path, ...(tree.childFrames ?? []).flatMap((child) => paths(child, path))];
    };
    const { frameTree } = await this.#sendIn<{ frameTree: Tree }>(frame, "Page.getFrameTree");
    const resolveIn = async (frameId: string, worldName: string): Promise<string | undefined> => {
      const { executionContextId } = await this.#sendIn(frame, "Page.createIsolatedWorld", { frameId, worldName });
      const { object } = await this.#sendIn<{ object: { objectId: string } }>(frame, "DOM.resolveNode", { backendNodeId, executionContextId });
      const own = await this.#callIn(frame, object.objectId, "function () { return (this.ownerDocument ?? this) === document; }");
      return own === true ? object.objectId : undefined;
    };
    // Chromium resolves a node in any frame of the session, and the first one gives it its prototypes for good
    // in every world of that name: instanceof then fails in its own frame. So its frame is found in a world apart.
    for (const path of paths(frameTree)) {
      const { id } = path.at(-1)!;
      if (!(await resolveIn(id, FINDER_WORLD).catch(unlessStopped(undefined)))) continue;
      const objectId = await resolveIn(id, OVERLAY_WORLD).catch(unlessStopped(undefined));
      return objectId ? { objectId, path } : undefined;
    }
    return undefined;
  }

  /** `point` of the window as the cross-origin `frame` measures it, or undefined if a page around it covers it there. */
  async #pointIn(frame: string | undefined, point: Point): Promise<Point | undefined> {
    if (!frame) return point;
    const { parent, owner } = this.#frames.get(frame) ?? {};
    const outer = owner === undefined ? undefined : await this.#pointIn(parent, point);
    if (!outer || (await this.#hit(parent, outer))?.backendNodeId !== owner) return undefined;
    const { model } = await this.#sendIn<{ model: { content: number[] } }>(parent, "DOM.getBoxModel", { backendNodeId: owner });
    return { x: outer.x - model.content[0], y: outer.y - model.content[1] };
  }

  /** What a click at `point` lands on, also inside the iframes that share `frame`'s session. */
  async #hit(frame: string | undefined, point: Point): Promise<{ backendNodeId: number; frameId: string } | undefined> {
    const { cssLayoutViewport: scrolled } = await this.#sendIn(frame, "Page.getLayoutMetrics");
    // It takes whole pixels, counted from the top of the document.
    const at = { x: Math.round(point.x + scrolled.pageX), y: Math.round(point.y + scrolled.pageY) };
    return this.#sendIn(frame, "DOM.getNodeForLocation", at).catch(unlessRefused(undefined));
  }

  /** Whether any part of the box is inside the window. */
  async #inWindow(box: Box): Promise<boolean> {
    const [width, height] = (await this.#evaluateInOverlayWorld("[innerWidth, innerHeight]")) as number[];
    return box.y < height && box.y + box.height > 0 && box.x < width && box.x + box.width > 0;
  }

  /** Waits for the document to finish loading, tolerating navigations in progress. */
  async #settle(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.#cdp.closed && Date.now() < deadline) {
      const ready = await this.#evaluateInOverlayWorld("document.readyState").catch(unlessRefused("loading"));
      if (ready === "complete") return;
      await sleep(100);
    }
  }
}
