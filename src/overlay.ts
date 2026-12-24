
import type { Trust } from "./policy.ts";

export type OverlayAction = { label: string; x?: number; y?: number };

/** Who drives the agent window. null: unknown, e.g. a navigation wiped the page state. */
export type Owner = "agent" | "user" | null;

export type OverlayCommand =
  | ({ type: "action"; busy?: boolean } & OverlayAction)
  | { type: "idle" }
  | { type: "show" }
  | { type: "hide" }
  | { type: "handoff"; message?: string } // Give control to the user.
  | { type: "claim"; message?: string } // Keep the user in control if a navigation forgot it.
  | { type: "usage"; text: string | null }; // Token counter; null hides it.

const OWNER_KEY = "open-eyes:owner";
const MESSAGE_KEY = "open-eyes:message";

/** The isolated world the overlay runs in: page scripts cannot see or change its state. */
export const OVERLAY_WORLD = "open-eyes";

/** A symbol key, because the page's elements can take string keys on window, even in the isolated world. */
export const OVERLAY_STATE = 'window[Symbol.for("open-eyes")]';

// Runs in the page's open-eyes world (see OVERLAY_WORLD) and returns the current owner. The
// world shares the DOM with the page but not its JavaScript, so the page cannot read or set
// who is in control, and the panel's shadow root is closed, so the page cannot reach or press
// its buttons either. Built with DOM/CSSOM calls only (no innerHTML or <style>) so it
// survives strict CSP and Trusted Types. It is aria-hidden, so snapshots never see it, and
// pointer-events:none except on its buttons, which are disabled while the agent clicks so
// synthetic clicks pass straight through. Only pressing its buttons changes ownership. A
// navigation starts a new world, so "the user is in control" is also kept in sessionStorage
// and in open-eyes' own state (`remembered`): either one keeps the user in control, so a page
// clearing sessionStorage cannot hand control back to the agent.
const OVERLAY = String.raw`(cmd, remembered, space, buttons, trust) => {
  const ID = "__open_eyes__";
  const AGENT = "#7c5cff";
  const USER = "#16a34a";
  const store = {
    get(key) { try { return sessionStorage.getItem(key); } catch { return null; } },
    set(key, value) {
      try { value == null ? sessionStorage.removeItem(key) : sessionStorage.setItem(key, value); } catch {}
    },
  };
  const saved = store.get(${JSON.stringify(OWNER_KEY)});
  const state = (${OVERLAY_STATE} ??= {
    owner: saved === "user" || remembered === "user" ? "user" : (saved ?? remembered ?? null),
    message: store.get(${JSON.stringify(MESSAGE_KEY)}),
    label: "agent working",
    usage: null,
  });
  if (!buttons && remembered) state.owner = remembered;
  state.trustedUntil = Date.parse(trust.find(({ origin }) => origin === self.origin)?.until);
  clearTimeout(state.trustTimer);
  if (state.trustedUntil) state.trustTimer = setTimeout(render, Math.min(state.trustedUntil - Date.now(), 2 ** 31 - 1));
  const setOwner = (owner, message) => {
    state.owner = owner;
    state.message = message ?? null;
    store.set(${JSON.stringify(OWNER_KEY)}, owner);
    store.set(${JSON.stringify(MESSAGE_KEY)}, state.message);
  };

  let host = document.getElementById(ID);
  // One left by an older open-eyes, or a page element pretending to be ours.
  if (host && host !== state.host) {
    host.remove();
    host = null;
  }
  if (!host) {
    host = document.createElement("div");
    host.id = ID;
    host.setAttribute("aria-hidden", "true");
    host.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
    const root = host.attachShadow({ mode: "closed" });
    state.host = host;
    state.root = root;
    const part = (el, name, css) => { el.dataset.part = name; el.style.cssText = css; root.appendChild(el); return el; };
    const actions = {
      take: () => setOwner("user", null),
      back: () => setOwner("agent", null),
    };
    // Input on the overlay must never reach the page: sites close menus and search boxes on
    // a click "outside" them, and a pressed button takes keyboard focus, either of which
    // would undo what the agent was doing. The shield runs before the page's own document
    // listeners and stops the event. The browser still presses the button (see popovertarget below).
    let heldOnOverlay = null;
    const shield = (event) => {
      const ours = event.composedPath().includes(host);
      if (event.type === "keydown" && !event.repeat) heldOnOverlay = ours ? event.key : null;
      if (!ours && !(heldOnOverlay && event.key === heldOnOverlay)) return;
      if (ours && event.type === "click" && event.isTrusted && event.defaultPrevented) return; // For the listener on root.
      event.stopImmediatePropagation();
      if (event.type === "mousedown" || event.type === "pointerdown" || !ours) event.preventDefault(); // Keep focus.
    };
    for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick", "auxclick", "contextmenu", "touchstart", "touchend", "keydown", "keypress", "keyup"]) {
      window.addEventListener(type, shield, true);
    }
    const font = "font:500 13px/1.4 system-ui,sans-serif;";
    const pill = "border-radius:999px;color:#fff;box-shadow:0 4px 16px rgb(0 0 0 / .25);" + font;

    part(document.createElement("div"), "frame", "position:fixed;inset:0;");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "24");
    svg.setAttribute("height", "24");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "M3 2l17 9-7.5 2L9 20.5z");
    path.setAttribute("fill", AGENT);
    path.setAttribute("stroke", "#fff");
    path.setAttribute("stroke-width", "1.5");
    path.setAttribute("stroke-linejoin", "round");
    svg.appendChild(path);
    part(svg, "cursor",
      "position:fixed;left:0;top:0;opacity:0;transition:transform .3s ease;" +
      "filter:drop-shadow(0 2px 3px rgb(0 0 0 / .35));" +
      "transform:translate(" + innerWidth / 2 + "px," + innerHeight / 2 + "px);");
    part(document.createElement("div"), "banner",
      "position:fixed;top:10px;left:50%;transform:translateX(-50%);max-width:80vw;padding:6px 14px;" +
      "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" + pill);

    const take = part(document.createElement("button"), "take",
      "position:fixed;right:16px;bottom:16px;padding:8px 14px;border:0;cursor:pointer;" +
      "pointer-events:auto;background:" + AGENT + ";" + pill);
    take.tabIndex = -1; // An agent pressing Tab and Enter must not end up taking control.
    take.textContent = "✋ Take control";

    const panel = part(document.createElement("div"), "panel",
      "position:fixed;left:50%;bottom:16px;transform:translateX(-50%);max-width:min(480px,90vw);" +
      "padding:14px 16px;border-radius:12px;background:#fff;color:#111;pointer-events:auto;" +
      "box-shadow:0 8px 32px rgb(0 0 0 / .3);border:2px solid " + USER + ";" + font);
    const message = document.createElement("div");
    message.dataset.part = "message";
    message.style.cssText = "margin-bottom:10px;white-space:pre-wrap;";
    panel.appendChild(message);
    const back = document.createElement("button");
    back.dataset.part = "back";
    back.textContent = "Hand back to agent ↩";
    back.style.cssText = "padding:8px 14px;border:0;cursor:pointer;background:" + USER + ";" + pill;
    panel.appendChild(back);

    part(document.createElement("div"), "usage",
      "position:fixed;left:16px;bottom:16px;padding:6px 12px;border-radius:8px;" +
      "background:rgb(17 17 17 / .85);color:#fff;font:500 12px/1.4 ui-monospace,monospace;" +
      "box-shadow:0 4px 16px rgb(0 0 0 / .25);");

    const press = (name) => {
      actions[name]();
      render();
    };
    // Each button asks for a popover that never opens. The browser itself picks the button that was
    // pressed, before any listener of the page can move it, and tells only our closed root.
    for (const name in actions) {
      const target = root.appendChild(document.createElement("div"));
      target.id = name;
      target.popover = "manual";
      target.addEventListener("beforetoggle", (event) => {
        event.preventDefault();
        press(name);
      });
      root.querySelector('[data-part="' + name + '"]').setAttribute("popovertarget", name);
    }
    // Chromium opens no popover for a click the page cancelled before the shield saw it.
    root.addEventListener("click", (event) => {
      event.stopImmediatePropagation();
      const button = event.target.closest("[popovertarget]");
      if (button) press(button.getAttribute("popovertarget"));
    }, true);
  }
  if (!host.isConnected) (document.body ?? document.documentElement).appendChild(host);
  const get = (name) => state.root.querySelector('[data-part="' + name + '"]');

  function render() {
    const user = state.owner === "user";
    get("frame").style.boxShadow = "inset 0 0 0 3px " + (user ? USER : AGENT);
    const banner = get("banner");
    banner.style.background = user ? USER : AGENT;
    banner.textContent = user
      ? "\u{1F464} You are in control · the agent is paused"
      : "\u{1F441} open-eyes · " + (Date.now() < state.trustedUntil ? "trusted page · " : "") + (space === "default" ? "" : space + " · ") + state.label;
    get("take").style.display = user || !buttons ? "none" : "";
    get("panel").style.display = user && buttons ? "" : "none";
    get("usage").style.display = state.usage && !user ? "" : "none";
    get("usage").textContent = state.usage ? "\u{1FA99} " + state.usage : "";
    get("message").textContent = state.message || "Do what you need, then hand control back to the agent.";
    if (user) {
      get("cursor").style.opacity = "0";
    }
  }

  switch (cmd.type) {
    case "hide":
      host.style.display = "none";
      return state.owner;
    case "handoff":
      setOwner("user", cmd.message);
      break;
    case "claim":
      if (state.owner == null) setOwner("user", cmd.message);
      break;
    case "usage":
      state.usage = cmd.text;
      break;
    case "idle":
      get("take").style.pointerEvents = "auto";
      break;
    case "action": {
      if (state.owner === "user") break;
      state.label = cmd.label;
      get("take").style.pointerEvents = cmd.busy ? "none" : "auto";
      if (cmd.x !== undefined) {
        const cursor = get("cursor");
        cursor.style.opacity = "1";
        cursor.style.transform = "translate(" + (cmd.x - 3) + "px," + (cmd.y - 2) + "px)";
      }
      break;
    }
  }
  host.style.display = "";
  render();
  return state.owner;
}`;

/**
 * `remembered`: who open-eyes last saw in control, used when a navigation reset the page.
 * `space`: shown on the banner unless it is the default one.
 */
export function overlayExpression(cmd: OverlayCommand, remembered?: Owner, space = "default", buttons = true, trust: Trust[] = []): string {
  return `(${OVERLAY})(${JSON.stringify(cmd)}, ${JSON.stringify(remembered ?? null)}, ${JSON.stringify(space)}, ${buttons}, ${JSON.stringify(trust)})`;
}

/** Reads the owner without drawing anything. The page can write sessionStorage, so it never says "agent" from there. */
export const OWNER_EXPRESSION = `${OVERLAY_STATE}?.owner ?? (() => {
  try { return sessionStorage.getItem(${JSON.stringify(OWNER_KEY)}) === "user" ? "user" : null; } catch { return null; }
})()`;
