#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""fairness_pipeline_test.py — 长稳公平性流水线口径自测（CI 常驻）。

覆盖：
  · ByteQueue 口径：u16 大端、16-bit 拒绝采样 rndInt(k)、Fisher-Yates 均匀性边界；
  · 骰宝赔付枚举：216 种等概率三骰 → 15 个注位解析 RTP == DICE_THEORY_RTP；
  · 7 张牌型评估：同花顺/四条/葫芦/顺子/同花/两对/三条/高牌与 A-2-3-4-5 轮子；
  · 端到端：固定种子跑小规模流水线（五游戏 2000 手）→ 退出码 0、JSON 结构齐全。
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

import fairness_pipeline as FP

fails = 0


def check(name, ok, detail=""):
    global fails
    print(("OK   " if ok else "FAIL ") + name + (f" — {detail}" if detail else ""))
    if not ok:
        fails += 1


def card(rank: str, suit: int) -> int:
    ranks = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"]
    return ranks.index(rank) * 4 + suit


def main() -> int:
    # 1) ByteFeed：DRBG 流、u16 大端、rndInt 范围、shuffle 不丢牌
    seed = bytes(range(44))
    st = FP.DRBGStream(seed, chunk=256)
    q = FP.ByteFeed(st)
    b0, b1 = q.byte(), q.byte()
    feed2 = FP.ByteFeed(FP.DRBGStream(seed, chunk=256))
    u = feed2.u16()
    check("u16 大端 == 前两字节", u == ((b0 << 8) | b1), f"u16={u:#06x}")
    feed3 = FP.ByteFeed(FP.DRBGStream(seed, chunk=256))
    vals = [feed3.rnd_int(k) for k in (1, 2, 3, 6, 13, 52, 512) for _ in range(20)]
    check("rndInt(1)=0 且范围合法", all(v == 0 for v in vals[:20]) and
          all(0 <= v < k for i, (k, v) in enumerate(
              [(k, vals[j * 20 + i]) for j, k in enumerate((1, 2, 3, 6, 13, 52, 512))
               for i in range(20)])))
    feed4 = FP.ByteFeed(FP.DRBGStream(seed, chunk=256))
    arr = list(range(52))
    feed4.shuffle(arr)
    check("Fisher-Yates 保持多重集", sorted(arr) == list(range(52)))
    class _BadStream:
        def read(self, n):
            return b"\xff" * n
    st_bad = FP.ByteFeed(_BadStream())
    check("全 0xFFFF 源触发 DATA:entropy bias（不死循环）",
          _raises(lambda: st_bad.rnd_int(3), "DATA:entropy bias"))

    # 2) 骰宝 216 枚举：各注位解析 RTP 必须精确等于理论表
    ok = True
    worst = ""
    for bet, theory in FP.DICE_THEORY_RTP.items():
        total = 0.0
        for a in range(1, 7):
            for b in range(1, 7):
                for c in range(1, 7):
                    total += FP._dice_payout([a, b, c], bet)
        rtp = total / 216.0
        if abs(rtp - theory) > 1e-12:
            ok = False
            worst = f"{bet}: {rtp} != {theory}"
    check("骰宝 15 注位 RTP = 216 枚举理论值", ok, worst)

    # 2b) Block（牌靴级）口径：聚类稳健比率 SE（v1.2）——与 RTP 点估计同比率口径
    # 等权基线：200 靴 × 每靴 100 注，一半靴净 0（RTP=1.0），一半靴净 +100（RTP=2.0）
    # R̂=1.5，U_b=N_b−0.5·W_b → 一半靴 U=−50、一半靴 U=+50，ΣU²=200·2500
    # SE=√(200/199·500000)/20000 = 0.5·√(200/199)/√200 = 旧式 sstd/√B × √(200/199)
    shoe_n = [0.0] * 100 + [100.0] * 100
    shoe_w = [100.0] * 200
    nets0 = ([0.0, 0.0] * 100) + ([50.0, 50.0] * 100)   # 与靴净额一致（每靴 2 手×50 注）
    wagers1 = [50.0] * 400
    fin_b, fnd_b = FP.summarize_financial(nets0, wagers1, 1000.0, 1.0, 0.001, "T",
                                          shoe_nets=shoe_n, shoe_wagers=shoe_w)
    check("Block 口径识别 shoe_block_ratio",
          fin_b["rtp_se_method"] == "shoe_block_ratio" and fin_b.get("shoe_blocks") == 200)
    exp_se = 0.5 / (200 ** 0.5) * (200 / 199) ** 0.5      # 等权特例 = 旧式 × √(B/(B−1))
    check("等权靴 Block SE = 旧式×√(B/(B−1)) 精确解",
          abs(fin_b["rtp_se"] - exp_se) < 1e-12, f"se={fin_b.get('rtp_se')}")
    check("Block 口径 z = 偏差/聚类稳健SE",
          abs(fin_b["rtp_z"] - 0.5 / exp_se) < 1e-9, f"z={fin_b['rtp_z']}")
    check("Block 口径 CI 宽度 = ±1.96·SE",
          abs((fin_b["rtp_ci95_pct"][1] - fin_b["rtp_ci95_pct"][0]) / 100.0
              - 2 * 1.96 * exp_se) < 1e-9)
    check("Block 口径 p<alpha 时 verdict=FAIL severity=HIGH",
          fnd_b["verdict"] == "FAIL" and fnd_b["severity"] in ("HIGH", "CRITICAL"),
          f"{fnd_b['verdict']}/{fnd_b['severity']}")

    # 2b') 不等权靴（审计 P1 要求）：不同牌靴下注额，验证加权比率口径精确解
    # 100 靴 W=100 净 +10（RTP 1.1）+ 100 靴 W=300 净 −90（RTP 0.7）
    # R̂ = 1 + (1000−9000)/(10000+30000) = 1 − 0.2 = 0.8
    # U_b = N_b − (R̂−1)·W_b：小靴 U = 10−(−0.2)·100 = +30；大靴 U = −90+0.2·300 = −30
    # ΣU² = 100·900 + 100·900 = 180000；SE = √(200/199·180000)/40000
    shoe_nu = [10.0] * 100 + [-90.0] * 100
    shoe_wu = [100.0] * 100 + [300.0] * 100
    # 逐手序列与靴记账一致（每靴内等分）：小靴 10 手×10 注净 1，大靴 30 手×10 注净 −3
    nets_u = ([1.0] * 10 * 100) + ([-3.0] * 30 * 100)
    wagers_u = [10.0] * (10 * 100 + 30 * 100)
    fin_u, fnd_u = FP.summarize_financial(nets_u, wagers_u, 1000.0, 0.8, 0.001, "U",
                                          shoe_nets=shoe_nu, shoe_wagers=shoe_wu)
    exp_se_u = (200 / 199 * 180000.0) ** 0.5 / 40000.0
    check("不等权靴：识别 shoe_block_ratio",
          fin_u["rtp_se_method"] == "shoe_block_ratio", fin_u["rtp_se_method"])
    check("不等权靴：SE 精确解 = √(B/(B−1)·ΣU²)/ΣW",
          abs(fin_u["rtp_se"] - exp_se_u) < 1e-12,
          f"se={fin_u.get('rtp_se')} exp={exp_se_u}")
    # 理论 RTP 与 R̂ 完全一致 → U_b 恒 0 → SE≈0 → z≈0（浮点噪声 <1e-9）
    check("不等权靴：理论一致时 z≈0",
          abs(fin_u["rtp_z"]) < 1e-9, f"z={fin_u['rtp_z']}")
    # 理论高于实测 0.04（RTP 0.84 vs 0.80）→ z 为负，|z| = 0.04/SE
    fin_u2, _ = FP.summarize_financial(nets_u, wagers_u, 1000.0, 0.84, 0.001, "U",
                                       shoe_nets=shoe_nu, shoe_wagers=shoe_wu)
    check("不等权靴：z = 偏差/SE 精确解（符号含方向）",
          abs(fin_u2["rtp_z"] + 0.04 / exp_se_u) < 1e-9, f"z={fin_u2['rtp_z']}")
    # 等权与不等权对比：同样靴数下大靴波动被正确放大（旧等权口径会低估大靴权重）
    se_equal = FP.summarize_financial(nets_u, wagers_u, 1000.0, 0.84, 0.001, "U",
                                      shoe_nets=shoe_nu,
                                      shoe_wagers=[200.0] * 200)[0]["rtp_se"]
    check("不等权靴：加权 SE ≠ 等权 SE（口径真正生效）",
          abs(fin_u2["rtp_se"] - se_equal) > 1e-9,
          f"ratio={fin_u2['rtp_se']} equal={se_equal}")

    # 截断靴标记：BJ 侧 close_shoe_block(truncated=True) 传入 shoe_trunc
    fin_t, _ = FP.summarize_financial(nets0, wagers1, 1000.0, 1.0, 0.001, "T",
                                      shoe_nets=shoe_n, shoe_wagers=shoe_w,
                                      shoe_trunc=[False] * 199 + [True])
    check("截断靴计数 shoe_trunc_blocks=1",
          fin_t.get("shoe_trunc_blocks") == 1, str(fin_t.get("shoe_trunc_blocks")))

    # 2b'') 截断靴边界（审计 P2）：末靴是否截断必须按实际剩余牌数判断；
    # BJ 换靴阈值 len(shoe)<=78，BAC 换靴阈值 len(shoe)<26
    check("截断阈值边界：BJ 78 正常 / 79 截断，BAC 25 正常 / 26 截断",
          FP._last_shoe_truncated(78, 78, "bj") is False
          and FP._last_shoe_truncated(79, 78, "bj") is True
          and FP._last_shoe_truncated(25, 26, "bac") is False
          and FP._last_shoe_truncated(26, 26, "bac") is True)
    seed_tr = bytes(range(44))
    for label, fn, cut, h_trunc, h_norm in (
            ("21点", FP.sim_blackjack, 78, 1, 41),
            ("百家乐", FP.sim_baccarat, 26, 1, 79)):
        q_tr = FP.ByteFeed(FP.DRBGStream(seed_tr, chunk=256))
        det_tr = fn(q_tr, h_trunc, 1000.0, 0.001)["details"]
        check(f"{label} 末靴未达切牌点 → shoe_trunc_blocks=1 且标记数组一一对应",
              det_tr["last_shoe_remaining"] > cut
              and det_tr["shoe_trunc_blocks"] == 1
              and det_tr["shoe_trunc_mask_len"] == det_tr["shoe_blocks"],
              str(det_tr))
        q_no = FP.ByteFeed(FP.DRBGStream(seed_tr, chunk=256))
        det_no = fn(q_no, h_norm, 1000.0, 0.001)["details"]
        check(f"{label} 末靴已达切牌点 → shoe_trunc_blocks=0 且标记数组一一对应",
              (det_no["last_shoe_remaining"] <= cut if label == "21点"
               else det_no["last_shoe_remaining"] < cut)
              and det_no["shoe_trunc_blocks"] == 0
              and det_no["shoe_trunc_mask_len"] == det_no["shoe_blocks"],
              str(det_no))
    # 靴数 <30 回退每手口径并标注
    fin_s, fnd_s = FP.summarize_financial(nets0, wagers1, 1000.0, 1.0, 0.001, "T",
                                          shoe_nets=[0.0] * 10, shoe_wagers=[100.0] * 10)
    check("靴数<30 回退每手口径", fin_s["rtp_se_method"] == "per_hand" and
          "回退" in fnd_s["detail"], fnd_s["detail"][-40:])

    # 2c) verdict 与 severity 分离：PASS 时 p∈[α,0.1) → LOW（不被压成 INFO）
    f_lo, t_lo = FP.chi2_test_finding("T-LO", "t", "n", "d", [60, 40], [0.5, 0.5], 0.001)
    p_lo = t_lo["p"]
    check("PASS + p<0.1 → severity LOW（verdict/severity 分离）",
          f_lo["verdict"] == "PASS" and f_lo["severity"] == "LOW" and 0.001 <= p_lo < 0.1,
          f"p={p_lo:.4f} sev={f_lo['severity']}")
    f_hi, _ = FP.chi2_test_finding("T-HI", "t", "n", "d", [95, 5], [0.5, 0.5], 0.001)
    check("p<alpha → FAIL（不受分离影响）",
          f_hi["verdict"] == "FAIL" and f_hi["severity"] in ("HIGH", "CRITICAL"))
    f_ok, t_ok = FP.chi2_test_finding("T-OK", "t", "n", "d", [5026, 4974], [0.5, 0.5], 0.001)
    check("p≥0.1 → INFO", f_ok["verdict"] == "PASS" and f_ok["severity"] == "INFO",
          f"p={t_ok['p']:.4f}")

    # 2d) 骰宝动画随机消费：每局 3×rndInt(6) + 3×rndInt(2)。
    # k=2 时 M=65536-65536%2=65536，无拒绝，恰 2B；k=6 时 M=65532，拒绝率 4/65536，
    # DRBG 流下 100 局消费 ≈ 100×(3×2.0001×2 + 6) ≈ 1200 B。递增合成流不均匀，用 DRBG 验证。
    qd = FP.ByteFeed(FP.DRBGStream(bytes(range(44)), chunk=256))
    res_d = FP.sim_dice(qd, 100, 1000.0, 0.001)
    check("骰宝每局消费 ≈12 B（3×rndInt(6) 结果 + 3×rndInt(2) 动画）",
          1190 <= qd.consumed <= 1220, f"consumed={qd.consumed}")
    st_turns = {str(k): v for k, v in res_d["details"]["spin_turns"].items()}
    check("骰宝圈数直方图只含 3/4 且两侧都有",
          set(st_turns.keys()) == {"3", "4"}
          and st_turns["3"] > 20 and st_turns["4"] > 20,
          str(st_turns))


    # 2e) h743 source 游戏级字节账（审计 P3）：offset 为拉取区间，非实际消费起止；
    # bytes_fetched/requests 为游戏级增量，丢弃尾部 = 拉取 − 消费。
    class _FakeStream:
        def __init__(self, fetched, requests):
            self.fetched = fetched
            self.requests = requests
    sm = FP.SourceManager.__new__(FP.SourceManager)
    sm.kind = "h743"
    info = {"mode": "shared_sequential", "offset_start_bytes": 1000, "requests_start": 3}
    sm.finish_game(info, _FakeStream(1000 + 4096, 5), 3800)
    check("h743 游戏级字节账：区间长度/消费/丢弃/请求增量",
          info["bytes_fetched"] == 4096 and info["bytes_consumed"] == 3800
          and info["bytes_discarded_after_game"] == 296
          and info["requests"] == 2 and info["offset_end_bytes"] == 5096,
          str(info))
    check("h743 丢弃量 = 拉取区间 − 实际消费",
          info["bytes_discarded_after_game"] == info["bytes_fetched"] - info["bytes_consumed"])

    # 3) 7 张牌型评估已知牌型
    sf = [card(r, 0) for r in ("A", "K", "Q", "J", "10")] + [card("2", 1), card("3", 2)]
    wheel = [card(r, 1) for r in ("A", "2", "3", "4", "5")] + [card("7", 2), card("8", 3)]
    quads = [card("A", 0), card("A", 1), card("A", 2), card("A", 3), card("K", 0), card("2", 1), card("3", 2)]
    fh = [card("K", 0), card("K", 1), card("K", 2), card("Q", 0), card("Q", 1), card("2", 2), card("3", 3)]
    flush = [card(r, 2) for r in ("A", "J", "8", "5", "2")] + [card("K", 0), card("Q", 1)]
    two_pair = [card("A", 0), card("A", 1), card("K", 2), card("K", 3), card("9", 0), card("5", 1), card("2", 2)]
    trips = [card("7", 0), card("7", 1), card("7", 2), card("A", 3), card("K", 0), card("5", 1), card("2", 2)]
    high = [card("A", 0), card("K", 1), card("9", 2), card("7", 3), card("5", 0), card("4", 1), card("2", 2)]
    cats = [FP.eval7_category(x) for x in (sf, wheel, quads, fh, flush, two_pair, trips, high)]
    check("eval7 已知牌型（8,8,7,6,5,2,3,0）", cats == [8, 8, 7, 6, 5, 2, 3, 0], str(cats))

    # 4) 端到端：固定种子 2000 手五游戏（应退出码 0、结构完整、确定性可复现）
    with tempfile.TemporaryDirectory() as td:
        jp = os.path.join(td, "fp.json")
        mp = os.path.join(td, "fp.md")
        cmd = [sys.executable, os.path.join(ROOT, "fairness_pipeline.py"),
               "--hands", "2000", "--source", "fixed", "--seed", "unit-selftest",
               "--alpha", "0.001", "--json", jp, "--md", mp, "--quiet"]
        r1 = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
        check("流水线端到端 2000 手退出码 0", r1.returncode == 0, r1.stdout.strip() or r1.stderr.strip())
        ok_struct = False
        if r1.returncode == 0:
            d = json.load(open(jp, encoding="utf-8"))
            ok_struct = (len(d.get("games", {})) == 5 and
                         all(d["games"][g]["findings"] and d["games"][g]["financial"] is not None
                             for g in ("blackjack", "slot", "baccarat", "dice")) and
                         d["games"]["holdem"]["financial"] is None and
                         os.path.getsize(mp) > 500)
        check("报告结构齐全（5 游戏/JSON+MD）", ok_struct)
        if ok_struct:
            r2 = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
            d2 = json.load(open(jp, encoding="utf-8"))

            def _core(rep):
                return {g: {k: v for k, v in r.items() if k != "elapsed_s"}
                        for g, r in rep["games"].items()}
            check("固定种子确定性：两次报告核心字段一致",
                  r2.returncode == 0 and _core(d2) == _core(d))

    print(f"\n{'ALL OK' if not fails else 'FAILED'}: fails={fails}")
    return 1 if fails else 0


def _raises(fn, needle: str) -> bool:
    try:
        fn()
        return False
    except Exception as e:
        return needle in str(e)


if __name__ == "__main__":
    sys.exit(main())
