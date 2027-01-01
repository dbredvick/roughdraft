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

# Where a new terminal finds `roughdraft`, once it runs there. This shell's PATH
# doesn't count: what matters is the one the next agent session starts with.
in_new_terminal() {
  env -i HOME="$HOME" USER="${USER:-}" LOGNAME="${LOGNAME:-}" TERM="${TERM:-dumb}" \
    ${ZDOTDIR:+"ZDOTDIR=$ZDOTDIR"} \
    SHELL="$login_shell" PATH=/usr/bin:/bin:/usr/sbin:/sbin \
    "$login_shell" -lic 'roughdraft --version >/dev/null && echo "found:$(command -v roughdraft)"' \
    </dev/null 2>/dev/null | sed -n 's/^found://p' | tail -1 || true
}

# The file a login shell reads, for the shells whose syntax we know.
startup_file() {
  case "$(basename "$login_shell")" in
    zsh) echo "${ZDOTDIR:-$HOME}/.zprofile" ;;
    bash)
      # Bash reads only the first of these that exists.
      for file in .bash_profile .bash_login .profile .bash_profile; do
        [ -f "$HOME/$file" ] && break
      done
      echo "$HOME/$file"
      ;;
  esac
}

# Upstream's package, moved aside while ours goes in. It comes back if ours
# doesn't make it.
restore_upstream() {
  [ -d "$set_aside" ] || return 0
  mv "$set_aside" "$upstream"
  if [ -L "$work/upstream-bin" ]; then mv -f "$work/upstream-bin" "$bin"; fi
}

# In a function, so a download cut off halfway runs nothing.
main() {
  if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
    fail "Node.js isn't on your PATH. Install it from https://nodejs.org or with \`brew install node\`, then run this again."
  fi
  if [ "$(node -p 'Number(process.versions.node.split(".")[0]) >= 20')" != true ]; then
    fail "Roughdraft needs Node 20 or newer. This is $(node -v)."
  fi

  login_shell="${SHELL:-/bin/bash}"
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
  upstream="$prefix/lib/node_modules/roughdraft"
  # npm ignores names that start with a dot.
  set_aside="$prefix/lib/node_modules/.roughdraft-before-fork"
  trap 'restore_upstream; rm -rf "$work"' EXIT
  if [ -d "$upstream" ]; then
    say "Replacing the npm version of Roughdraft."
    if [ -L "$bin" ]; then mv "$bin" "$work/upstream-bin"; fi
    mv "$upstream" "$set_aside"
  fi

  npm install --global --prefix "$prefix" --no-audit --no-fund --loglevel=error \
    "$work/roughdraft.tgz" >/dev/null
  rm -rf "$set_aside"

  # A server left running would keep serving the old version. It stops after the
  # install because an agent that is waiting on a review starts it right back up.
  "$bin" stop --all >/dev/null 2>&1 || true

  # Say it's installed only once a new terminal can run it.
  # The folder's name can hold characters that mean something in quotes.
  path_line="export PATH=\"$(printf '%s' "$prefix/bin" | sed 's/[\\"$`]/\\&/g'):\$PATH\""
  found="$(in_new_terminal)"
  startup="$(startup_file)"
  if [ ! "$found" -ef "$bin" ] && [ -n "$startup" ] &&
    { [ -z "$found" ] || [ "$prefix" = "$HOME/.local" ]; } &&
    ! grep -qxF "$path_line" "$startup" 2>/dev/null; then
    printf '\n# Roughdraft\n%s\n' "$path_line" >>"$startup"
    say "Added $prefix/bin to your PATH in $startup."
    found="$(in_new_terminal)"
  fi
  if [ -z "$found" ]; then
    fail "Roughdraft is in $prefix/bin, but a new terminal can't run it. Add this to your shell's startup file, make sure \`node\` works in a new terminal, then run this again:
  $path_line"
  elif [ ! "$found" -ef "$bin" ]; then
    fail "A different roughdraft comes first on your PATH: $found
Remove it so your agents use the one in $prefix/bin, then run this again."
  fi

  say "Installed roughdraft $("$bin" --version)"
  "$bin" agent-setup --install

  say ""
  if [ "$(command -v roughdraft || true)" -ef "$bin" ]; then
    say "Start a new Claude Code or Codex session and ask it for a plan."
  else
    say "Open a new terminal, start Claude Code or Codex there and ask it for a plan."
  fi
  say "To update, run the same install command again."
}

main "$@"
