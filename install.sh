#!/usr/bin/env bash
set -euo pipefail

REPO_URL="https://github.com/xnileshtiwari/leaf.git"

if [ "$(uname -s)" != "Linux" ]; then
    echo "Leaf only supports Linux (requires GTK4, Libadwaita, and WebKitGTK 6)." >&2
    exit 1
fi

install_deps() {
    local id="" id_like=""
    if [ -r /etc/os-release ]; then
        # shellcheck disable=SC1091
        . /etc/os-release
        id="${ID:-}"
        id_like="${ID_LIKE:-}"
    fi

    local distro="$id $id_like"
    case "$distro" in
        *arch*|*manjaro*|*endeavouros*|*cachyos*)
            sudo pacman -S --needed --noconfirm \
                git meson ninja pkgconf gettext \
                gjs gtk4 libadwaita webkitgtk-6.0 desktop-file-utils
            ;;
        *fedora*|*rhel*|*centos*)
            sudo dnf install -y \
                git meson ninja-build pkgconf-pkg-config gettext \
                gjs gjs-devel gtk4 libadwaita webkitgtk6.0 desktop-file-utils
            ;;
        *debian*|*ubuntu*|*pop*|*mint*)
            sudo apt-get update
            sudo apt-get install -y \
                git meson ninja-build pkg-config gettext \
                gjs libgjs-dev gir1.2-gtk-4.0 gir1.2-adw-1 gir1.2-webkit-6.0 \
                libglib2.0-bin desktop-file-utils
            ;;
        *opensuse*|*suse*)
            sudo zypper --non-interactive install \
                git meson ninja pkg-config gettext-tools \
                gjs gjs-devel typelib-1_0-Gtk-4_0 typelib-1_0-Adw-1 typelib-1_0-WebKit-6_0 \
                desktop-file-utils
            ;;
        *)
            echo "Unsupported distro (${id:-unknown}). Install gjs, gtk4, libadwaita, webkitgtk-6.0, meson, ninja, gettext, and git manually, then build from source." >&2
            exit 1
            ;;
    esac
}

echo "Installing dependencies..."
install_deps

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "Cloning Leaf..."
git clone --depth 1 "$REPO_URL" "$TMP_DIR/leaf"

echo "Building and installing Leaf..."
meson setup "$TMP_DIR/leaf/_build" "$TMP_DIR/leaf" --prefix "$HOME/.local" -Dcheck_runtime_deps=false
meson compile -C "$TMP_DIR/leaf/_build"
meson install -C "$TMP_DIR/leaf/_build"

echo ""
echo "Leaf installed to $HOME/.local/bin/leaf"
case ":$PATH:" in
    *":$HOME/.local/bin:"*) echo "Run 'leaf' or launch Leaf from your application menu." ;;
    *) echo "Add \$HOME/.local/bin to your PATH, or launch Leaf from your application menu." ;;
esac
