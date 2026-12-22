
export type OverlayAction = { label: string; x?: number; y?: number };

/** Who drives the agent window. null: unknown, e.g. a navigation wiped the page state. */
export type Owner = "agent" | "user" | null;

export type OverlayCommand =
  | ({ type: "action"; busy?: boolean } & OverlayAction)
  | { type: "idle"; id?: string } // The action ended: drop its question `id` and re-enable the overlay buttons.
  | { type: "show" }
  | { type: "hide" }
  | { type: "handoff"; message?: string } // Give control to the user.
  | { type: "claim"; message?: string } // Keep the user in control if a navigation forgot it.
  | { type: "confirm"; id: string; message: string } // Ask the user to allow a risky action.
  | { type: "usage"; text: string | null }; // Token counter; null hides it.

const OWNER_KEY = "open-eyes:owner";
const MESSAGE_KEY = "open-eyes:message";

/** The isolated world the overlay runs in: page scripts cannot see or change its state. */
export const OVERLAY_WORLD = "open-eyes";

/** A symbol key, because the page's elements can take string keys on window, even in the isolated world. */
export const OVERLAY_STATE = 'window[Symbol.for("open-eyes")]';

// Runs in the page's open-eyes world (see OVERLAY_WORLD) and returns the current owner. The
// world shares the DOM with the page but not its JavaScript, so the page cannot read or set
// who is in control or answer a confirmation, and the panel's shadow root is closed, so the
// page cannot reach or press its buttons either. Built with DOM/CSSOM calls only (no innerHTML or
// <style>) so it survives strict CSP and Trusted Types. It is aria-hidden, so snapshots never
// see it, and pointer-events:none except on its buttons, which are disabled while the agent
// clicks so synthetic clicks pass straight through. Only pressing its buttons changes
// ownership. A navigation starts a new world, so "the user is in control" is also kept in
// sessionStorage and in open-eyes' own state (`remembered`): either one keeps the user in
// control, so a page clearing sessionStorage cannot hand control back to the agent.
const OVERLAY = String.raw`(cmd, remembered, space, buttons) => {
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
    confirm: null,
    decisions: {},
    usage: null,
  });
  if (!buttons && remembered) state.owner = remembered;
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
      allow: () => decide("allow"),
      deny: () => decide("deny"),
    };
    const decide = (decision) => {
      if (!state.confirm) return;
      state.decisions[state.confirm.id] = decision;
      state.confirm = null;
    };
    // Input on the overlay must never reach the page: sites close menus and search boxes on
    // a click "outside" them, and a pressed button takes keyboard focus, either of which
    // would undo what the agent was doing (an approved Enter would go nowhere). The shield
    // runs before the page's own document listeners and stops the event. The browser still
    // presses the button (see popovertarget below).
    let held = null;
    const shield = (event) => {
      const ours = event.composedPath().includes(host);
      // A key pressed on a button stays ours until released, though the answer already gave the focus back.
      if (event.type === "keydown" && !event.repeat) held = ours ? event.key : null;
      // Chromium lets a dialog refuse only the first Escape, unless the key itself is cancelled.
      const escape = event.key === "Escape" && ask.matches(":modal");
      if (!ours && !escape && !(held && event.key === held)) return;
      if (ours && event.type === "click" && event.isTrusted && event.defaultPrevented) return; // For the listener on root.
      event.stopImmediatePropagation();
      if (event.type === "mousedown" || event.type === "pointerdown" || escape || !ours) event.preventDefault(); // Keep focus.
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

    const ask = part(document.createElement("dialog"), "ask",
      "position:fixed;inset:auto auto 16px 50%;margin:0;transform:translateX(-50%);max-width:min(480px,90vw);" +
      "padding:14px 16px;border-radius:12px;background:#fff;color:#111;pointer-events:auto;" +
      "box-shadow:0 8px 32px rgb(0 0 0 / .3);border:2px solid " + AGENT + ";" + font);
    ask.tabIndex = -1;
    const question = document.createElement("div");
    question.dataset.part = "question";
    question.style.cssText = "margin-bottom:10px;white-space:pre-wrap;";
    ask.appendChild(question);
    const choice = (name, label, color) => {
      const button = document.createElement("button");
      button.dataset.part = name;
      button.textContent = label;
      button.style.cssText = "margin-right:8px;padding:8px 14px;border:0;cursor:pointer;background:" + color + ";" + pill;
      ask.appendChild(button);
    };
    choice("deny", "Deny", "#dc2626"); // First, so a Tab meant for the page does not lead to Allow.
    choice("allow", "Allow", USER);

    part(document.createElement("div"), "usage",
      "position:fixed;left:16px;bottom:16px;padding:6px 12px;border-radius:8px;" +
      "background:rgb(17 17 17 / .85);color:#fff;font:500 12px/1.4 ui-monospace,monospace;" +
      "box-shadow:0 4px 16px rgb(0 0 0 / .25);");

    const press = (name) => {
      // The page may have put Allow where the user was about to press something else.
      if (name === "allow" && (JSON.stringify(ask.getBoundingClientRect()) !== state.place || performance.now() - state.moved < 500)) return;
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
      : "\u{1F441} open-eyes · " + (space === "default" ? "" : space + " · ") + state.label;
    const asking = !user && state.confirm;
    get("take").style.display = user || asking || !buttons ? "none" : "";
    get("panel").style.display = user && buttons ? "" : "none";
    const ask = get("ask");
    ask.style.display = asking ? "block" : "none";
    // Panels come first: the counter must never cover Allow, Deny or Hand back.
    get("usage").style.display = state.usage && !asking && !user ? "" : "none";
    get("usage").textContent = state.usage ? "\u{1FA99} " + state.usage : "";
    if (asking) {
      get("question").textContent = "\u26A0\uFE0F The agent wants to " + state.confirm.message + ". Allow it?";
      const { x, y, width, height } = ask.getBoundingClientRect();
      const onTop = () => [8, width / 2, width - 8].every((dx) => [8, height / 2, height - 8].every((dy) =>
        (document.elementFromPoint(x + dx, y + dy) ?? host) === host)); // null: outside the window.
      // Chromium closes a page's popover on a click outside it, unless ours was opened from inside it.
      if (!onTop() || (document.querySelector(":popover-open") && !host.matches(":popover-open"))) {
        host.popover = "auto";
        host.hidePopover();
        host.showPopover({ source: [...document.querySelectorAll(":popover-open")].findLast((el) => el.popover !== "manual") });
      }
      // Only a modal of our own gets above a page's modal, which makes the rest of the document inert.
      if (!onTop()) {
        ask.close();
        const focused = document.activeElement;
        if (focused !== host && focused !== document.body) state.focused = focused;
        ask.showModal();
        ask.focus(); // Not on a button: a key already being typed must not answer.
      }
      const place = JSON.stringify(ask.getBoundingClientRect());
      if (place !== state.place) state.moved = state.place && performance.now();
      state.place = place;
    } else {
      host.popover = null;
      ask.close();
      // Chromium gives it back only from a modal, and not when the page took the dialog out of the document.
      if ([document.body, host].includes(document.activeElement)) state.focused?.focus({ preventScroll: true });
      state.focused = null;
    }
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
    case "confirm":
      if (cmd.id in state.decisions || (state.confirm && state.confirm.id !== cmd.id)) break;
      // New buttons for each question: a page's modal gives the focus back to the one that had it before.
      if (!state.confirm) {
        for (const button of get("ask").querySelectorAll("button")) button.replaceWith(button.cloneNode(true));
        state.place = state.moved = undefined;
        let focused = document.activeElement;
        while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
        state.focused = focused === host || focused === document.body ? null : focused;
      }
      state.confirm = { id: cmd.id, message: cmd.message };
      // A killed command cannot send "idle", so its question expires.
      clearTimeout(state.expiry);
      state.expiry = setTimeout(() => {
        if (state.confirm?.id !== cmd.id) return;
        state.confirm = null;
        get("take").style.pointerEvents = "auto";
        render();
      }, 3000);
      break;
    case "usage":
      state.usage = cmd.text;
      break;
    case "idle":
      if (state.confirm && state.confirm.id !== cmd.id) break;
      state.confirm = null;
      get("take").style.pointerEvents = "auto";
      break;
    case "action": {
      if (state.owner === "user" || state.confirm) break;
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
export function overlayExpression(cmd: OverlayCommand, remembered?: Owner, space = "default", buttons = true): string {
  return `(${OVERLAY})(${JSON.stringify(cmd)}, ${JSON.stringify(remembered ?? null)}, ${JSON.stringify(space)}, ${buttons})`;
}

/** The user's answer to confirmation `id`: "allow", "deny", "busy" while another question waits, or null while undecided. */
export function decisionExpression(id: string): string {
  const key = JSON.stringify(id);
  return `${OVERLAY_STATE}?.decisions[${key}] ?? (${OVERLAY_STATE}?.confirm && ${OVERLAY_STATE}.confirm.id !== ${key} ? "busy" : null)`;
}

/** Whether a question waits for the user's answer. */
export const ASKING_EXPRESSION = `!!${OVERLAY_STATE}?.confirm`;

/** Whether that question has the keyboard focus or makes the page inert, so a snapshot would show it instead of the page. */
export const ASKING_OVER_PAGE_EXPRESSION = `${ASKING_EXPRESSION} && (document.activeElement === ${OVERLAY_STATE}.host || !!${OVERLAY_STATE}.root.querySelector('[data-part="ask"]').open)`;

/** Whether nothing of the page has the focus, as after a question the overlay could not give it back from. */
export const FOCUS_LOST_EXPRESSION = `[document.body, ${OVERLAY_STATE}?.host].includes(document.activeElement)`;

/** Reads the owner without drawing anything. The page can write sessionStorage, so it never says "agent" from there. */
export const OWNER_EXPRESSION = `${OVERLAY_STATE}?.owner ?? (() => {
  try { return sessionStorage.getItem(${JSON.stringify(OWNER_KEY)}) === "user" ? "user" : null; } catch { return null; }
})()`;
