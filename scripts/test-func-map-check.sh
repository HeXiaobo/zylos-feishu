#!/bin/bash
set -eu
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHECKER="$SCRIPT_DIR/check-func-map.sh"
if [ ! -f "$CHECKER" ]; then CHECKER="$SCRIPT_DIR/check-zylos-feishu.sh"; fi
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/zylos-func-map-test.XXXXXX")"
trap 'rm -rf -- "$TMP_DIR"' EXIT
if env -i PATH="$PATH" HOME="$TMP_DIR/home" TMPDIR="$TMP_DIR" REPO_DIR="$TMP_DIR/no-repository" bash "$CHECKER" > "$TMP_DIR/result.txt" 2>&1; then
  printf 'FAIL: checker accepted a missing repository\n' >&2
  exit 1
fi
if ! rg -q '仓库目录或 package.json 不存在' "$TMP_DIR/result.txt"; then
  printf 'FAIL: checker rejected the missing repository for an unexpected reason\n' >&2
  exit 1
fi
printf 'PASS: missing repository sample rejected (exit 1)\n'
printf 'The full npm test includes the offline read-only-group send rejection fixture.\n'
