import assert from "node:assert/strict";
import { test } from "node:test";
import { blockedReason, isRiskyClick, normalizeSite, parsePolicy, type Policy } from "../src/policy.ts";

const policy = (overrides: Partial<Policy>): Policy => ({ allow: [], block: [], confirm: "risky", ...overrides });

test("normalizes site names", () => {
  assert.equal(normalizeSite("GitHub.com"), "github.com");
  assert.equal(normalizeSite("*.example.org"), "example.org");
  assert.equal(normalizeSite("https://mail.google.com/inbox"), "mail.google.com");
  for (const bad of ["", "exa mple.com", "javascript:alert(1)", "*"]) assert.throws(() => normalizeSite(bad));
});

test("with no lists, everything is allowed", () => {
  assert.equal(blockedReason(policy({}), "https://example.com/a"), undefined);
  assert.equal(blockedReason(policy({}), "file:///tmp/a.html"), undefined);
  // The browser's own pages, with or without an allow list.
  for (const url of ["chrome://password-manager/passwords", "chrome://settings", "chrome-extension://abc/popup.html", "devtools://devtools/x", "edge://settings", "brave://settings"]) {
    assert.match(blockedReason(policy({}), url)!, /the browser's own/, url);
  }
});

test("blocked sites and their subdomains are refused, even if allowed", () => {
  const p = policy({ allow: ["example.com"], block: ["evil.example.com", "bank.com"] });
  assert.match(blockedReason(p, "https://evil.example.com/")!, /blocked/);
  assert.match(blockedReason(p, "https://login.bank.com/")!, /blocked/);
  assert.equal(blockedReason(p, "https://shop.example.com/"), undefined);
});

test("an allow list refuses everything else, except about:blank", () => {
  const p = policy({ allow: ["github.com"] });
  assert.equal(blockedReason(p, "https://github.com/x"), undefined);
  assert.equal(blockedReason(p, "https://gist.github.com/x"), undefined);
  assert.match(blockedReason(p, "https://notgithub.com/")!, /not in your open-eyes allow list/);
  assert.match(blockedReason(p, "https://github.com.evil.io/")!, /not in your open-eyes allow list/);
  assert.match(blockedReason(p, "file:///tmp/a.html")!, /this file: page/);
  assert.match(blockedReason(p, "data:text/html,hi")!, /not in your open-eyes allow list/);
  assert.equal(blockedReason(p, "about:blank"), undefined);
});

test("a blocked site stays blocked however its address is written", () => {
  const p = policy({ block: ["bank.com"] });
  for (const url of ["https://bank.com./", "view-source:https://bank.com/", "blob:https://bank.com/1", "view-source:view-\tsource:https://bank.com/", "view-source:chrome://settings"]) {
    assert.ok(blockedReason(p, url), url);
  }
  assert.ok(blockedReason(policy({ allow: ["github.com"] }), "view-source:https://github.com/"), "an allow list still covers only plain pages");
  assert.equal(blockedReason(policy({}), "blob:null/550e8400-e29b-41d4-a716-446655440000"), undefined);
});

test("a policy with a bad entry is refused, not read as allowing everything", () => {
  assert.deepEqual(parsePolicy({ allow: ["A.com"] }), { allow: ["a.com"], block: [], confirm: "risky" });
  assert.throws(() => parsePolicy({ allow: ["bad site"] }), /not a site name/);
  assert.throws(() => parsePolicy({ block: "x" }), /"block" is not a list of sites/);
  assert.throws(() => parsePolicy({ confirm: "allways" }), /"confirm" is not one of/);
  for (const raw of [null, [], "x"]) assert.throws(() => parsePolicy(raw), /not a JSON object/);
  for (const raw of [{ block: null }, { allow: [true] }]) assert.throws(() => parsePolicy(raw), /not a list of sites/);
});

test("risky clicks are buttons and links that spend, send, delete or publish", () => {
  for (const label of ['button "Buy now"', 'button "Send"', 'menuitem "Delete repository"', 'button "Pagar"', 'button "Place order"', 'link "Delete"', 'link "Comprar ahora"', 'image "Delete"']) {
    assert.ok(isRiskyClick(label), label);
  }
  for (const label of ['button "Search"', 'link "About"', 'button "Posts"', 'checkbox "Accept terms"', 'button "Next"']) {
    assert.ok(!isRiskyClick(label), label);
  }
});
