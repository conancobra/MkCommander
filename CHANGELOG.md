# Changelog

## Versioning rule

The displayed version has two fraction digits and grows by **+0.01 with
every change** (3.00 → 3.01 → 3.02 → … → 3.99 → 4.00). Cargo, npm and Tauri
store it as SemVer `X.Y.0`, where the minor component `Y` is the hundredths
count written as a plain integer and the display pads it to two digits:
`3.0.0` displays as `3.00`, the next bump is stored as `3.1.0` and displays
as `3.01`, and so on up to `3.99.0` displaying `3.99` before `4.0.0`. On each bump update
`src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`, `package.json`
(+ lockfile root entries), the About text in `src/js/menubar.js`, installer
file names in the docs, and add an entry below.

## 3.06

- Developer dialog links (e-mail and website) are now bright and clearly
  readable on the grey dialog background, with visible hover/focus states.

## 3.05

- Help → Developer… dialog with the developer's contact details; mail and
  website links open externally.
- mise dialog: exact Tab order Search → package list → action buttons
  (Shift+Tab backwards); arrow/page navigation works from both the search
  field and the focused list.

## 3.04

- Transfers can be moved to the background from the progress dialog
  (Background button, mnemonic B): the dialog closes, the operation keeps
  running, progress continues in the status bar, and Tools → Background
  transfer… reopens it. Local copies now show the progress dialog too.

## 3.03

- Resizable mise dialog (larger default size, minimum dimensions, drag
  grip in the bottom-right corner) and PageUp/PageDown paging in the
  package list.

## 3.02

- Window title bar shows the program name plus the current version
  (`MkCommander v3.2.0`).

## 3.01

- Fixed dialog keyboard navigation: Tab/Shift+Tab cycle reliably inside
  every window (the scrollable body is a regular tab stop in scroll-only
  dialogs such as Help → Keyboard shortcuts), and ArrowUp/Down, PageUp/
  PageDown and Home/End scroll long dialog content from the moment a
  window opens, without prior mouse interaction.

## 3.00

- Classic top menu bar (File, Edit, View, Connections, Tools, Help) with
  Alt+F10 and underlined mnemonics; former top and function button bars
  removed.
- Menu dropdowns use a single shared keyboard/mouse highlight state
  (yellow), and dialog buttons carry underlined mnemonic letters.
- Integrated terminal opens in the currently active pane (left or right).
- Three-part Git bar under each pane with dynamic, context-aware options.
- mise GUI: live package search, global install, update commands and
  automatic installation with setup fallback link.
- FTP connects into the currently active pane; hidden-files state is synced
  between button, both panes and persisted across restarts.
- Faster startup: drive labels with timeout, single metadata pass per
  entry, parallel pane loading.
