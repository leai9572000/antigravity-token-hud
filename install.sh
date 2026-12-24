#!/bin/sh
set -eu
source_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
plugin_root="$HOME/.gemini/config/plugins"
dest="$plugin_root/antigravity-token-hud"

mkdir -p "$plugin_root"
rm -rf "$dest"
mkdir -p "$dest"
# Copy dotfiles off, and leave installer/backups behind.
(cd "$source_dir" && tar cf - --exclude .backup --exclude .git --exclude install.sh .) | (cd "$dest" && tar xf -)
echo "Token HUD -> $dest"
echo "Open Antigravity -> Plugins / Customizations -> Installed -> Enable 'Token HUD', then open it from the Auxiliary Pane + menu."
