#!/usr/bin/env bash
# Convenience runner script for the built Foliate app
export GSETTINGS_SCHEMA_DIR="$HOME/.local/share/glib-2.0/schemas"
export PATH="$HOME/.local/bin:$PATH"
exec "$HOME/.local/bin/foliate" "$@"
