# Security Policy

open-eyes drives a real browser that may hold your logged-in sessions, so we take
security reports seriously.

## Reporting a vulnerability

Please **do not open a public issue**. Report it privately through
[GitHub private vulnerability reporting](https://github.com/SchlaftGut0-1/open-eyes/security/advisories/new).

Include what you found, how to reproduce it, and the impact you expect. We aim to
acknowledge reports within 7 days and will keep you updated until a fix ships.

## Supported versions

open-eyes is pre-1.0. Only the latest release on `main` receives security fixes.

## Verifying a release

Releases are built by this repository's Release workflow and carry signed provenance.
Check the copy on npm with:

```bash
gh attestation verify "$(npm pack open-eyes --silent)" -R SchlaftGut0-1/open-eyes
```

In a project that depends on open-eyes, `npm audit signatures` also checks npm's
signatures.

## Scope notes

- The site policy, confirmations and audit log (`open-eyes policy`, `open-eyes log`)
  protect against pages steering the agent. They are not a sandbox: an agent that is
  itself compromised can edit the policy file. Reports of ways for a *page* to bypass
  them are in scope.
- The checks that decide whether an action is risky read the page, so a page could fool
  them. They protect against an agent steered into an action, not against a hostile page,
  which can already press its own buttons and send its own forms.
- The browser draws the approval question itself, over the tab, so a page cannot draw over it, move it
  or answer it. A popup window can still sit on top of it, as on any window: read the whole question.
  The title of that dialog and the way it looks are the browser's, and a page can open a
  dialog that says the same; answering that one allows nothing.
- `open-eyes policy trust` turns the questions off for one development origin until it expires.
  The address is all that is checked: on a local network another machine can answer at a private
  address or a `.test` name, and on this computer another program can take the port. Where a form
  or link goes is read before the action; a redirect by the trusted server, or a request its
  scripts send, is not checked. A risky dialog of the page is accepted by trust only when it opens
  while an action of the agent runs; one that you open during that time counts as the agent's.
- `open-eyes eval` runs JavaScript the agent wrote, which can press buttons on the page. It
  asks for approval only with `open-eyes policy confirm always`.
- open-eyes connects to the browser's remote debugging port on `127.0.0.1`. Anything
  that can reach that port can control the browser; do not expose it to a network.
- The Chrome extension reads open-eyes' audit log and token totals through a native
  messaging host that only the extension's ID may start. The host never runs commands, and
  it closes on a request larger than the panel sends.
- Scripts passed to `open-eyes run` execute with your user's permissions, the same as
  any command your agent runs in a terminal.
