# open-eyes Browser on Chromium

open-eyes Browser built on Chromium: our own patches on top of
[ungoogled-chromium](https://github.com/ungoogled-software/ungoogled-chromium), which
strips Google's services and keys out of Chromium. See #177.

- `ungoogled-chromium/`: a submodule, pinned to the release that matches the Chromium
  version we build (156.0.8078.73).
- `patches/series`: the patches applied after ungoogled-chromium's own, in order.
  `patches/ungoogled-chromium/portablelinux/` comes from
  [ungoogled-chromium-portablelinux](https://github.com/ungoogled-software/ungoogled-chromium-portablelinux)
  and lets Chromium build outside Google's environment. Our own patches go in
  `patches/open-eyes/`: `branding.patch` names the browser open-eyes Browser, shows the eye in
  its pages' menus, and keeps it apart from Chromium: its profile lives in
  `~/.config/open-eyes-browser`, and it reads policies and native messaging hosts from
  `/etc/open-eyes-browser`, not from `/etc/chromium`. `use-typescript-7.patch`
  builds DevTools with TypeScript 7.0.2, which the build installs in its own folder:
  TypeScript 6, the version Arch ships, rejects some of DevTools' declarations.
  `purple-by-default.patch` makes open-eyes purple (`#7c5cff`), in Chromium's vibrant
  variant, the browser's color on a new profile, in light and dark; the user can still pick
  another in Customize. `hide-profile-button.patch` shows the profile button only in
  incognito and guest windows, through ungoogled-chromium's `--show-avatar-button` switch.
  `vertical-tabs-by-default.patch` turns on Chromium's vertical tabs, collapsed to a slim
  rail of icons, opening only from its button. `color-palette.patch` adds our own color
  mixer, last in line, with the exact palette from the design (#191) for the frame,
  toolbar, tabs and omnibox in light and dark; it steps aside when the user picks another
  color, installs a theme or uses forced colors. `agent-panel.patch` makes the browser
  the one place that knows who drives each agent tab: the agent reports its steps and
  can give control to the user over its socket, and only the **Agent** side panel, pinned
  to the toolbar, gives it back. Agent tabs carry Chromium's actor mark in the tab rail.
  `spaces.patch` lists the spaces at the bottom of the tab rail (#182). Each space is a
  Chromium profile with its own logins, shown with its icon or its initial. The current
  one is underlined in its color, and a click opens or focuses another's window. The "+"
  creates a space with a name, an icon and a color, and a space's context menu edits or
  deletes it. Deleting erases its profile folder, and the last space cannot be deleted
  (#278).
- `resources/icon.svg`: the eye logo. The build turns it into every product icon Chromium
  needs (PNG and XPM, at each size), since patches cannot carry images.
- `scripts/rename.py`: replaces "Chromium" with "open-eyes Browser" in the UI text, in
  every language. A message's translations are found by an id that hashes its English
  text, so the script computes each renamed message's new id with Chromium's own GRIT and
  moves its translations to it. Credits ("The Chromium Authors"), the Chromium Web Store,
  Chromium OS and URLs stay as they are.
- `flags.gn`: the GN build flags for Linux, added to ungoogled-chromium's.
- `scripts/build.sh`: downloads the Chromium source, applies everything and builds.

## Building on Linux (x64)

Needs about 100 GB of free disk and 16 GB of RAM. On Arch:

```bash
sudo pacman -S --needed ninja gperf esbuild nodejs npm go clang python librsvg imagemagick
git submodule update --init packages/browser/ungoogled-chromium
packages/browser/scripts/build.sh
```

The source and the build go to `~/.cache/open-eyes-browser` (set
`OPEN_EYES_CHROMIUM_BUILD` to use another folder). The browser ends up in
`out/Default/chrome`. A stopped build picks up where it left off, except that a source
preparation (pruning, patches, domain substitution, renaming) stopped halfway starts again
from clean sources.

When the Chromium version, a patch or the renaming script changes after the source was
prepared, `build.sh` lists what changed and stops. `build.sh --clean` starts again from
clean sources, which means a full build; downloads are kept. `build.sh --accept` keeps the
source as it is, for when you made the same changes in `src/` yourself.

## Moving to a new Chromium release

1. Move the submodule to the ungoogled-chromium tag for that release.
2. Take the matching `patches/ungoogled-chromium/portablelinux/` from
   ungoogled-chromium-portablelinux.
3. Refresh our patches until `scripts/build.sh` applies them all cleanly.

Our patches and scripts are MIT, like the rest of open-eyes. The parts taken from
ungoogled-chromium (the build steps and the portable patches) are BSD-3-Clause; see
`LICENSE.ungoogled-chromium`.

Some toolbar and tab rail icons in `patches/open-eyes/toolbar-icons.patch` are
[Lucide](https://lucide.dev) icons redrawn in Chromium's `.icon` format: back,
forward, reload, star, x, plus, ellipsis-vertical, panel-left-close, panel-left-open,
layout-grid, search and puzzle. So are the menu icons in
`patches/open-eyes/menu-icons.patch`: square-plus, app-window, venetian-mask,
circle-user-round, key-round, history, download, trash-2, zoom-in, minus,
maximize, printer, languages, text-search, file-down, wrench, info, log-out,
user-round-plus, user-round-cog, square-user-round, pencil, credit-card, map-pin,
id-card, luggage, folder-plus, panel-top, book-marked, panel-right, book-open,
glasses, copy-plus, scissors, copy, clipboard-paste, cast, monitor-down,
square-arrow-out-up-right, link, monitor-smartphone and qr-code, and the space icons in
`patches/open-eyes/spaces.patch`: house, briefcase, user-round, graduation-cap,
code-xml, heart, shopping-bag and plane. Lucide is ISC; see `LICENSE.lucide`.

The browser UI font is [Geist](https://github.com/vercel/geist-font) v1.7.2.
`scripts/build.sh` downloads it, checks its SHA-256 and puts four weights in
`out/Default/fonts/`, which `geist-font.patch` adds to fontconfig. Geist is under
the SIL Open Font License 1.1; see `LICENSE.geist`.

`scripts/icons.py <chromium-src>` writes the Lucide `.icon` files listed in its
`ICONS` map, so an icon patch can be regenerated. `scripts/icons.py --test` checks
the converter.
