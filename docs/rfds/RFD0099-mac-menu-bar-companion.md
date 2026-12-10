# RFD0099 - Axo: a menu bar companion instead of a terminal app

- Feature Name: `mac-menu-bar-companion`
- Status: Implemented (released in 0.110)
- Author: leostera
- Start Date: 2026-12-09
- Document Type: Implementation snapshot
- Related: [RFD0097](RFD0097-terminal-first-sessions.md), [RFD0098](RFD0098-cli-resume-and-transcript-import.md), [RFD0070](RFD0070-computer-use-as-a-real-boundary.md)

## Summary

The Mac app stops drawing terminals and stops running local models. People work in their own
terminal with `axo`, `axo attach` and `axo resume`; axod keeps owning every Session, Pi and
PTY. Axo.app becomes a menu bar companion for what a terminal cannot do: approvals, setup and
permissions, settings, Remote Access pairing and updates, plus finding and starting Sessions
through a ⌥Space panel and Spotlight. Local inference (llama.cpp, MLX and Core ML workers) is
removed; `ai.*` requests are refused and computer-use asks the person about every flagged action.

## Motivation

Terminal-first Sessions (RFD0097) made the embedded Ghostty workbench redundant for the person
who uses Axo most, and nobody uses local inference. Both carried real costs:

- The workbench was two thirds of the Mac app's Swift and most of its main binary, and it pulled
  GhosttyKit's Zig build into every fresh checkout (about 200 s, and the TLS failure that broke the
  0.108 gates).
- MLX, llama.cpp and Core ML were 71% of the shipped bundle and the bulk of cold build time.

An experiment (`exp/headless-axo`) measured both removals from 0.109, each built cold:

| | 0.109 | this change |
|---|---|---|
| App bundle | 246 MiB | 52 MiB |
| Download | 81.8 MB | 20.7 MB |
| Cold build of the Mac app | 422 s | 277 s |
| Mac app Swift (sources and tests) | 27,951 lines | about 9,700 lines |

## Guide

- **Menu bar.** Requests (approvals), daemon status and updates, *Sessions… ⌥Space*,
  *New Session*, *Open in Ghostty* for recent Sessions, Settings, Quit.
- **The Sessions panel** (⌥Space anywhere, a Dock click, the menu) works like Spotlight: a
  borderless panel centered on the main screen, a little above the middle, over every app and
  Space. It lists open Sessions most recent first, with status and waiting questions. Typing
  fuzzy-finds by name, folder, ID or emoji; the last row is always *New Session*, named after
  what was typed, so when nothing matches Return starts one. ⌘Return starts one regardless.
  Return opens the selection in Ghostty; Escape or clicking elsewhere closes it; the context
  menu copies the attach command. It replaced the first Sessions window.
- **New Sessions start in the home folder**, wherever they are started in the app (panel,
  menu, Spotlight). `axo` in a terminal still starts in that terminal's folder. A typed name
  reaches `axo --name=<name>` as one argument; Ghostty runs it directly, never through a shell.
- **Spotlight** finds open Sessions ("🖥️ axo: resume and import") and one "New Axo Session".
  Choosing one does what the panel does. The first index after launch replaces the whole
  domain, so entries from earlier versions (per-folder "New Axo Session in …") go away.

Opening an existing Session first brings forward a terminal already attached to it: axod
answers Axo.app alone with the attached `axo` processes (`axo.terminal.clients`, from the
exact-process attachment grants), and Axo activates the nearest ancestor of the most recent one
that is a running app. Each Ghostty Axo opens is its own instance, so that is the very window;
for `axo attach` typed into a terminal with several windows it is that app, not necessarily the
window. With none, or an older axod, it runs `axo attach <id>` in a new Ghostty window, which
attaches without asking (RFD0100); a new Session runs `axo` in the home folder, which creates and
attaches without asking (RFD0097). Without Ghostty installed, Axo says so; `axo` works in any terminal.

## Reference

### What remains in the app

`SessionsModel` mirrors the catalog through the existing subscription (`TerminalCatalogSync`)
and keeps no selection, focus, layout or surface state. Focus events never move anything here:
a terminal follows only its own import (RFD0098). Approvals (`ElicitationsModel`, the questions
panel and notifications), setup, Settings, Remote Access, automatic updates, the floating Axo
and the CLI installer are unchanged.

Quick Open registers a Carbon hot key (no Accessibility permission). Spotlight items are
`CSSearchableItem`s in the `dev.leostera.axo.sessions` domain holding a Session's display name
and folder, never transcript content; they are updated only when names or folders change and
removed when Sessions close. A Spotlight activity carries only the item ID; the app re-reads the
catalog before acting, so a stale result for a closed Session does nothing.

`TerminalLauncher` runs `open -na Ghostty --args --working-directory=<folder> -e <bundled axo> …`.
It never passes text from transcripts or names into the command line.

### Removed

The Ghostty surface, terminal window, splits, sidebar, command palette, launch splash, its
preferences (scroll sensitivity, sidebar grouping) and client-side Pi auto-restart. Their tests,
the UI-test host app, visual UI tests and the packaged-app terminal self-test go with them.
Axo.app no longer builds or links GhosttyKit. Pi still runs with `TERM=xterm-ghostty`, so the
compiled terminfo from the pinned Ghostty commit is vendored in `third_party/ghostty/terminfo`
and still installed at `Contents/Resources/terminfo`. axod keeps using libghostty-vt.

Local inference: `crates/axod-infer`, its MLX/Core ML workers, the MLX repository and the app's
helpers/resources. `ai.*` from the relay returns `REFUSED` before fetching assets or running
anything; agent instructions no longer advertise local models. The computer-use gate keeps its
word filter and refusal rules; with no judge every flagged action asks the person
(RFD0070's fail-closed behaviour), never allows it. Linux bundles still package llama.cpp until
their CUDA packaging is reworked; their axod refuses `ai.*` too.

### Compatibility

No protocol or daemon contract is removed: terminal panes, layouts and pane tools still exist for
the Windows and Linux desktops, the CLI and agents. Older clients keep working. Existing Sessions,
transcripts, profiles and downloaded model files are untouched; model files are simply unused.

## Drawbacks

- Renaming, closing and reopening Sessions, other Macs' Sessions, choosing Codex or Claude Code,
  cloning from GitHub, pins and grouping are no longer in the Mac app (the CLI and web keep most).
- Every risky computer-use action now asks; there is no local model to wave harmless ones through.
- No packaged-app self-test now proves the shipped app talks to its daemon; the package test and
  daemon conformance suites remain, and delivery verifies the installed app and daemon.
- Opening Sessions depends on Ghostty being installed.

## Alternatives

Keeping the workbench as an option keeps its build, size and maintenance cost. A local web UI
talking to axod is attractive but needs axod to serve the per-host client protocol; it is deferred.
Removing terminal panes and pane tools from the daemon is a separate, cross-platform decision.
