#!/usr/bin/env bash
#
# Packs the built workspace and installs it with install.sh into an empty home
# folder, the way a Mac that has never seen the fork would. CI runs this before
# a release goes out; run it locally after `pnpm build`.

set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="${1:-$root/release}"
sandbox="$(mktemp -d)"
export HOME="$sandbox/home"
export npm_config_prefix="$sandbox/npm" SHELL=/bin/bash
export ROUGHDRAFT_NO_OPEN=1 ROUGHDRAFT_PORT="${ROUGHDRAFT_PORT:-7689}"
unset ROUGHDRAFT_STATE_DIR ROUGHDRAFT_STATE_FILE CLAUDE_CONFIG_DIR
mkdir -p "$HOME" "$npm_config_prefix"

# This Mac's Node, and nothing else from the folder it lives in.
mkdir "$sandbox/node"
ln -s "$(node -p process.execPath)" "$sandbox/node/node"
new_home() {
  mkdir -p "$1"
  echo "export PATH=\"$sandbox/node:\$PATH\"" | tee "$1/.zprofile" >"$1/.bash_profile"
}
new_home "$HOME"

# Runs a command the way a terminal opened after the install would.
in_new_terminal() {
  env -i HOME="$HOME" TERM=dumb PATH=/usr/bin:/bin:/usr/sbin:/sbin \
    ROUGHDRAFT_PORT="$ROUGHDRAFT_PORT" "$SHELL" -lic "$1" </dev/null 2>/dev/null
}

cleanup() {
  roughdraft stop >/dev/null 2>&1 || true
  chmod -R u+w "$sandbox"
  rm -rf "$sandbox"
}
trap cleanup EXIT

check() {
  if ! grep -qF -- "$2" <<<"$3"; then
    printf 'FAIL: %s\nExpected to find: %s\nIn:\n%s\n' "$1" "$2" "$3" >&2
    exit 1
  fi
  printf 'ok: %s\n' "$1"
}

node "$root/scripts/pack-fork.mjs" "$out"
export ROUGHDRAFT_TARBALL="$out/roughdraft.tgz"

# No registry: everything the server needs has to be in the tarball.
export npm_config_registry=http://127.0.0.1:9
bash "$root/install.sh"
export PATH="$npm_config_prefix/bin:$PATH"
commit="$(git -C "$root" rev-parse --short=7 HEAD)"
check "names the fork and the commit" \
  "HTML review fork, github.com/dbredvick/roughdraft, commit $commit" \
  "$(roughdraft --version)"
check "installs the Claude Code skill" "name: plans-and-options-in-roughdraft" \
  "$(cat "$HOME/.claude/skills/plans-and-options-in-roughdraft/SKILL.md")"
check "installs the Codex skill" "name: plans-and-options-in-roughdraft" \
  "$(cat "$HOME/.agents/skills/plans-and-options-in-roughdraft/SKILL.md")"
check "ships the example plan" '<section id="risks">' \
  "$(roughdraft help plan)"

plan="$sandbox/plan.html"
echo '<!doctype html><section id="goal"><h2>Goal</h2></section>' >"$plan"
url="$(roughdraft open "$plan" --print-url)"
check "serves the app" '<div id="root">' "$(curl -fsS "$url")"

bash "$root/install.sh" >/dev/null
if roughdraft status >/dev/null; then
  echo "FAIL: an update left the old server running" >&2
  exit 1
fi
echo "ok: a second run updates in place and retires the old server"

