import assert from "node:assert/strict";
import { test } from "node:test";
import { blockedReason, isRiskyClick, isTrusted, normalizeSite, parsePolicy, trustedOrigin, type Policy } from "../src/policy.ts";

const policy = (overrides: Partial<Policy>): Policy => ({ allow: [], block: [], confirm: "risky", trust: [], ...overrides });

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
  assert.deepEqual(parsePolicy({ allow: ["A.com"] }), { allow: ["a.com"], block: [], confirm: "risky", trust: [] });
  assert.throws(() => parsePolicy({ allow: ["bad site"] }), /not a site name/);
  assert.throws(() => parsePolicy({ block: "x" }), /"block" is not a list of sites/);
  assert.throws(() => parsePolicy({ confirm: "allways" }), /"confirm" is not one of/);
  for (const raw of [null, [], "x"]) assert.throws(() => parsePolicy(raw), /not a JSON object/);
  for (const raw of [{ block: null }, { allow: [true] }]) assert.throws(() => parsePolicy(raw), /not a list of sites/);
});

test("only addresses on this computer or a private network can be trusted, as their origin", () => {
  for (const host of ["localhost", "app.localhost", "miapp.test", "127.0.0.1", "[::1]", "10.0.0.1", "172.16.0.1", "172.31.255.1", "192.168.1.5"]) {
    for (const origin of [`http://${host}`, `https://${host}`, `http://${host}:3000`, `https://${host}:8443`]) {
      assert.equal(trustedOrigin(`${origin}/path?q=1#h`), origin);
    }
  }
  const refused = ["localhost.example.com", "test.example.com", "192.168.1.5.example.com", "10.example.com", "172.15.0.1", "172.32.0.1", "8.8.8.8", "example.com"];
  for (const bad of [...refused.flatMap((host) => [`http://${host}`, `https://${host}:3000`]), "file:///tmp/a.html", "localhost", "localhost:3000", "127.0.0.1:3000", ""]) {
    assert.throws(() => trustedOrigin(bad), bad);
  }
});

test("trust covers one exact origin, until it expires, and never a blocked site", () => {
  const now = Date.parse("2030-01-01T12:00:00Z");
  const trust = [{ origin: "http://localhost:3000", until: "2030-01-01T13:00:00.000Z" }];
  const p = policy({ trust });
  assert.ok(isTrusted(p, "http://localhost:3000", now));
  for (const origin of ["http://localhost:3001", "http://localhost", "https://localhost:3000", "http://127.0.0.1:3000", "http://app.localhost:3000", "null", undefined]) {
    assert.ok(!isTrusted(p, origin, now), String(origin));
  }
  assert.ok(!isTrusted(p, "http://localhost:3000", Date.parse("2030-01-01T13:00:01Z")), "expired");
  assert.ok(isTrusted(p, "http://localhost:3000"), "without a time given, it is now");
  assert.ok(!isTrusted(policy({ trust, block: ["localhost"] }), "http://localhost:3000", now), "blocked");
  assert.ok(!isTrusted(policy({ trust, allow: ["example.com"] }), "http://localhost:3000", now), "not in the allow list");
});

test("a trust entry that is not a development origin with a date damages the policy", () => {
  const until = "2030-01-01T00:00:00.000Z";
  assert.deepEqual(parsePolicy({}).trust, []);
  assert.deepEqual(parsePolicy({ trust: [{ origin: "http://localhost:3000", until }] }).trust, [{ origin: "http://localhost:3000", until }]);
  for (const trust of [
    [{ origin: "https://example.com", until }],
    [{ origin: "http://8.8.8.8", until }],
    [{ origin: "http://localhost:3000" }],
    [{ origin: "http://localhost:3000", until: "tomorrow" }],
    [{ origin: "http://localhost:3000", until: "2030-99-99" }],
    [{ origin: "http://localhost:3000", until: 4102444800000 }],
    [{ until }],
    [null],
    "http://localhost:3000",
  ]) {
    assert.throws(() => parsePolicy({ trust }), /trust|development address|full address/, JSON.stringify(trust));
  }
});

test("risky clicks are buttons and links that spend, send, delete or publish", () => {
  for (const label of ['button "Buy now"', 'button "Send"', 'menuitem "Delete repository"', 'button "Pagar"', 'button "Place order"', 'link "Delete"', 'link "Comprar ahora"', 'image "Delete"']) {
    assert.ok(isRiskyClick(label), label);
  }
  for (const label of ['button "Search"', 'link "About"', 'button "Posts"', 'checkbox "Accept terms"', 'button "Next"']) {
    assert.ok(!isRiskyClick(label), label);
  }
});
