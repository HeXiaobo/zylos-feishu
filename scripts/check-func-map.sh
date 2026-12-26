#!/bin/bash
set -u
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${REPO_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
result() {
  if [ "$2" -eq 0 ]; then printf '过｜%s｜%s\n' "$1" "$3"
  else printf '不过｜%s｜%s\n' "$1" "$3"; fi
}
if [ ! -d "$ROOT" ] || [ ! -f "$ROOT/package.json" ]; then
  result '仓库路径' 1 '仓库目录或 package.json 不存在'
  exit 1
fi
ROOT="$(cd "$ROOT" && pwd)"
result '仓库路径' 0 '按脚本位置解析到仓库根目录'
RUN_TMP="$(mktemp -d "${TMPDIR:-/tmp}/zylos-func-map.XXXXXX")" || exit 1
trap 'rm -rf -- "$RUN_TMP"' EXIT
TEST_HOME="$RUN_TMP/home"
TEST_ZYLOS="$RUN_TMP/zylos"
mkdir -p "$TEST_HOME" "$TEST_ZYLOS"
failed=0
set_result() {
  if [ "$2" -eq 0 ]; then printf '过｜%s｜%s\n' "$1" "$3"
  else printf '不过｜%s｜%s\n' "$1" "$3"; failed=1; fi
}
env -i PATH="$PATH" HOME="$TEST_HOME" TMPDIR="$RUN_TMP" ZYLOS_DIR="$TEST_ZYLOS" NPM_CONFIG_CACHE="$RUN_TMP/npm-cache" \
  node --input-type=module - "$ROOT" > "$RUN_TMP/syntax.log" 2>&1 <<'NODE'
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
const root = process.argv[2];
const files = execFileSync('git', ['-C', root, 'ls-files', '*.js', '*.mjs'], {encoding: 'utf8'}).trim().split('\n').filter(Boolean);
if (!files.length) process.exit(2);
for (const file of files) if (spawnSync(process.execPath, ['--check', path.join(root, file)]).status !== 0) process.exit(1);
console.log(files.length);
NODE
syntax_status=$?
if [ "$syntax_status" -eq 0 ]; then
  syntax_count="$(tail -n 1 "$RUN_TMP/syntax.log")"
  set_result 'JS 语法检查' 0 "$syntax_count 个跟踪文件通过 node --check"
else
  set_result 'JS 语法检查' 1 '至少一个跟踪文件语法检查失败'
fi
run_test() {
  name="$1"; shift
  log="$RUN_TMP/$name.log"
  (cd "$ROOT" && env -i PATH="$PATH" HOME="$TEST_HOME" TMPDIR="$RUN_TMP" ZYLOS_DIR="$TEST_ZYLOS" NPM_CONFIG_CACHE="$RUN_TMP/npm-cache" "$@") > "$log" 2>&1
  status=$?
  summary="$(node --input-type=module - "$log" <<'NODE'
import {readFileSync} from 'node:fs';
const s = readFileSync(process.argv[2], 'utf8');
const tests = s.match(/^ℹ tests (\d+)$/m)?.[1] ?? s.match(/^# tests (\d+)$/m)?.[1] ?? '?';
const pass = s.match(/^ℹ pass (\d+)$/m)?.[1] ?? s.match(/^# pass (\d+)$/m)?.[1] ?? '?';
const fail = s.match(/^ℹ fail (\d+)$/m)?.[1] ?? s.match(/^# fail (\d+)$/m)?.[1] ?? '?';
console.log(`${pass}/${tests} 通过，失败 ${fail}`);
NODE
)"
  set_result "$name" "$status" "${summary}；空 HOME、空凭据环境、离线 mock/fixture"
}
run_test '完整 npm test' npm test
run_test 'send.js 只读群拒绝子测' node --test --test-name-pattern='^send.js subprocess blocks read-only group sends with typed and bare chat endpoints$' test/watch-mentions.test.js
printf '跳过｜生产飞书收发与真实附件下载｜本检查不连接线上业务动作\n'
exit "$failed"
