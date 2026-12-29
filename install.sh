#!/usr/bin/env bash
#
# Installs or updates Drew's fork of Roughdraft as `roughdraft`, and teaches
# Claude Code and Codex to plan in it:
#
#   curl -fsSL https://raw.githubusercontent.com/dbredvick/roughdraft/main/install.sh | bash
#
# ROUGHDRAFT_TARBALL=/path/to/roughdraft.tgz installs a local build instead.

set -euo pipefail

RELEASE_URL="https://github.com/dbredvick/roughdraft/releases/latest/download/roughdraft.tgz"

say() { printf '%s\n' "$1"; }
fail() {
  printf 'roughdraft install: %s\n' "$1" >&2
  exit 1
}

# In a function, so a download cut off halfway runs nothing.
main() {
  if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
    fail "Node.js isn't on your PATH. Install it from https://nodejs.org or with \`brew install node\`, then run this again."
  fi
  if [ "$(node -p 'Number(process.versions.node.split(".")[0]) >= 20')" != true ]; then
    fail "Roughdraft needs Node 20 or newer. This is $(node -v)."
  fi

  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT

  if [ -n "${ROUGHDRAFT_TARBALL:-}" ]; then
    cp "$ROUGHDRAFT_TARBALL" "$work/roughdraft.tgz"
  else
    say "Downloading Roughdraft..."
    curl -fsSL --retry 3 "$RELEASE_URL" -o "$work/roughdraft.tgz" ||
      fail "Couldn't download $RELEASE_URL. Check your connection and run this again."
  fi

  # Node from the nodejs.org installer keeps global packages in a folder only
  # root can write to. Use ~/.local there instead of asking for sudo.
  prefix="$(npm prefix -g)"
  if { [ -d "$prefix/lib/node_modules" ] && [ ! -w "$prefix/lib/node_modules" ]; } ||
    { [ ! -d "$prefix/lib/node_modules" ] && [ ! -w "$prefix" ]; }; then
    prefix="$HOME/.local"
    mkdir -p "$prefix"
  fi
  bin="$prefix/bin/roughdraft"

  # Upstream's package owns the same command name, so npm refuses to install
  # over it.
  if [ -d "$prefix/lib/node_modules/roughdraft" ]; then
    say "Replacing the npm version of Roughdraft."
    npm uninstall --global --prefix "$prefix" roughdraft >/dev/null
  fi

  npm install --global --prefix "$prefix" --no-audit --no-fund --loglevel=error \
    "$work/roughdraft.tgz" >/dev/null

  # A server left running would keep serving the old version. It stops after the
  # install because an agent that is waiting on a review starts it right back up.
  "$bin" stop --all >/dev/null 2>&1 || true

  say "Installed roughdraft $("$bin" --version)"
  "$bin" agent-setup --install

  found="$(command -v roughdraft || true)"
  if [ -z "$found" ]; then
    say ""
    say "$prefix/bin isn't on your PATH yet. Add it, then open a new terminal:"
    say "  echo 'export PATH=\"$prefix/bin:\$PATH\"' >> ~/.zprofile"
  elif [ ! "$found" -ef "$bin" ]; then
    say ""
    say "Another roughdraft comes first on your PATH: $found"
    say "Remove it so your agents use this one: $bin"
  fi

  say ""
  say "Start a new Claude Code or Codex session and ask it for a plan."
  say "To update, run the same install command again."
}

main "$@"
