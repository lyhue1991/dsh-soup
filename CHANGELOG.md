# Changelog

## 0.8.0

- **fix(host): native Linux trash implementation.** "Move to Trash" on Linux no longer
  shells out to `gio` / `trash-cli` (both absent on Ubuntu Server / minimal containers,
  where the feature previously always failed). It now implements the
  [freedesktop.org Trash spec 1.0](https://specifications.freedesktop.org/trash-spec/trashspec-latest.html)
  natively with Node built-ins only (`lib/host/trash.js`):
  - home trash at `$XDG_DATA_HOME/Trash` (fallback `~/.local/share/Trash`), mode `0700`;
  - cross-device targets use `$topdir/.Trash/$uid` (real dir + sticky bit) or
    `$topdir/.Trash-$uid`; symlinked trash dirs are rejected (anti-hijacking);
    falls back to home trash via copy+delete when topdir is unusable;
  - spec-compliant `.trashinfo` (percent-encoded `Path`, local-time `DeletionDate`),
    atomic name reservation via `wx` (`name`, `name.2`, …), rollback on failed move —
    trashed items are recognized and restorable by desktop file managers (Nautilus etc.);
  - symlinks are trashed as links; referents are never touched.
- Removed the misleading `请安装 gio（glib2）或 trash-cli` hint (`glib2` is the
  Arch/Fedora package name; Debian/Ubuntu ships the binary in `libglib2.0-bin`).
- Windows (PowerShell COM) and macOS (osascript Finder) branches unchanged.
- Path guarding (`confine`) unchanged; new `test/trash.spec.mjs` covers same/cross-device,
  collisions, special characters, symlinks, rollback and missing-HOME scenarios.