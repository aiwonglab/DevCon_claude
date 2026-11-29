#!/usr/bin/env bash
# Export or import this project's Claude Code history: sessions (what
# `claude --resume` lists), project memory and prompt history for /workspace.
#
#   .devcontainer/claude-history.sh export [--repo R | --file F]
#   .devcontainer/claude-history.sh import [--repo R | --file F]
#
#   --repo R   a git repo holding the history. OWNER/NAME means GitHub and must be
#              private (export creates it private if missing). Any other git URL
#              or path (e.g. a bare repo inside a data enclave) is used as is.
#              Default: <origin owner>/<origin name>-history, e.g. DCA_x-history.
#   --file F   an archive instead of a repo: .zip, or .tar.gz otherwise.
#   --cwd DIR  project folder the sessions belong to (default /workspace).
#   --from DIR export only: take the sessions recorded in DIR on this machine
#              and file them under --cwd, e.g. a project opened outside a
#              devcon: export --from ~/git/x --file h.zip (lands in /workspace).
#
# Import and export merge, never overwrite: new files are copied, a session that
# grew replaces its shorter copy, MEMORY.md and prompt history gain missing
# lines, and a session changed on both sides is kept twice (the incoming copy
# gets a new id; --resume lists both). Re-run freely.
#
# Transcripts contain whatever passed through a session (query output, pasted
# text, file contents). Export only where that data is allowed to go. A file
# named .claude-history-no-github in the project blocks export to GitHub.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SYNC="$HERE/claude-sync.js"
CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
CWD=/workspace
FROM=""
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

die() { echo "claude-history: $*" >&2; exit 1; }
usage() { awk 'NR > 1 && !/^#/ { exit } NR > 1 { sub(/^# ?/, ""); print }' "$0"; exit "${1:-0}"; }

# GitHub OWNER/NAME for a --repo value, or empty if it isn't GitHub.
github_slug() {
  local r="${1%.git}"
  if [[ "$r" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then echo "$r"; return; fi
  if [[ "$r" =~ github\.com[:/]([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)$ ]]; then
    echo "${BASH_REMATCH[1]}"
  fi
}

default_repo() {
  local origin slug
  origin="$(git -C "$CWD" remote get-url origin 2>/dev/null)" ||
    die "no origin remote in $CWD: pass --repo or --file"
  slug="$(github_slug "$origin")"
  [[ -n "$slug" ]] || die "origin is not on GitHub: pass --repo or --file"
  echo "$slug-history"
}

# Clone URL for --repo, checking GitHub repos are private.
repo_url() {
  local repo="$1" create="$2" slug private
  slug="$(github_slug "$repo")"
  [[ -n "$slug" ]] || { echo "$repo"; return; }
  command -v gh >/dev/null || die "gh is needed for GitHub repos"
  private="$(gh repo view "$slug" --json isPrivate --jq .isPrivate 2>/dev/null || true)"
  if [[ -z "$private" ]]; then
    [[ "$create" == yes ]] || die "repo $slug not found (or no access)"
    gh repo create "$slug" --private \
      --description "Claude Code history (private: contains transcripts)" >/dev/null
    echo "created private repo $slug" >&2
  elif [[ "$private" != true ]]; then
    die "repo $slug is not private: refusing (transcripts would be public)"
  fi
  echo "https://github.com/$slug.git"
}

pack() {
  [[ -d "$CLAUDE_DIR/projects" ]] || die "no Claude history in $CLAUDE_DIR"
  node "$SYNC" pack "$CLAUDE_DIR" "${FROM:-$CWD}" "$CWD" "$TMP/pack"
}

export_file() {
  local out
  out="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
  pack
  (
    umask 077
    cd "$TMP/pack"
    if [[ "$out" == *.zip ]]; then
      rm -f "$out"
      python3 -m zipfile -c "$out" ./*
    else
      tar -czf "$out" .
    fi
  )
  echo "wrote $out (contains transcripts: keep it where the data may go)"
}

import_file() {
  [[ -f "$1" ]] || die "no such file: $1"
  mkdir -p "$TMP/in"
  if [[ "$1" == *.zip ]]; then
    python3 -m zipfile -e "$1" "$TMP/in"
  else
    tar -xzf "$1" -C "$TMP/in"
  fi
  node "$SYNC" merge "$TMP/in" "$CLAUDE_DIR"
}

# Clone the history repo and check out its main branch (new: an empty main).
clone_store() {
  git clone -q "$1" "$2" 2>/dev/null || die "cannot clone $1"
  if git -C "$2" rev-parse -q --verify origin/main >/dev/null; then
    git -C "$2" checkout -q -B main origin/main
  else
    git -C "$2" checkout -q --orphan main
  fi
}

git_commit() {
  local dir="$1" msg="$2" who=()
  git -C "$dir" config user.email >/dev/null ||
    who=(-c user.name=claude-history -c user.email=claude-history@localhost)
  git -C "$dir" "${who[@]}" commit -q -m "$msg"
}

export_repo() {
  local repo="$1" url attempt work
  local dir
  if [[ -n "$(github_slug "$repo")" ]]; then
    for dir in "$CWD" ${FROM:+"$FROM"}; do
      [[ ! -e "$dir/.claude-history-no-github" ]] ||
        die "$dir/.claude-history-no-github exists: this project's history must not go to GitHub"
    done
  fi
  url="$(repo_url "$repo" yes)"
  pack
  # Merge into a fresh clone; if someone pushed meanwhile, start over.
  for attempt in 1 2 3; do
    work="$TMP/repo$attempt"
    clone_store "$url" "$work"
    # Byte-exact files: line-ending conversion would break the merge rules.
    [[ -f "$work/.gitattributes" ]] || echo "* -text" >"$work/.gitattributes"
    node "$SYNC" merge "$TMP/pack" "$work"
    git -C "$work" add -A
    if git -C "$work" diff --cached --quiet; then
      echo "$repo already has everything"
      return
    fi
    git_commit "$work" "Export from $(hostname) $(date -u +%Y-%m-%dT%H:%MZ)"
    if git -C "$work" push -q origin main 2>/dev/null; then
      echo "exported to $repo"
      return
    fi
    echo "push rejected (attempt $attempt): retrying on the latest copy" >&2
  done
  die "could not push to $repo"
}

import_repo() {
  local url work="$TMP/repo"
  url="$(repo_url "$1" no)"
  clone_store "$url" "$work"
  node "$SYNC" merge "$work" "$CLAUDE_DIR"
}

main() {
  local cmd="${1:-}" repo="" file=""
  [[ "$cmd" == export || "$cmd" == import ]] || usage 1
  shift
  while (($#)); do
    case "$1" in
      --repo) repo="$2"; shift 2 ;;
      --file) file="$2"; shift 2 ;;
      --cwd) CWD="$2"; shift 2 ;;
      --from) FROM="$(cd "$2" 2>/dev/null && pwd || echo "$2")"; shift 2 ;;
      -h | --help) usage ;;
      *) die "unknown argument: $1" ;;
    esac
  done
  [[ -z "$repo" || -z "$file" ]] || die "use --repo or --file, not both"
  [[ -z "$FROM" || "$cmd" == export ]] || die "--from is for export"
  if [[ -n "$file" ]]; then
    "${cmd}_file" "$file"
  else
    "${cmd}_repo" "${repo:-$(default_repo)}"
  fi
}

main "$@"
