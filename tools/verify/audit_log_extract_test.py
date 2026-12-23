#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""audit_log_extract_test.py — 页面 RNG 审计日志提取器自测（CI 常驻）。

覆盖（审计要求）：
  · 退款（refunded=true）默认过滤 / --include-refunds 保留；
  · 非整数 result（如 baccarat 的 p/b/t）默认过滤 / --include-nonint 保留；
  · 空日志（entries:[]）→ 输出仅表头、退出码 1；
  · --game 过滤（dice / slot / 未知游戏）；
  · 坏 JSON / 缺 entries → 退出码 2；
  · bool result 不当作整数（True/False 跳过）。
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
EXTRACT = os.path.join(HERE, "audit_log_extract.py")

fails = 0


def check(name, ok, detail=""):
    global fails
    print(("OK   " if ok else "FAIL ") + name + (f" — {detail}" if detail else ""))
    if not ok:
        fails += 1


def run_cli(args, stdin_text=None):
    return subprocess.run([sys.executable, EXTRACT] + args,
                          capture_output=True, text=True, timeout=60,
                          input=stdin_text)


def write_log(td, entries, name="log.json"):
    p = os.path.join(td, name)
    with open(p, "w", encoding="utf-8") as f:
        json.dump({"entries": entries}, f)
    return p


def main() -> int:
    with tempfile.TemporaryDirectory() as td:
        entries = [
            {"game": "dice", "result": 12, "refunded": False},
            {"game": "dice", "result": 4, "refunded": True},       # 退款 → 默认跳过
            {"game": "baccarat", "result": "p", "refunded": False},  # 非整数 → 默认跳过
            {"game": "slot", "result": 31.0, "refunded": False},   # float 整数值 → 保留
            {"game": "slot", "result": True, "refunded": False},   # bool → 跳过
            {"game": "dice", "result": 17, "refunded": False},
        ]
        p = write_log(td, entries)

        r = run_cli([p])
        rows = [x for x in r.stdout.splitlines()[1:] if x]
        check("默认过滤退款与非整数，输出 12/31/17",
              r.returncode == 0 and rows == ["12", "31", "17"], r.stdout)
        check("stderr 统计跳过 1 退款 2 非整数",
              "跳过退款 1" in r.stderr and "非整数结果 2" in r.stderr, r.stderr.strip())

        r = run_cli([p, "--include-refunds"])
        rows = [x for x in r.stdout.splitlines()[1:] if x]
        check("--include-refunds 保留退款记录（12/4/31/17）",
              r.returncode == 0 and rows == ["12", "4", "31", "17"], r.stdout)

        r = run_cli([p, "--include-nonint"])
        rows = [x for x in r.stdout.splitlines()[1:] if x]
        # bool 永远跳过（防 int(True)==1 污染数值流）；非整数文本 p 原样保留
        check("--include-nonint 保留非整数文本（p 原样；bool 永远跳过）",
              rows == ["12", "p", "31", "17"], r.stdout)

        r = run_cli([p, "--game", "dice"])
        rows = [x for x in r.stdout.splitlines()[1:] if x]
        check("--game dice 只保留 dice 结果",
              r.returncode == 0 and rows == ["12", "17"], r.stdout)

        r = run_cli([p, "--game", "holdem"])
        check("--game 未知游戏 → 空输出退出码 1", r.returncode == 1 and
              r.stdout == "result\n", r.stdout)

        # 空日志
        p_empty = write_log(td, [], "empty.json")
        r = run_cli([p_empty])
        check("空 entries → 仅表头、退出码 1",
              r.returncode == 1 and r.stdout == "result\n", r.stdout)

        # entries 数组本身（list 形式）
        p_list = os.path.join(td, "list.json")
        with open(p_list, "w", encoding="utf-8") as f:
            json.dump(entries, f)
        r = run_cli([p_list, "--game", "dice"])
        rows = [x for x in r.stdout.splitlines()[1:] if x]
        check("顶层 list 形式同样可用", r.returncode == 0 and rows == ["12", "17"], r.stdout)

        # 坏 JSON
        p_bad = os.path.join(td, "bad.json")
        with open(p_bad, "w", encoding="utf-8") as f:
            f.write("{not json")
        r = run_cli([p_bad])
        check("坏 JSON → 退出码 2", r.returncode == 2, r.stderr.strip())

        # 缺 entries 的 dict
        p_noe = os.path.join(td, "noe.json")
        with open(p_noe, "w", encoding="utf-8") as f:
            json.dump({"foo": 1}, f)
        r = run_cli([p_noe])
        check("缺 entries → 退出码 2", r.returncode == 2, r.stderr.strip())

    print(f"\n{'ALL OK' if not fails else 'FAILED'}: fails={fails}")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