# Someone with upstream's npm version, and a download that doesn't install. What
# they had has to keep working. The folder's name is awkward on purpose.
(
  export HOME="$sandbox/upstream" npm_config_prefix="$sandbox/n\$pm \"q\""
  upstream="$npm_config_prefix/lib/node_modules/roughdraft"
  new_home "$HOME"
  mkdir -p "$upstream" "$npm_config_prefix/bin"
  echo '{"name":"roughdraft","version":"0.1.9","bin":"cli.js"}' >"$upstream/package.json"
  printf '#!/bin/sh\necho upstream\n' >"$upstream/cli.js"
  chmod +x "$upstream/cli.js"
  ln -s ../lib/node_modules/roughdraft/cli.js "$npm_config_prefix/bin/roughdraft"

  echo "not a package" >"$sandbox/broken.tgz"
  if ROUGHDRAFT_TARBALL="$sandbox/broken.tgz" bash "$root/install.sh" >/dev/null 2>&1; then
    echo "FAIL: reported success for a package that doesn't install" >&2
    exit 1
  fi
  check "keeps the npm version when the new one doesn't install" upstream \
    "$("$npm_config_prefix/bin/roughdraft")"

  bash "$root/install.sh" >/dev/null
  check "replaces the npm version, in a folder with an awkward name" \
    "commit $commit" "$(in_new_terminal 'roughdraft --version')"
  if [ -n "$(find "$npm_config_prefix/lib/node_modules" -maxdepth 1 -name '*roughdraft*')" ]; then
    echo "FAIL: left the npm version behind" >&2
    exit 1
  fi
)

# zsh startup files kept outside the home folder.
if command -v zsh >/dev/null; then
  (
    export HOME="$sandbox/zdotdir" SHELL="$(command -v zsh)"
    export ZDOTDIR="$HOME/zsh" npm_config_prefix="$HOME/npm"
    new_home "$HOME"
    mkdir -p "$ZDOTDIR" "$npm_config_prefix"
    mv "$HOME/.zprofile" "$ZDOTDIR/.zprofile"
    bash "$root/install.sh" >/dev/null
    check "checks the zsh profile it edits" "$npm_config_prefix/bin" \
      "$(cat "$ZDOTDIR/.zprofile")"
  )
fi

# Node from nodejs.org: npm's folder belongs to root and ~/.local/bin is on
# nobody's PATH. An older roughdraft put there with sudo has to lose, too.
export npm_config_prefix="$sandbox/root-owned"
mkdir -p "$npm_config_prefix/lib/node_modules" "$npm_config_prefix/bin"
printf '#!/bin/sh\necho upstream\n' >"$npm_config_prefix/bin/roughdraft"
chmod +x "$npm_config_prefix/bin/roughdraft"
chmod -R a-w "$npm_config_prefix"
for shell in bash zsh; do
  SHELL="$(command -v "$shell" || true)"
  [ -n "$SHELL" ] || continue
  for older in without with; do
    export HOME="$sandbox/$shell-$older"
    new_home "$HOME"
    if [ "$older" = with ]; then
      echo "export PATH=\"$npm_config_prefix/bin:\$PATH\"" |
        tee -a "$HOME/.zprofile" >>"$HOME/.bash_profile"
    fi
    bash "$root/install.sh" >/dev/null
    bash "$root/install.sh" >/dev/null
    check "a new $shell terminal runs it when npm needs root, $older an older one there" \
      "commit $commit" "$(in_new_terminal 'roughdraft --version')"
    if [ "$(cat "$HOME"/.*profile | grep -c '/.local/bin')" != 1 ]; then
      echo "FAIL: the PATH line should be added once" >&2
      exit 1
    fi
  done
done

# A shell whose startup file it can't write gets instructions, not a success.
export HOME="$sandbox/unknown-shell"
new_home "$HOME"
ln -s /bin/sh "$sandbox/othersh"
if output="$(SHELL="$sandbox/othersh" bash "$root/install.sh" 2>&1)"; then
  echo "FAIL: reported success where a new terminal can't run roughdraft" >&2
  exit 1
fi
check "says what to add when it can't do it itself" "export PATH=" "$output"
if grep -qF "Installed roughdraft" <<<"$output" || [ -e "$HOME/.claude" ]; then
  echo "FAIL: set up agents for a command they can't run" >&2
  exit 1
fi
