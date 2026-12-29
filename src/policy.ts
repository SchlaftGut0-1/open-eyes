import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { writeWhole } from "./state.ts";

// Guardrails against prompt injection: pages can hide instructions that steer the agent.
// They limit where the agent may go and make it ask the user before risky actions. They
// do not stop an agent that is itself compromised, which has a shell and could edit this
// file; the skill tells agents never to loosen the policy unless the user asks.

export type ConfirmMode = "risky" | "always" | "never";
export const CONFIRM_MODES: ConfirmMode[] = ["risky", "always", "never"];

export type Trust = { origin: string; until: string };

export type Policy = {
  /** When not empty, only these sites (and their subdomains) are allowed. */
  allow: string[];
  /** Never allowed, even when also in `allow`. */
  block: string[];
  /** Which actions wait for the user's on-screen approval. */
  confirm: ConfirmMode;
  trust: Trust[];
};

export const policyFile = join(
  process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"),
  "open-eyes",
  "policy.json",
);

/** Something the policy or the user did not allow; never retried by the agent. */
export class PolicyError extends Error {
  readonly outcome: "blocked" | "denied";

  constructor(outcome: "blocked" | "denied", message: string) {
    super(message);
    this.outcome = outcome;
  }
}

/** Accepts "example.com", "*.example.com" or a URL, and returns "example.com". */
export function normalizeSite(input: string): string {
  const raw = input.trim().toLowerCase();
  const host = raw.includes("://") ? (URL.parse(raw)?.hostname ?? "") : raw.replace(/^\*\./, "").split("/")[0];
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host)) throw new Error(`"${input}" is not a site name like example.com`);
  return host;
}

const DEV_HOST = /^(([\w-]+\.)*localhost|([\w-]+\.)+test|127\.0\.0\.1|\[::1\]|10(\.\d+){3}|172\.(1[6-9]|2\d|3[01])(\.\d+){2}|192\.168(\.\d+){2})$/;

export function trustedOrigin(input: string): string {
  const url = URL.parse(input);
  if (!url || !/^https?:$/.test(url.protocol)) throw new Error(`"${input}" is not a full address like http://localhost:3000`);
  if (!DEV_HOST.test(url.hostname)) {
    throw new Error(`"${input}" is not a development address; only localhost, *.localhost, *.test, 127.0.0.1, [::1] and private IPv4 addresses (10.x, 172.16-31.x, 192.168.x) can be trusted`);
  }
  return url.origin;
}

function parseTrust(value: unknown): Trust[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('"trust" is not a list of origins');
  return value.map((entry: Partial<Trust> | null) => {
    if (typeof entry?.origin !== "string") throw new Error('"trust" has an entry without an origin');
    const { origin, until } = entry;
    if (typeof until !== "string" || !/^\d{4}-\d\d-\d\d/.test(until) || Number.isNaN(Date.parse(until))) {
      throw new Error(`"trust" has no valid "until" date for ${origin}`);
    }
    return { origin: trustedOrigin(origin), until };
  });
}

export function parsePolicy(raw: unknown): Policy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("it is not a JSON object");
  const saved = raw as Record<string, unknown>;
  const sites = (name: "allow" | "block"): string[] => {
    const value = saved[name] === undefined ? [] : saved[name];
    if (!Array.isArray(value) || value.some((site) => typeof site !== "string")) throw new Error(`"${name}" is not a list of sites`);
    return value.map(normalizeSite);
  };
  const confirm = (saved.confirm === undefined ? "risky" : saved.confirm) as ConfirmMode;
  if (!CONFIRM_MODES.includes(confirm)) throw new Error(`"confirm" is not one of ${CONFIRM_MODES.join(", ")}`);
  return {
    allow: sites("allow"),
    block: sites("block"),
    confirm,
    trust: parseTrust(saved.trust),
  };
}

export function loadPolicy(): Policy {
  let policy: Policy;
  try {
    policy = parsePolicy(JSON.parse(readFileSync(policyFile, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(`your open-eyes policy cannot be read, so nothing is allowed: ${(error as Error).message}. Ask the user to fix ${policyFile}; without that file, every site is allowed`);
    }
    policy = parsePolicy({});
  }
  const override = process.env.OPEN_EYES_CONFIRM as ConfirmMode | undefined;
  if (override && CONFIRM_MODES.includes(override)) policy.confirm = override;
  return policy;
}

export function savePolicy(policy: Policy): void {
  mkdirSync(dirname(policyFile), { recursive: true, mode: 0o700 });
  writeWhole(policyFile, () => policy);
}

// The browser's own pages: a page's hidden instructions must never steer the agent there.
const INTERNAL = new Set(["chrome:", "chrome-extension:", "chrome-untrusted:", "devtools:", "edge:", "brave:"]);

const covers = (site: string, host: string) => host === site || host.endsWith(`.${site}`);

/** Why the policy does not let the agent use `url`, or undefined when it does. */
export function blockedReason(policy: Policy, url: string): string | undefined {
  const parsed = URL.parse(url);
  if (!parsed) return `"${url}" is not a valid URL`;
  const inner = /^(?:view-source|blob|filesystem):(.+)/.exec(parsed.href)?.[1];
  const innerReason = inner && URL.parse(inner) && blockedReason(policy, inner);
  if (innerReason) return innerReason;
  if (parsed.href === "about:blank") return undefined;
  if (INTERNAL.has(parsed.protocol)) return `${parsed.protocol} pages are the browser's own (settings, saved passwords, extensions); open-eyes never opens them`;
  const host = parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.hostname.replace(/\.$/, "") : undefined;
  if (host && policy.block.some((site) => covers(site, host))) return `${host} is blocked by your open-eyes policy`;
  if (policy.allow.length && !(host && policy.allow.some((site) => covers(site, host)))) {
    return `${host ?? `this ${parsed.protocol} page`} is not in your open-eyes allow list`;
  }
  return undefined;
}

export function isTrusted(policy: Policy, origin: string | undefined, now = Date.now()): boolean {
  return origin !== undefined && policy.trust.some((entry) => entry.origin === origin && now < Date.parse(entry.until)) && !blockedReason(policy, origin);
}

// Buttons whose effect is hard to undo: spending money, sending, deleting, publishing.
const RISKY_WORDS =
  /\b(buy|pay|purchase|checkout|check out|order|send|submit|delete|remove|transfer|confirm|publish|post|sign|subscribe|unsubscribe|donate|book|reserve|comprar|pagar|enviar|eliminar|borrar|transferir|confirmar|publicar|suscribir|reservar|firmar)\b/i;

/**
 * Whether clicking the element with this snapshot label (`button "Buy now"`) is risky.
 * Links count too: shops and apps style them as buttons ("Buy now", "Delete account").
 */
export function isRiskyClick(label: string): boolean {
  const [role, ...name] = label.split(" ");
  return ["button", "menuitem", "link", "image"].includes(role) && hasRiskyWords(name.join(" "));
}

/** Whether `text` speaks of spending, sending, deleting or publishing. */
export const hasRiskyWords = (text: string): boolean => RISKY_WORDS.test(text);
