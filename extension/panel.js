const $ = (id) => document.getElementById(id);
const number = new Intl.NumberFormat();
let port;
let shown = "";

function status(text, live = false) {
  $("status").textContent = text;
  $("status").className = live ? "live" : "";
}

function item(entry) {
  const li = document.createElement("li");
  li.className = entry.outcome;
  const when = document.createElement("span");
  when.className = "when";
  when.textContent = new Date(entry.time).toLocaleTimeString();
  const what = document.createElement("span");
  what.className = "what";
  what.textContent = entry.action;
  li.append(when, what, ` ${entry.target ?? ""}`);
  if (entry.outcome !== "ok") {
    const outcome = document.createElement("span");
    outcome.className = "outcome";
    outcome.textContent = entry.outcome;
    li.append(outcome);
  }
  if (entry.detail) {
    const detail = document.createElement("span");
    detail.className = "detail";
    detail.textContent = entry.detail;
    li.append(detail);
  }
  return li;
}

function render(reply) {
  if (reply.browser) status(`Browser for the agent: ${reply.browser}`, true);
  else status("No browser for the agent found");
  $("actions").textContent = number.format(reply.actions);
  $("tokens").textContent = number.format(reply.tokens);
  const entries = JSON.stringify(reply.entries);
  if (entries !== shown) $("log").replaceChildren(...reply.entries.toReversed().map(item)); // Keeps a selection while nothing changed.
  shown = entries;
  const note = reply.error ?? "Nothing yet. Actions show up here as the agent works.";
  if ($("empty").textContent !== note) $("empty").textContent = note;
  $("empty").hidden = reply.entries.length > 0 && !reply.error;
}

function connect() {
  port = chrome.runtime.connectNative("com.openeyes.panel");
  port.onMessage.addListener(render);
  port.onDisconnect.addListener(() => {
    status('The open-eyes helper is not installed or stopped: run "open-eyes extension install"');
    $("actions").textContent = $("tokens").textContent = "–";
    $("log").replaceChildren();
    shown = "";
    port = undefined;
    setTimeout(connect, 3000);
  });
}

connect();
setInterval(() => port?.postMessage({ want: "activity" }), 1000);
port?.postMessage({ want: "activity" });
