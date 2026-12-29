# open-eyes

[![CI](https://github.com/SchlaftGut0-1/open-eyes/actions/workflows/ci.yml/badge.svg)](https://github.com/SchlaftGut0-1/open-eyes/actions/workflows/ci.yml)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/15839/badge)](https://www.bestpractices.dev/projects/15839)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/SchlaftGut0-1/open-eyes/badge)](https://scorecard.dev/viewer/?uri=github.com/SchlaftGut0-1/open-eyes)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Give your AI agents eyes. `open-eyes` lets Claude Code, Codex, Cursor, opencode, or any
agent with a terminal see and drive a **real, visible browser**, and lets **you watch
what it is doing** as it happens.

<img src="site/demo.gif" width="1000" alt="An agent searches a book shop and adds a book to the cart. The user takes control, writes a gift note and hands control back. The agent asks before placing the order, and the user presses Allow.">

**Site:** https://schlaftgut0-1.github.io/open-eyes/ · [Benchmarks](https://schlaftgut0-1.github.io/open-eyes/benchmarks.html)

- **Your browser, no fork.** Works with stock Chromium, Chrome, Brave, or Edge over the
  Chrome DevTools Protocol. Use a dedicated profile (`launch`) or your everyday browser
  with all your logins (`connect`).
- **You can see the agent.** It works in its own window with a live overlay: a cursor
  that moves to each target, a colored frame that shows who is in control, and a banner
  describing the step.
- **Take control any time.** Press **Take control** in the agent's window to pause it,
  do what you need, and hand it back. In open-eyes Browser the buttons are in the
  **Agent** side panel, which also lists the agent's steps. While you are in control there, the
  agent's overlay goes away and the agent cannot run any script in that tab; it can only
  read it. Agents can also ask for help with
  `open-eyes handoff "Please log in"` and wait for you.
- **Guardrails against prompt injection.** Allow and block lists keep the agent on the
  sites you choose; risky actions (paying, sending, deleting, submitting, typing a
  password) wait for your **OK** on screen; every action is logged.
- **Cheap eyes.** `snapshot` shows what is on screen as compact text with stable `@N`
  refs, plus an outline of the rest, so the model reads structure instead of burning
  tokens on screenshots. Every action reports only what it changed, and `--find`,
  `--scope` and `--diff` show just the part that matters. On a Wikipedia article the
  default snapshot is about 1,000 tokens, less than a screenshot. Screenshots are there
  when visuals matter.
- **One call, many steps.** Agents can write a short script (`open-eyes run`) instead of
  a slow command-by-command loop.
- **Linux first**, fully open source (MIT).

## Install

You need Node.js 22 or newer and Chromium, Chrome, Brave or Edge:

```bash
npm install -g open-eyes
```

To check the latest [release](https://github.com/SchlaftGut0-1/open-eyes/releases) before
installing it, in an empty folder:

```bash
gh release download -R SchlaftGut0-1/open-eyes -p '*.tgz*'
sha256sum -c open-eyes-*.sha256
gh attestation verify open-eyes-*.tgz -R SchlaftGut0-1/open-eyes
npm install -g ./open-eyes-*.tgz
```

To use it from an agent, copy the skill into your agent's skills directory (for Claude
Code: `~/.claude/skills/open-eyes`):

```bash
cp -r "$(npm root -g)/open-eyes/skills/open-eyes" ~/.claude/skills/
```

## Quick start

```bash
open-eyes launch      # visible browser with its own open-eyes profile
open-eyes open news.ycombinator.com
open-eyes snapshot
open-eyes click @12
```

To work on open-eyes itself, build it from a clone instead: `npm install`,
`npm run build`, then `npm link` puts your build on your PATH.

## Use your everyday browser

Chrome 144+ (and Chromium, Brave, Edge) can let tools connect to the browser you already
use:

1. Open `chrome://inspect/#remote-debugging` and turn remote debugging on.
2. Run `open-eyes connect` and approve the prompt in your browser.

Chrome asks for approval on every new connection, so open-eyes keeps a single approved
connection in a small background daemon and routes commands through a private local
socket (readable only by your user). The agent works in its own window; your tabs are
left alone. `open-eyes disconnect` closes that window and stops the daemon.

## See the agent in a side panel

A Chrome extension shows what the agent did next to the page, in Chrome, Chromium, Brave or
Edge: each action with its time, errors, blocked sites and denials marked, and the tokens
spent, and the browser open-eyes would drive. It reads open-eyes' own logs and never runs
commands.

1. Run `open-eyes extension install`. It lets the extension read open-eyes' activity and
   prints the folder the extension is in.
2. Open `chrome://extensions`, turn on Developer mode, choose Load unpacked and pick that
   folder.
3. Click the open-eyes eye in the toolbar to open the panel.

`open-eyes launch` does this by itself when it opens Chromium: click the eye. Google Chrome
does not let a command load an extension, so there load it as above.
`open-eyes extension uninstall` removes what install added. Linux and macOS for now.

## open-eyes Browser (in progress)

Our own browser, built on Chromium in `packages/browser`: Chromium with
ungoogled-chromium's patches and our own on top. It is named open-eyes Browser, keeps its
profile in `~/.config/open-eyes-browser` apart from Chromium's, and Google sign-in works in
it. For now it is built from source on Linux; see `packages/browser/README.md`.

## Local model (optional)

`open-eyes do "<goal>"` hands a routine task to a small model running on your computer.
It reads the page and acts in the agent window, and your agent pays only for the goal
and a short report, about 30 tokens instead of the ~1,600 it would read doing the steps
itself.

```bash
open-eyes model install        # shows what it downloads and asks first
open-eyes open example.com/signup
open-eyes do "Sign up as Ana and accept the terms"
```

```
done: Hello, Ana (accepted)
actions:
  fill @1 "Ana" → filled textbox "Name"
  click @2 → clicked checkbox "Accept terms"
  click @4 → clicked button "Send"
page: https://example.com/signup
```

`open-eyes model install` downloads our navigator model,
[open-eyes navigator v1](https://huggingface.co/SchlaftGut/open-eyes-navigator) (2.2 GB,
Apache 2.0, fits on a 4 GB GPU): Gemma 4 E2B fine-tuned on open-eyes sessions, which passed
91.1% of held-out tasks against 84.4% for Gemma 4 E2B itself. It also downloads llama.cpp's
server (about 35 MB) into
`~/.local/share/open-eyes/models`, verifying both against pinned checksums. An interrupted
download resumes. `do` starts the server for each run, on your dedicated GPU, and stops it
afterwards. `open-eyes model` shows what is installed and tells you when a better model is
available, and `open-eyes model remove` deletes it all. Nothing is downloaded until you
agree.

To use your own server instead, set `OPEN_EYES_MODEL_URL` to any OpenAI-compatible
endpoint, such as llama.cpp's `llama-server` at `http://127.0.0.1:8080/v1` or Ollama at
`http://127.0.0.1:11434/v1` with `OPEN_EYES_MODEL` set to the model's name. It takes
precedence over the downloaded model.

The model can read, click, type, choose, scroll and hover, never run JavaScript, upload
files or open other sites, and every action goes through the policy, approvals and audit
log below. If you deny an action or take control, it stops. Small models can be wrong
about their own success, so the report lists every action: check the result before
relying on it.

### Training traces

To help train a better local model, you can record sessions as examples. Nothing is
recorded unless you start it, and traces never leave your computer:

```bash
open-eyes trace start "Find the year Chromium was first released"
# ...you or your agent work with open-eyes as usual...
open-eyes trace stop done "2008"        # or: trace stop failed "why"
open-eyes trace                         # list; trace show <id> to review one
open-eyes trace export traces.jsonl     # chat/tool-call JSONL for fine-tuning
open-eyes trace delete --all
```

A trace holds the goal, each command and what it printed, which includes page content
and full URLs (the model learns from them), so review it before sharing it with anyone. Text typed into password fields and the
contents of uploaded files are never stored, nor anything printed after a password was
typed (it could come back in a URL), and a trace that typed a password is left out of the
export. The export uses the exact prompt and tools of `open-eyes do`, so a
model trained on it sees the same format it works with. Commands the local model cannot
run (`eval`, `run`, `upload`, `open` after the first snapshot) also leave a trace out.

## Safety

Web pages can hide instructions meant to hijack an agent, and there is no complete fix
for that. open-eyes limits the damage:

```bash
open-eyes policy allow github.com docs.python.org   # only these sites (and subdomains)
open-eyes policy block mybank.com                   # never these, even if allowed
open-eyes policy confirm risky                      # default: ask before risky actions
open-eyes policy trust http://localhost:3000        # your app in development: do not ask on it
open-eyes log                                       # what the agent did
```

- The agent cannot open, read or act on a site outside the policy, and open-eyes leaves
  the page if a click or redirect lands there.
- Before a risky action, the window points at the target and the browser asks you in a dialog
  of its own, over the tab: **OK** allows it, **Cancel** denies it. Page scripts cannot
  answer it, draw over it or change it. OK is the default button, so Enter allows too; an OK in the
  first second is asked again. `confirm always` asks for every action; `confirm never` turns
  questions off (for unattended runs).
- `policy trust` stops the questions on one app in development, for 8 hours unless `--for` says
  otherwise (`30m`, `2h`). It takes `localhost`, `*.localhost`, `*.test`, `127.0.0.1`, `[::1]`
  and private IPv4 addresses, with that exact scheme and port, and only you can run it, in a
  terminal. Uploads, iframes from other origins, and forms and links that go to another origin
  still ask, and so does `eval` with `confirm always`. Trust skips the question, not the consequences: the app may use a production
  database, send real emails or charge real cards. On a local network, another machine can answer
  at that address. `policy untrust` ends it.
- The audit log records every action, its outcome and what you allowed on screen, never
  the text typed into fields, and keeps only the origin and path of URLs: query strings
  and fragments often hold what you typed or secrets such as tokens and codes.

These guardrails stop pages from steering a well-behaved agent. They cannot stop an
agent that is itself compromised: it has a shell and could edit the policy file.

## Commands

| Command | Does |
|---|---|
| `launch [--headless]` | Start a browser with the open-eyes profile (visible unless `--headless`) |
| `connect [--browser <name>]` | Use your everyday browser, with your logins |
| `disconnect` | Stop using your everyday browser |
| `status` | Show the browser and the agent window |
| `open <url>` | Open a URL in the agent window |
| `snapshot` | Print what is on screen as text, plus an outline of the rest; actionable elements get `@N` refs. Iframes, also cross-origin ones (payment forms, embedded logins), are nested under an `iframe` line and work like the rest of the page |
| `snapshot --find <text>` / `--scope @N` / `--diff` / `--full` / `--interactive` | Matching lines, one element, what changed, the whole page, or only what can be acted on |
| `click <@N>` | Click an element. Instead of `@N`, `click`, `fill`, `select`, `hover` and `upload` take `--name <text> [--role <role>]`: the element with that accessible name, no snapshot needed |
| `fill <@N> <text>` | Replace a field's content. Date and time fields take `2026-12-31`, `08:30`, `2026-12-31T08:30`, `2026-12` or `2026-W52` |
| `press <key>` | Press a key |
| `select <@N> <option>` | Choose an option by its text in a dropdown (native or custom) |
| `hover <@N>` | Move the mouse over an element and report the menu or tooltip that appeared |
| `upload <@N> <file...>` | Attach local files to a file input, after you allow it; downloads are saved to `~/Downloads/open-eyes`, or in open-eyes Browser where your downloads go (it asks you where to save each one unless you turn that off in its settings) |
| `scroll [@N] [down\|up] [pixels]` | Scroll the page, or the list holding `@N`, and show what is on screen |
| `screenshot [path] [--scope @N]` | Save a PNG of the page, or of one element, and print its path |
| `eval <js>` | Evaluate JavaScript in the page |
| `run <file\|->` | Run a multi-step script with `page` in scope |
| `do "<goal>" [--steps <n>] [--timeout <seconds>]` | Let a local model carry out a goal and report what it did ([Local model](#local-model-optional)) |
| `model [install [--yes]\|remove]` | Show, download (after asking) or delete the local model for `do` |
| `trace start <goal>` / `stop` / `show` / `delete` / `export` | Record sessions on this computer as training examples for the local model (opt-in) |
| `handoff <message>` | Ask the user to take over, wait until they hand control back |
| `wait` | Wait until the user hands back control they took |
| `policy [allow\|block\|remove\|confirm\|trust\|untrust\|reset]` | Show or change which sites are allowed and what needs approval |
| `log` | Show the last actions the agent took |
| `usage [show\|hide\|reset]` | Tokens each command cost the agent; `show` puts a live counter in the agent window |
| `close` | Close the agent window |
| `spaces` | List the spaces and the page each one shows |

Set `OPEN_EYES_SLOWMO=0` to drop the pause that lets you follow each action.

Several agents can work side by side: add `--space <name>` to any command (or set
`OPEN_EYES_SPACE=<name>`) and that agent gets its own window, refs and take-control
state, named on its banner. `close --space <name>` closes the window and forgets the space. Commands in
different spaces can run at the same time. They share one browser, which has two limits:
only one window has the keyboard focus, so a page that reacts to losing it (a menu that
closes on blur) behaves as in a background window; and downloads are browser-wide, so a
download that starts while another space is downloading may be reported to that space.
Within one space, run one command at a time.

## How it works

```
agent ──shell──▶ open-eyes CLI ──CDP (WebSocket)──▶ your Chromium
                                                     └─ agent window + overlay
```

Each command is a short-lived process. It attaches to the agent's window (creating it
if needed), reads the accessibility tree (attaching to cross-origin iframes, which run in
their own processes) or acts on the page, and exits. Refs from the
last snapshot are kept in `~/.local/state/open-eyes/state.json`.

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md). Report security issues privately as described in
[SECURITY.md](SECURITY.md).

## Status

Before 1.0, commands and their options may still change between minor versions; the
changelog says how. open-eyes Browser, in `packages/browser`, is a preview.
