#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
HOME_PATH=""
FOREGROUND=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --home)
      [[ $# -ge 2 ]] || { echo "Missing value for --home" >&2; exit 1; }
      HOME_PATH="$2"
      shift 2
      ;;
    --foreground)
      FOREGROUND=1
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--home <path>] [--foreground]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

ARGS=()
if [[ "$FOREGROUND" -eq 1 ]]; then
  ARGS+=(run)
else
  ARGS+=(start --print-url)
fi

if [[ -n "$HOME_PATH" ]]; then
  ARGS+=(--home "$HOME_PATH")
fi

cd "$REPO_DIR"
exec node "$SCRIPT_DIR/macos-control.mjs" "${ARGS[@]}"
