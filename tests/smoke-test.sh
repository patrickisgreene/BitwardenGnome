#!/usr/bin/env bash
# Runs a throwaway headless GNOME Shell (isolated XDG dirs, so your real
# session/settings are untouched), loads Vaultbar plus a tester extension that
# drives every page with fake vault data, and writes screenshots to /tmp.
set -uo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(mktemp -d /tmp/vaultbar-test.XXXX)"
mkdir -p "$T/data/gnome-shell/extensions" "$T/config" "$T/cache" "$T/run"
chmod 700 "$T/run"
glib-compile-schemas "$SRC/schemas"
ln -s "$SRC" "$T/data/gnome-shell/extensions/vaultbar@bitwardengnome"
ln -s "$SRC/tests/tester-extension" "$T/data/gnome-shell/extensions/vaultbar-tester@local"
cat > "$T/run.sh" <<'INNER'
gsettings set org.gnome.shell enabled-extensions "['vaultbar@bitwardengnome','vaultbar-tester@local']"
gsettings set org.gnome.shell disable-extension-version-validation true
timeout 150 gnome-shell --headless --wayland --no-x11 --virtual-monitor 1280x800 --wayland-display vaultbar-test-0 2>&1
INNER
cd /tmp
# VAULTBAR_TEST_REAL_BW=1 points bw at your real (logged-in, locked) profile so
# the bw serve backend can start; the test never unlocks it.
EXTRA_ENV=()
if [ "${VAULTBAR_TEST_REAL_BW:-}" = 1 ]; then
    EXTRA_ENV=(BITWARDENCLI_APPDATA_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/Bitwarden CLI")
fi
env "${EXTRA_ENV[@]}" XDG_DATA_HOME="$T/data" XDG_CONFIG_HOME="$T/config" XDG_CACHE_HOME="$T/cache" XDG_RUNTIME_DIR="$T/run" \
    dbus-run-session -- bash "$T/run.sh" 2>&1 | grep -E "VBTEST|JS ERROR|JS WARNING|CRITICAL|vaultbar@|Vaultbar"
if pgrep -f "bw serve --hostname unix://$T" >/dev/null; then
    echo "FAIL: bw serve still running after shell exit"; pkill -f "bw serve --hostname unix://$T"
else
    echo "OK: no bw serve process left behind"
fi
rm -rf "$T"
echo "Screenshots: /tmp/vaultbar-shot-*.png"
