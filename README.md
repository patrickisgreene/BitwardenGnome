# Vaultbar

An unofficial Bitwarden client for the GNOME Shell top bar, with a popup modeled
on the Bitwarden browser extension. Requires GNOME Shell 50/51 and the official
Bitwarden CLI (`bw`).

## Features

- Lock screen with master password unlock, with progress shown while the CLI starts and the
  password is checked
- Syncs with the server after unlocking without blocking the vault. If the server can't be
  reached (down, offline, DNS or certificate problems) a banner explains why, shows when the
  last successful sync was, and offers Retry. Server calls give up after 30 seconds instead of
  hanging
- Vault list with search, "Suggestions" (matched against the focused window's title),
  Favorites and All items, plus website icons
- Browse by organization → collection (nested `A/B/C` names become levels) and by personal
  folders. Inside a collection, search only covers that collection. Search results show where
  each item lives, and searches also match org and collection names. Backspace in an empty
  search box goes up one level.
- One-click copy of username / password / TOTP code from each row, plus a ▾ menu on each login
  row with every action (type username and password, type password or code, copy any field)
  without opening the item. The Menu key or Shift+F10 opens it from the keyboard
- Item detail view for logins, cards, identities, secure notes and SSH keys, with
  reveal/copy, live TOTP codes with a countdown, custom fields, and buttons that open the item's websites
- Add new logins and secure notes (`+` in the vault header), saved to any folder or collection.
  The form defaults to the folder/collection you're browsing, can generate a password in place,
  and keeps an unsaved draft if the popup closes (cleared when the vault locks)
- Edit items (name, username, password, TOTP, websites, notes, favorite, folder; for cards,
  identities and SSH keys: name, notes and folder), toggle favorites, and move items to the trash
- Password generator, with "Save as new login"
- Auto-type: types the username, Tab and password (or just one of them, or the 2FA code) into the
  window you were using when you opened Vaultbar. Use the keyboard buttons on an item or
  `Ctrl+Enter` in the vault list. It only types while that window has keyboard focus, checks again
  before every key and stops if focus moves, and refuses with Caps Lock on or for characters
  outside printable ASCII. Optional Enter afterwards and a per-key delay in Settings
- The top bar icon shows the vault state: a closed padlock when locked, an open, accent-colored
  padlock when unlocked, and a warning sign when logged out or something went wrong
- Clipboard auto-clear (30 s by default), auto-lock after inactivity, and a lock whenever
  the screen locks
- `Super+Shift+B` opens the popup

## Setup

```sh
sudo pacman -S bitwarden-cli
bw config server https://vault.example.com   # only if self-hosted / EU
bw login
./install.sh
# log out and back in (Wayland), then:
gnome-extensions enable vaultbar@bitwardengnome
```

## Security model

- The extension keeps one `bw serve` process running and talks to it over a **Unix socket** in a
  fresh `0700` directory under `$XDG_RUNTIME_DIR`. No TCP port is opened, only your user can
  connect, and bw serve rejects browser requests (Origin header). Requests take milliseconds
  instead of the ~2.7 s it costs to start each one-shot `bw` command. The server uses ~180 MB RAM.
- The unlocked key lives only in that process's memory. Locking calls `/lock`; disabling the
  extension (including on screen lock) kills the process.
- Fallback: `bw serve` refuses to start while logged out. Until you press Retry after
  `bw login`, the extension runs one-shot `bw` commands instead, passing the session key via the
  child's environment and the master password via `--passwordenv`, never as arguments. New and
  edited items are piped to `bw create`/`bw edit` on stdin, also never as arguments.
- The extension is disabled on the lock screen, so the vault locks (and the clipboard is
  cleared) every time the screen locks.
- Website icons come from `icons.bitwarden.net` (the same service the browser extension
  uses). You can turn them off in Settings.

## Development

- `tests/smoke-test.sh` starts a headless GNOME Shell with isolated config dirs, loads the extension
  and a tester extension that drives every page with fake data, prints any JS errors,
  and saves screenshots to `/tmp/vaultbar-shot-*.png`.
  `VAULTBAR_TEST_REAL_BW=1 tests/smoke-test.sh` points `bw` at your real (logged-in) profile so the
  `bw serve` backend is exercised too. It never unlocks the vault.
- Logs from the live session: `journalctl -f -o cat /usr/bin/gnome-shell | grep -i vaultbar`
