#!/usr/bin/env bash
# Compile settings schema and symlink this checkout into the user's extensions dir.
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UUID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["uuid"])' "$SRC/metadata.json")"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"

glib-compile-schemas "$SRC/schemas"

mkdir -p "$(dirname "$DEST")"
if [ -L "$DEST" ] || [ ! -e "$DEST" ]; then
    ln -sfn "$SRC" "$DEST"
else
    echo "Error: $DEST exists and is not a symlink; remove it first." >&2
    exit 1
fi

echo "Installed $UUID -> $DEST"
echo "Log out and back in (Wayland), then run: gnome-extensions enable $UUID"
