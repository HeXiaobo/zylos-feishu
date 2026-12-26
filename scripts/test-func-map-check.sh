#!/bin/bash
set -eu
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHECKER="$SCRIPT_DIR/check-func-map.sh"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/zylos-func-map-test.XXXXXX")"
trap 'rm -rf -- "$TMP_DIR"' EXIT

if env -i PATH="$PATH" HOME="$TMP_DIR/home" TMPDIR="$TMP_DIR" REPO_DIR="$TMP_DIR/no-repository" /bin/bash "$CHECKER" > "$TMP_DIR/result.txt" 2>&1; then
  printf 'FAIL: checker accepted a missing repository\n' >&2
  exit 1
fi
if ! grep -q '仓库目录或 package.json 不存在' "$TMP_DIR/result.txt"; then
  printf 'FAIL: checker rejected the missing repository for an unexpected reason\n' >&2
  exit 1
fi
printf 'PASS: missing repository sample rejected (exit 1)\n'

run_locale_sample() {
  label="$1"
  locale_name="$2"
  expected="${label}；中文标点"
  if ! output="$(env -i PATH="$PATH" LC_ALL="$locale_name" /bin/bash -u -c 'summary="$1"; printf "%s\n" "${summary}；中文标点"' _ "$label" 2>&1)"; then
    printf 'FAIL: /bin/bash locale sample failed for %s\n%s\n' "$locale_name" "$output" >&2
    exit 1
  fi
  if ! printf '%s\n' "$output" | grep -Fqx "$expected"; then
    printf 'FAIL: /bin/bash locale sample output mismatch for %s\n%s\n' "$locale_name" "$output" >&2
    exit 1
  fi
  printf 'PASS: /bin/bash locale sample %s\n' "$locale_name"
}
run_locale_sample 'C-locale' C
run_locale_sample 'UTF-8-locale' en_US.UTF-8

printf 'The full npm test includes the offline read-only-group send rejection fixture.\n'
