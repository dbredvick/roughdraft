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
export npm_config_prefix="$sandbox/npm"
export ROUGHDRAFT_NO_OPEN=1 ROUGHDRAFT_PORT="${ROUGHDRAFT_PORT:-7689}"
unset ROUGHDRAFT_STATE_DIR ROUGHDRAFT_STATE_FILE CLAUDE_CONFIG_DIR
mkdir -p "$HOME" "$npm_config_prefix"
export PATH="$npm_config_prefix/bin:$PATH"

cleanup() {
  roughdraft stop >/dev/null 2>&1 || true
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
npm_config_registry=http://127.0.0.1:9 bash "$root/install.sh"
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
