# -*- coding: utf-8 -*-
"""把页面导出的 RNG 审计日志 JSON 转成 rng_audit.py 可用的单列结果 CSV。

用法：
    py -3.12 tools/verify/audit_log_extract.py rng_audit_xxx.json --game dice --out last.csv
    py -3.12 rng_audit.py last.csv --source game --game dice

说明：
  - 输入为 core/rng_audit.js 导出的 JSON（{entries:[...]}），或 entries 数组本身；
  - 按 --game 过滤（如 dice / slot / baccarat / blackjack / texas_holdem）；
  - 默认跳过异常退款（refunded=true）与 result 非整数（如 baccarat 的 p/b/t）的记录；
  - 输出单列 result CSV（rng_audit.py 的 --source game 会把 CSV 中每个数字单元格都当结果，
    因此这里只写结果列）。
"""
import argparse
import json
import sys


def load_entries(path):
    with open(path, "r", encoding="utf-8") as f:
        doc = json.load(f)
    if isinstance(doc, list):
        return doc
    if isinstance(doc, dict) and isinstance(doc.get("entries"), list):
        return doc["entries"]
    raise ValueError("不是页面导出的 RNG 审计日志（缺少 entries 数组）")


def main(argv=None):
    ap = argparse.ArgumentParser(description="RNG 审计日志 JSON → rng_audit 结果 CSV")
    ap.add_argument("input", help="页面导出的 JSON 日志")
    ap.add_argument("--game", default="", help="按游戏过滤（空=全部）")
    ap.add_argument("--out", default="-", help="输出 CSV 路径（默认 stdout）")
    ap.add_argument("--include-refunds", action="store_true", help="同时输出 refunded 记录")
    ap.add_argument("--include-nonint", action="store_true", help="输出非整数 result（按 JSON 文本）")
    a = ap.parse_args(argv)

    try:
        entries = load_entries(a.input)
    except Exception as e:
        print(f"[error] 读取失败: {e}", file=sys.stderr)
        return 2

    rows = []
    skipped_refund = 0
    skipped_nonint = 0
    for e in entries:
        if not isinstance(e, dict):
            continue
        if a.game and e.get("game") != a.game:
            continue
        if e.get("refunded") and not a.include_refunds:
            skipped_refund += 1
            continue
        r = e.get("result")
        if isinstance(r, bool):
            # bool 不是数值结果（且 Python bool 是 int 子类，防 int(True)==1 污染数值流）
            skipped_nonint += 1
            continue
        if not isinstance(r, (int, float)) or int(r) != r:
            if not a.include_nonint:
                skipped_nonint += 1
                continue
            r = "" if r is None else r
        rows.append(str(int(r)) if isinstance(r, (int, float)) else str(r))

    out = "result\n" + "".join(x + "\n" for x in rows)
    if a.out == "-":
        sys.stdout.write(out)
    else:
        with open(a.out, "w", encoding="utf-8", newline="\n") as f:
            f.write(out)
    print(f"[ok] game={a.game or '*'} 输出 {len(rows)} 条（跳过退款 {skipped_refund}、非整数结果 {skipped_nonint}）",
          file=sys.stderr)
    return 0 if rows else 1


if __name__ == "__main__":
    sys.exit(main())
