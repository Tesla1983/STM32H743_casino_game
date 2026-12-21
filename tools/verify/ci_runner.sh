#!/usr/bin/env bash
# ci_runner.sh —— CI 校验项统一运行器
# 用法: ci_runner.sh "<标签>" <命令> [参数...]
# 行为:
#   成功 → 打印标签与输出尾部 4 行；
#   失败 → 打印完整输出尾部 80 行，并把 FAIL/SMOKE ERROR 等摘要写成 GitHub annotation（::error::），
#          让失败用例在不下载日志的情况下可见（annotation 匿名可读）。
set -u
label="${1:-step}"; shift
if [ "$#" -eq 0 ]; then echo "ci_runner: 缺少命令"; exit 2; fi
out="$(mktemp)"
"$@" >"$out" 2>&1
rc=$?
if [ "$rc" -eq 0 ]; then
  echo "PASS ${label}"
  tail -n 4 "$out" || true
else
  echo "FAIL ${label} (exit ${rc})"
  echo "----- 输出尾部 80 行 -----"
  tail -n 80 "$out" || true
  echo "--------------------------"
  # 摘要优先取断言失败行；不足则退化为输出尾部
  summary="$(grep -E '^(FAIL|SMOKE ERROR)|失败|Error:|错误' "$out" | head -n 8 | tr '\n' '|' | cut -c1-1500)"
  if [ -z "$summary" ]; then
    summary="$(tail -n 6 "$out" | tr '\n' '|' | cut -c1-1500)"
  fi
  echo "::error title=${label} 失败::${summary}"
fi
rm -f "$out"
exit "$rc"
