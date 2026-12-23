#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""fairness_pipeline.py — 长稳公平性流水线（离线种子池 / 真实 H743 串口 / 固定种子可复现）

用途
----
把五个游戏在**同一条随机消费口径**（16-bit 大端拒绝采样 / 老虎机 byte%64）下
跑 10 万 ~ 100 万手，输出每个游戏的：

  · 财务统计：RTP（含 95% 置信区间）、庄家优势、每手净收益方差/标准差、
              玩家资金曲线最大回撤（峰值→谷值，含发生手号）；
  · 公平性检验：RTP 与理论值 z 检验、停位/牌面/牌型/和值分布卡方、
              序列 lag-1 自相关、游程检验、熵（骰宝对照三角分布）；
  · 机器可读 JSON 与 Markdown 报告，退出码 0=通过 / 1=存在显著 FAIL。

随机源（--source）
------------------
  seedpool  离线种子池：SeedPool.next_seed() 取下一段（256B，记录表名/指纹/段号），
            派生出每游戏独立 ChaCha20 DRBG 子种子（可事后用 --seed-hex 复算）；
  fixed     固定种子（文本 --seed 或十六进制 --seed-hex），完全确定性，CI 用；
  h743      真实 STM32H743 串口（H743Link 严格协议 1.1/1.0，按批拉取 4096B 缓冲），
            在线硬件流；消耗字节较慢，适合 1 万~10 万手抽检（10 万手约数分钟）。

口径与前端对齐
--------------
  · 牌类洗牌：Fisher-Yates + rndInt(k)（16-bit 大端 u16 拒绝采样，512 次上限）；
  · 老虎机：5 个停位 = 5 个字节 byte % 64，条带/赔付/免费转链沿用 rtp_sim.py；
  · 21 点：沿用 rtp_bj.py 的 6 副 S17 基本策略（含加倍/分牌）；只是把洗牌换成
    与页面一致的 rndInt 拒绝采样；
  · 百家乐：8 副 416 张，不足 26 张换靴；主注 RTP 同时统计 闲 / 庄有佣 / 庄免佣 / 和；
  · 骰宝：3 颗 1..6 骰子；15 个注位（大小单双/围骰/和值/单点）逐个统计 RTP；
  · 德州扑克：7 张牌型分布 vs C(52,7) 精确理论（无庄家 RTP 概念，仅公平性）。

边界
----
本工具是**游戏映射层的统计公平性/长稳回归**，不是熵源认证：样本熵与分布检验
不等同最小熵评估，也不构成 SP 800-90B 或任何博彩监管认证。离线种子池模式是
确定性的（可复算），不可预测性取决于种子材料保密与每会话换段。

用法示例
--------
  py -3.12 fairness_pipeline.py --hands 100000 --source seedpool \
      --json reports/fairness_100k.json --md reports/fairness_100k.md
  py -3.12 fairness_pipeline.py --hands 20000 --source fixed --seed ci-fairness \
      --alpha 0.001 --games blackjack,slot,baccarat,dice,holdem --quiet
  py -3.12 fairness_pipeline.py --hands 20000 --source h743 --games dice
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import sys
import time
from collections import Counter
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import rng_audit as RA
import rtp_bj as BJ
import rtp_sim as SLOT
from slot.drbg_py import ChaCha20DRBG, mix_seed

TOOL_VERSION = "1.2"
DEFAULT_BANKROLL = 1000.0
GAMES = ("blackjack", "slot", "baccarat", "dice", "holdem")

# ----------------------------------------------------------------- 理论基线
# rtp_bj.py / 规则卡：6 副 S17 3:2 全范围加倍 重分至 4 手 A 分一张，庄家优势 0.4026%
BJ_THEORY_RTP = 1.0 - 0.004026
# 老虎机：9 线全开，3 组 100 万局标定均值 93.98%（docs/开发内容.md；非解析解）
SLOT_THEORY_RTP = 0.9398
# 百家乐标准无限牌靴理论（baccarat.html RTP 表）：闲/庄有佣/庄免佣(默认)/和
BAC_THEORY = {
    "player": 0.9876,
    "banker_comm": 0.9894,
    "banker_free": 0.9854,
    "tie": 0.8564,
}
BAC_OUTCOME_THEORY = {"p": 0.446247, "b": 0.458597, "t": 0.095156}
# 骰宝 15 注位理论 RTP（216 种等概率枚举，与 engines/sicbo_engine.js 一致）
DICE_BETS = (
    "big", "small", "odd", "even", "triple",
    "sum4", "sum17", "sum5", "sum16",
    "f1", "f2", "f3", "f4", "f5", "f6",
)
DICE_THEORY_RTP = {
    "big": 210 / 216, "small": 210 / 216, "odd": 210 / 216, "even": 210 / 216,
    "triple": 186 / 216,
    "sum4": 153 / 216, "sum17": 153 / 216, "sum5": 186 / 216, "sum16": 186 / 216,
    "f1": 199 / 216, "f2": 199 / 216, "f3": 199 / 216,
    "f4": 199 / 216, "f5": 199 / 216, "f6": 199 / 216,
}
# 德州扑克 7 张牌型精确概率（类别 0..8：高牌/一对/两对/三条/顺子/同花/葫芦/四条/同花顺）
HOLDEM_THEORY = {
    0: 0.174119, 1: 0.438225, 2: 0.234955, 3: 0.048299, 4: 0.046194,
    5: 0.030255, 6: 0.025961, 7: 0.001681, 8: 0.000311,
}
HOLDEM_NAMES = ["高牌", "一对", "两对", "三条", "顺子", "同花", "葫芦", "四条", "同花顺"]

ALPHA_DEFAULT = 0.001


# ----------------------------------------------------------------- 随机源
class DRBGStream:
    """ChaCha20 DRBG 字节流（按 64KB 块生成，byte() 逐字节取用）。"""

    def __init__(self, seed: bytes, chunk: int = 1 << 16):
        self.drbg = ChaCha20DRBG(seed)
        self.chunk = chunk
        self.buf = b""
        self.generated = 0

    def read(self, n: int) -> bytes:
        while len(self.buf) < n:
            more = self.drbg.generate(self.chunk)
            self.generated += len(more)
            self.buf = self.buf + more if self.buf else more
        out, self.buf = self.buf[:n], self.buf[n:]
        return out


class H743Stream:
    """真实 H743 串口字节流：每次向板子要 4096B 缓存，供小字节取用。"""

    def __init__(self, link, chunk: int = 4096):
        self.link = link
        self.chunk = chunk
        self.buf = b""
        self.fetched = 0
        self.requests = 0

    def read(self, n: int) -> bytes:
        while len(self.buf) < n:
            take = max(self.chunk, n - len(self.buf))
            more = self.link.read(min(take, 4096))
            self.fetched += len(more)
            self.requests += 1
            self.buf = self.buf + more if self.buf else more
        out, self.buf = self.buf[:n], self.buf[n:]
        return out


class SourceManager:
    """为每个游戏提供独立随机流（H743 为共享顺序流）。"""

    def __init__(self, kind: str, seed_text: str | None = None,
                 seed_hex: str | None = None, h743_port: str | None = None,
                 log=print):
        self.kind = kind
        self.log = log
        self.h743_stream = None
        self.base_info: dict = {"type": kind}
        self._raw_seed = b""
        self._master = b""
        if kind == "fixed":
            if seed_hex:
                raw = bytes.fromhex(seed_hex)
                self.base_info["seed_mode"] = "hex"
                self.base_info["seed_hex"] = seed_hex.lower()
            else:
                text = seed_text if seed_text is not None else "fairness-pipeline-default-v1"
                raw = text.encode("utf-8")
                self.base_info["seed_mode"] = "text"
                self.base_info["seed_text"] = text
            if not raw:
                raise ValueError("seed 不能为空")
            self._raw_seed = raw
            self._master = mix_seed(raw, label=b"fairness-pipeline-master-v1")
            self.base_info["seed_material_sha256"] = hashlib.sha256(raw).hexdigest()
            self.base_info["master_seed_sha256"] = hashlib.sha256(self._master).hexdigest()
        elif kind == "seedpool":
            from slot.seedpool import SeedPool
            sp = SeedPool(str(ROOT))
            seg, idx = sp.next_seed()
            st = sp.status()
            self._raw_seed = bytes(seg)
            self._master = mix_seed(self._raw_seed, label=b"fairness-pipeline-master-v1")
            self.base_info.update({
                "table": st.get("table"),
                "table_sha256": st.get("sha256"),
                "segment": idx,
                "segments_total": st.get("segments"),
                "segment_bytes": len(seg),
                "segment_hex": self._raw_seed.hex(),
                "seed_material_sha256": hashlib.sha256(self._raw_seed).hexdigest(),
                "master_seed_sha256": hashlib.sha256(self._master).hexdigest(),
                "reproduce_fixed_seed_hex": self._raw_seed.hex(),
            })
        elif kind == "h743":
            from slot.entropy import H743Link
            link = H743Link(port=h743_port, log=lambda *a: None)
            if not link.open():
                raise RuntimeError(f"H743 连接失败：{link.last_error}")
            self.h743_stream = H743Stream(link)
            self.base_info.update({
                "port": link.port,
                "proto": link.proto,
                "note": ("真实 H743 串口流按游戏顺序共享；各游戏 source 中 "
                         "offset_start_bytes/offset_end_bytes 为该游戏独占的设备拉取区间"
                         "（每游戏各自预取，未消费尾部丢弃、不留给下一游戏）："
                         "bytes_fetched=区间长度，bytes_consumed=实际消费，"
                         "bytes_discarded_after_game=预取后丢弃尾部，requests=该游戏请求数；"
                         "offset_start_bytes 以本次报告首个随机负载字节为零点（从 0 起），"
                         "不含设备复位后 $?STAT 初始自检计数（如 512 B），"
                         "设备最终 STAT = 初始自检计数 + 本次拉取总量"),
            })
        else:
            raise ValueError(f"未知随机源: {kind}")

    def game_stream(self, game: str):
        """返回 (stream, info, closer)；固定/种子池为每游戏独立 DRBG 子流。"""
        if self.kind == "h743":
            off0 = self.h743_stream.fetched
            info = {"mode": "shared_sequential", "offset_start_bytes": off0,
                    "requests_start": self.h743_stream.requests}
            return self.h743_stream, info, None
        gseed = mix_seed(self._master, b"fairness-pipeline-game:" + game.encode("ascii"),
                         label=b"fairness-pipeline-game-v1")
        info = {
            "mode": "per_game_drbg",
            "game_seed_sha256": hashlib.sha256(gseed).hexdigest(),
        }
        return DRBGStream(gseed), info, None

    def finish_game(self, info: dict, stream, consumed: int, closer=None):
        info["bytes_consumed"] = consumed
        if self.kind == "h743":
            # 游戏级口径（审计 P3）：offset 区间是该游戏独占的拉取范围；
            # bytes_fetched 为区间长度（非累计），requests 为该游戏请求数（非累计），
            # 预取后未消费的尾部随游戏结束丢弃，单独记 bytes_discarded_after_game。
            info["bytes_fetched"] = stream.fetched - info.get("offset_start_bytes", 0)
            info["requests"] = stream.requests - info.get("requests_start", 0)
            info["bytes_discarded_after_game"] = info["bytes_fetched"] - consumed
            info["offset_end_bytes"] = stream.fetched
        else:
            info["bytes_generated"] = stream.generated

    def close(self):
        if self.h743_stream is not None and self.h743_stream.link is not None:
            try:
                self.h743_stream.link.close()
            except Exception:
                pass


class ByteFeed:
    """与 core/byte_queue.js + core/random.js 同口径的字节消费队列。"""

    CHUNK = 4096

    def __init__(self, stream):
        self.stream = stream
        self.buf = b""
        self.pos = 0
        self.consumed = 0

    def _ensure(self, n: int):
        if len(self.buf) - self.pos < n:
            rest = self.buf[self.pos:]
            more = self.stream.read(max(self.CHUNK, n))
            self.buf = rest + more
            self.pos = 0

    def byte(self) -> int:
        self._ensure(1)
        v = self.buf[self.pos]
        self.pos += 1
        self.consumed += 1
        return v

    def u16(self) -> int:
        self._ensure(2)
        v = (self.buf[self.pos] << 8) | self.buf[self.pos + 1]
        self.pos += 2
        self.consumed += 2
        return v

    def rnd_int(self, k: int) -> int:
        if k < 1:
            raise ValueError("rndInt: k 必须 >= 1")
        m = 65536 - (65536 % k)
        for _ in range(512):
            v = self.u16()
            if v < m:
                return v % k
        raise RuntimeError("DATA:entropy bias")

    def shuffle(self, arr: list) -> None:
        """Fisher-Yates（从尾部起 rndInt(i+1) 交换），与页面 reshuffle 一致。"""
        for i in range(len(arr) - 1, 0, -1):
            j = self.rnd_int(i + 1)
            arr[i], arr[j] = arr[j], arr[i]


# ----------------------------------------------------------------- 统计工具
def _finding(fid, category, name, desc, statistic, metric, threshold,
             verdict, severity, detail, recommendation=""):
    return RA.Finding(fid, category, name, desc, statistic, metric, threshold,
                      verdict, severity, detail, recommendation).to_dict()


def rtp_test_finding(fid: str, name: str, total_net: float, total_wager: float,
                     n: int, std: float, theory_rtp: float, alpha: float,
                     extra: str = "") -> dict:
    """RTP 对理论值 z 检验：z = (总净收益 − 理论期望) / (每手标准差 × √n)。"""
    rtp = (total_net + total_wager) / total_wager if total_wager else 0.0
    expected_net = (theory_rtp - 1.0) * total_wager
    se = std * math.sqrt(n) if n > 0 else 0.0
    z = (total_net - expected_net) / se if se > 0 else 0.0
    p = RA.norm_two_sided_p(z)
    # verdict 与 severity 分开：PASS 只看 p≥α；severity 按 p 值保留 LOW 弱提示
    verdict = "PASS" if p >= alpha else "FAIL"
    sev = RA.severity_from_p(p, alpha)
    detail = (f"n={n}，总注={total_wager:.2f}，RTP={rtp*100:.4f}%"
              f"（理论 {theory_rtp*100:.4f}%），z={z:+.3f}，p={p:.3e}")
    if extra:
        detail += "；" + extra
    return _finding(
        fid, "RTP一致性", name,
        "观测总返还率与理论 RTP 的蒙特卡洛 z 检验（用每手净收益标准差估计标准误）。",
        f"RTP={rtp*100:.4f}%", f"z={z:+.3f}", f"p≥{alpha} 合格",
        verdict, sev, detail,
        "若显著偏离：映射/赔付/规则实现可能漂移，或随机流有偏。" if verdict == "FAIL" else "")


def chi2_test_finding(fid: str, category: str, name: str, desc: str,
                      counts: list[int], probs: list[float], alpha: float,
                      labels: list[str] | None = None,
                      recommendation: str = "") -> tuple[dict, dict]:
    """多项分布卡方检验。返回 (finding_dict, 分布明细)。"""
    n = sum(counts)
    k = len(counts)
    exp = [n * p for p in probs]
    chi2 = sum((c - e) ** 2 / e for c, e in zip(counts, exp) if e > 0)
    df = k - 1
    p = RA.chi2_sf(chi2, df)
    verdict = "PASS" if p >= alpha else "FAIL"
    sev = RA.severity_from_p(p, alpha)
    detail = f"n={n}，df={df}，χ²={chi2:.3f}，p={p:.3e}"
    if labels and k <= 20:
        detail += "；" + "，".join(f"{labels[i]}={counts[i]}" for i in range(min(k, len(labels))))
    elif k > 20:
        detail += f"；共 {k} 档，逐档频数/期望见 JSON distributions"
    finding = _finding(
        fid, category, name, desc,
        f"χ²={chi2:.2f}", f"p={p:.3e}", f"p≥{alpha} 合格",
        verdict, sev, detail, recommendation if verdict == "FAIL" else "")
    table = {
        "n": n, "df": df, "chi2": chi2, "p": p,
        "categories": labels or [str(i) for i in range(k)],
        "observed": counts,
        "expected": [round(e, 3) for e in exp],
        "prob": probs,
    }
    return finding, table


def summarize_financial(nets: list[float], wagers: list[float],
                        bankroll_start: float, theory_rtp: float,
                        alpha: float, what: str,
                        shoe_nets: list[float] | None = None,
                        shoe_wagers: list[float] | None = None,
                        shoe_trunc: list[bool] | None = None) -> tuple[dict, dict]:
    """返回 (财务汇总, RTP finding)。nets/wagers 单位为「注单位」。

    统计口径（审计 P1 修正，v1.2 聚类稳健比率估计）：
      · 逐局独立游戏（骰宝/老虎机/德州扑克）：
        SE = 每手净收益标准差 / √n（i.i.d. 假设成立）；
      · 共用牌靴游戏（21 点 6 副/百家乐 8 副，靴内无放回抽样）：
        以完整牌靴为聚类 Block，采用聚类稳健比率估计（与 RTP 点估计同口径）：
          R̂ = 1 + ΣN_b/ΣW_b（N_b=靴内净收益，W_b=靴内总注）
          U_b = N_b − (R̂−1)·W_b（靴内残差）
          SE(R̂) = √( B/(B−1)·ΣU_b² ) / ΣW_b
        等权靴时新 SE = 旧式靴级 RTP 标准差/√B × √(B/(B−1))（含有限样本修正，
        并非完全相同）；不等权靴按实际下注额加权。
        靴数不足以估 SE（B<30）时自动回退每手口径并在明细中标注；
        模拟结束时未达切牌点的最后一靴为截断 Block，计入 SE 并单独标记 trunc_blocks。
      · 每手方差/资金曲线最大回撤始终为描述性口径，不参与判级 SE。
    """
    n = len(nets)
    total_wager = sum(wagers)
    total_net = sum(nets)
    total_ret = total_net + total_wager
    rtp = total_ret / total_wager if total_wager else 0.0
    mean = total_net / n if n else 0.0
    var = sum((x - mean) ** 2 for x in nets) / n if n else 0.0
    std = math.sqrt(var)
    avg_w = total_wager / n if n else 0.0

    # ---- Block（牌靴级）口径：21 点 / 百家乐传入 shoe_nets/shoe_wagers
    # v1.2：聚类稳健比率估计（审计 P1 二次修正）——RTP 点估计为 Σ(净+注)/Σ注 的
    # 加权比率，SE 必须同口径：U_b=N_b−(R̂−1)·W_b，SE=√(B/(B−1)·ΣU_b²)/ΣW_b。
    # 等权靴（W_b 全等）时新 SE = 旧式「靴级 RTP 标准差/√B」×√(B/(B−1))
    # （旧式用总体方差 /B，新式为聚类稳健有限样本修正 B/(B−1)，两者差此因子）。
    se_mode = "per_hand"
    rtp_se = std / (math.sqrt(n) * avg_w) if n and avg_w > 0 else 0.0
    se_note = ""
    if shoe_nets and shoe_wagers and sum(shoe_wagers) > 0:
        B = len(shoe_nets)
        if B >= 30:
            sum_w = sum(shoe_wagers)
            sum_n = sum(shoe_nets)
            r_hat = 1.0 + sum_n / sum_w
            usq = 0.0
            for sn, sw in zip(shoe_nets, shoe_wagers):
                u = sn - (r_hat - 1.0) * sw
                usq += u * u
            rtp_se = math.sqrt(B / (B - 1.0) * usq) / sum_w
            se_mode = "shoe_block"
            se_note = (f"牌靴级聚类稳健比率口径：B={B} 靴，总注 {sum_w:.0f} 注单位，"
                       f"SE=√(B/(B−1)·ΣU_b²)/ΣW_b（U_b 为靴内残差，与 RTP 点估计同比率口径）")
        else:
            se_note = (f"靴数 B={B} < 30，不足以估牌靴级 SE，本次回退每手口径"
                       f"（结果偏乐观，仅小样本自测使用）")

    # 玩家资金曲线（起始 bankroll + 累计净收益）最大回撤
    cur = peak = bankroll_start
    min_equity = bankroll_start
    max_dd = 0.0
    dd_peak = cur
    dd_trough = cur
    dd_peak_hand = 0
    dd_trough_hand = 0
    peak_hand = 0
    for i, net in enumerate(nets, 1):
        cur += net
        if cur < min_equity:
            min_equity = cur
        if cur > peak:
            peak = cur
            peak_hand = i
        dd = peak - cur
        if dd > max_dd:
            max_dd = dd
            dd_peak = peak
            dd_trough = cur
            dd_peak_hand = peak_hand
            dd_trough_hand = i

    # z 检验：Block 口径用聚类稳健 SE；每手口径保留原公式（std·√n 即 SE·avg_w 还原到注单位）
    if se_mode == "shoe_block" and rtp_se > 0:
        se_units = rtp_se * total_wager           # RTP 尺度 SE → 注单位尺度
        z = (total_net - (theory_rtp - 1.0) * total_wager) / se_units if se_units > 0 else 0.0
    else:
        z = ((total_net - (theory_rtp - 1.0) * total_wager) / (std * math.sqrt(n))
             if std > 0 and n > 0 else 0.0)
    p = RA.norm_two_sided_p(z)
    verdict = "PASS" if p >= alpha else "FAIL"
    sev = RA.severity_from_p(p, alpha)
    fin = {
        "hands": n,
        "total_wager_units": round(total_wager, 4),
        "total_returned_units": round(total_ret, 4),
        "total_net_units": round(total_net, 4),
        "rtp": rtp,
        "rtp_pct": rtp * 100.0,
        "rtp_se_method": ("shoe_block_ratio" if se_mode == "shoe_block" else se_mode),
        "rtp_se": rtp_se,
        "rtp_ci95_pct": [(rtp - 1.96 * rtp_se) * 100.0, (rtp + 1.96 * rtp_se) * 100.0],
        "house_edge_pct": (1.0 - rtp) * 100.0,
        "theory_rtp_pct": theory_rtp * 100.0,
        "theory_house_edge_pct": (1.0 - theory_rtp) * 100.0,
        "rtp_z": z,
        "rtp_p": p,
        "mean_net_per_hand": mean,
        "variance_net_per_hand": var,
        "std_net_per_hand": std,
        "avg_wager_per_hand": avg_w,
        "bankroll_start": bankroll_start,
        "final_equity": cur,
        "min_equity": min_equity,
        "max_drawdown_units": max_dd,
        "max_drawdown_pct_of_start": max_dd / bankroll_start * 100.0 if bankroll_start else 0.0,
        "max_drawdown_pct_of_peak": max_dd / dd_peak * 100.0 if dd_peak > 0 else 0.0,
        "max_drawdown_peak_hand": dd_peak_hand,
        "max_drawdown_trough_hand": dd_trough_hand,
        "max_drawdown_peak_equity": dd_peak,
        "max_drawdown_trough_equity": dd_trough,
    }
    if shoe_nets:
        fin["shoe_blocks"] = len(shoe_nets)
        fin["shoe_wager_units_total"] = round(sum(shoe_wagers), 4)
        if se_mode == "shoe_block":
            fin["shoe_trunc_blocks"] = sum(1 for t in (shoe_trunc or []) if t)
    finding = _finding(
        f"FAIR-{what}-RTP", "RTP一致性", f"{what} RTP 长期收敛 vs 理论",
        ("观测总返还率与理论 RTP 的 z 检验（牌靴级聚类稳健比率标准误，与 RTP 点估计同口径）。"
         if se_mode == "shoe_block" else
         "观测总返还率与理论 RTP 的 z 检验（以每手净收益标准差估计标准误，逐局独立口径）。"),
        f"RTP={rtp*100:.4f}%", f"z={z:+.3f}", f"p≥{alpha} 合格",
        verdict, sev,
        f"n={n}，总注={total_wager:.2f} 注单位，RTP={rtp*100:.4f}%"
        f"（理论 {theory_rtp*100:.4f}%），z={z:+.3f}，p={p:.3e}"
        + (f"；{se_note}" if se_note else ""),
        "若显著偏离：映射/赔付/规则实现可能漂移，或随机流有偏。" if verdict == "FAIL" else "")
    return fin, finding


def _rename_finding(f: dict, new_id: str, category: str | None = None) -> dict:
    f = dict(f)
    f["id"] = new_id
    if category:
        f["category"] = category
    return f


def _verdict_of(findings: list[dict]) -> str:
    if any(f.get("verdict") == "FAIL" or f.get("severity") in ("HIGH", "CRITICAL")
           for f in findings):
        return "FAIL"
    if any(f.get("severity") == "MEDIUM" for f in findings):
        return "WARN"
    return "PASS"


def _last_shoe_truncated(remaining: int, cut: int, mode: str) -> bool:
    """模拟结束时最后一靴是否未达切牌阈值（True=截断 Block）。
    BJ 换靴条件 len(shoe) <= cut，BAC 换靴条件 len(shoe) < cut；
    仅当剩余牌数尚未满足换靴条件时，该靴才因模拟提前结束而截断。"""
    return remaining > cut if mode == "bj" else remaining >= cut


# ----------------------------------------------------------------- 21 点
def sim_blackjack(q: ByteFeed, hands: int, bankroll: float, alpha: float) -> dict:
    shoe: list[str] = []
    cut = int(len(BJ.build_shoe()) * (1 - BJ.PENETRATION))   # 78 张
    reshuffles = 0
    full_rank = 24                                            # 6 副 × 每副 4 张
    rank_dealt = [0] * len(BJ.RANKS)
    nets: list[float] = []
    wagers: list[float] = []
    net_cents: list[int] = []
    # 牌靴级 Block 记账（审计 P1）：每完整牌靴的净收益/总注，用于靴级 SE。
    # trunc 标记：模拟结束时未达切牌点的最后一靴是截断 Block（样本规模不完整）
    shoe_nets: list[float] = []
    shoe_wagers: list[float] = []
    shoe_trunc: list[bool] = []
    cur_shoe_net = 0.0
    cur_shoe_wager = 0.0
    cnt = {"win": 0, "lose": 0, "push": 0, "blackjack": 0, "bust": 0,
           "splits": 0, "doubles": 0}
    round_res = {"win": 0, "lose": 0, "push": 0}

    def close_shoe_block(truncated: bool = False):
        nonlocal cur_shoe_net, cur_shoe_wager
        if cur_shoe_wager > 0:
            shoe_nets.append(cur_shoe_net)
            shoe_wagers.append(cur_shoe_wager)
            shoe_trunc.append(truncated)
        cur_shoe_net = 0.0
        cur_shoe_wager = 0.0

    def account_shoe(old_shoe: list[str]):
        rem = Counter(old_shoe)
        for ri, r in enumerate(BJ.RANKS):
            rank_dealt[ri] += full_rank - rem.get(r, 0)

    for _ in range(hands):
        if len(shoe) <= cut:
            if shoe:
                account_shoe(shoe)
                close_shoe_block()
            shoe = BJ.build_shoe()
            q.shuffle(shoe)
            reshuffles += 1
        net, wagered, st = BJ.play_round(shoe)
        nets.append(float(net))
        wagers.append(float(wagered))
        net_cents.append(int(round(net * 100)))
        cur_shoe_net += float(net)
        cur_shoe_wager += float(wagered)
        if net > 0:
            round_res["win"] += 1
        elif net < 0:
            round_res["lose"] += 1
        else:
            round_res["push"] += 1
        for k in cnt:
            cnt[k] += st.get(k, 0)
    if shoe:
        account_shoe(shoe)
    close_shoe_block(truncated=_last_shoe_truncated(len(shoe), cut, "bj"))

    fin, rtp_f = summarize_financial(nets, wagers, bankroll, BJ_THEORY_RTP, alpha, "BJ",
                                     shoe_nets=shoe_nets, shoe_wagers=shoe_wagers,
                                     shoe_trunc=shoe_trunc)
    findings = [rtp_f]
    # 牌面 Rank 均匀性（13 档，期望各 1/13）
    rk_counts = rank_dealt
    rk_f, rk_tab = chi2_test_finding(
        "FAIR-BJ-RANK", "随机映射", "21 点发牌点数分布均匀性",
        "统计所有实际发出的牌面点数（13 档）是否服从均匀分布（每副每点 4 张）。",
        rk_counts, [1 / 13] * 13, alpha, list(BJ.RANKS),
        "若不合格：洗牌/取牌映射存在偏置，某些点数出现过多/过少。")
    findings.append(rk_f)
    # 每手（按初始注单局）赢/输/和 + 手内事件（描述性，不作 PASS/FAIL 判级）
    outcome = {
        "round_win": round_res["win"], "round_lose": round_res["lose"],
        "round_push": round_res["push"],
        "win_rate_pct": round_res["win"] / hands * 100.0,
        "lose_rate_pct": round_res["lose"] / hands * 100.0,
        "push_rate_pct": round_res["push"] / hands * 100.0,
        "blackjack": cnt["blackjack"], "bust_hands": cnt["bust"],
        "splits": cnt["splits"], "doubles": cnt["doubles"],
        "reshuffles": reshuffles, "shoe_blocks": len(shoe_nets),
        "shoe_trunc_blocks": sum(1 for t in shoe_trunc if t),
        "shoe_trunc_mask_len": len(shoe_trunc),
        "last_shoe_remaining": len(shoe),
    }
    # 序列 lag-1 自相关（按每手净收益分）
    ac = RA.t_outcome_lag1(net_cents, alpha).to_dict()
    ac = _rename_finding(ac, "FAIR-BJ-AC", "序列独立性")
    ac["name"] = "21 点每手净收益 lag-1 自相关"
    findings.append(ac)
    return {
        "financial": fin,
        "details": outcome,
        "distributions": {"rank": rk_tab},
        "findings": findings,
    }


# ----------------------------------------------------------------- 老虎机
def sim_slot(q: ByteFeed, rounds: int, bankroll: float, alpha: float) -> dict:
    lines = 9
    bet = lines  # 9 线 × 每线 1；归一化 1 注单位 = 9
    cap = SLOT.MAX_WIN_MULT * bet
    nets: list[float] = []
    pos_hist = [[0] * 64 for _ in range(5)]
    base_pos0: list[int] = []
    free_triggers = 0
    retriggers = 0
    free_spins = 0
    hit_rounds = 0
    max_win_units = 0.0
    buckets = [0] * 7

    def spin() -> tuple[list[int], float, int]:
        pos = [q.byte() % 64 for _ in range(5)]
        for i in range(5):
            pos_hist[i][pos[i]] += 1
        total, scat, scat_win = SLOT.evaluate(pos, lines, 1, bet)
        win = min(total, cap)
        line_win = win - scat_win
        spin_total = win
        if scat >= 3:
            nonlocal free_spins, retriggers
            free = SLOT.FREE_TRIGGER
            guard = 0
            while free > 0 and guard < 1000:
                free -= 1
                guard += 1
                free_spins += 1
                fpos = [q.byte() % 64 for _ in range(5)]
                for i in range(5):
                    pos_hist[i][fpos[i]] += 1
                w2, s2_, s2w = SLOT.evaluate(fpos, lines, 1, bet)
                l2 = (w2 - s2w) * SLOT.FREE_MULT
                spin_total += min(l2 + s2w, cap)
                if s2_ >= 3:
                    free += SLOT.FREE_TRIGGER
                    retriggers += 1
        return pos, spin_total, scat

    for _ in range(rounds):
        pos, win_total, scat = spin()
        base_pos0.append(pos[0])
        if scat >= 3:
            free_triggers += 1
        units_win = win_total / bet
        if win_total > 0:
            hit_rounds += 1
        if units_win > max_win_units:
            max_win_units = units_win
        if units_win == 0:
            buckets[0] += 1
        elif units_win < 1:
            buckets[1] += 1
        elif units_win < 5:
            buckets[2] += 1
        elif units_win < 20:
            buckets[3] += 1
        elif units_win < 50:
            buckets[4] += 1
        elif units_win < 100:
            buckets[5] += 1
        else:
            buckets[6] += 1
        nets.append(units_win - 1.0)
    wagers = [1.0] * rounds

    fin, rtp_f = summarize_financial(nets, wagers, bankroll, SLOT_THEORY_RTP, alpha, "SLOT")
    findings = [rtp_f]
    # 5×64 停位卡方（把 5 列 64 格合并成一次检验，总自由度 5×63=315）
    n_spins_all = sum(pos_hist[0])
    counts = [c for reel in pos_hist for c in reel]
    probs = [1.0 / (5 * 64)] * (5 * 64)
    # 逐格期望 = 总观测数 / 320；总观测数 = 5×spins，故每格期望 = spins/64
    pos_f, pos_tab = chi2_test_finding(
        "FAIR-SLOT-POS", "随机映射", "老虎机 5 列停位均匀性（5×64 格）",
        "统计付费转+免费转的全部停位（每列 0..63），检验是否严格均匀（字节 % 64）。",
        counts, probs, alpha, [f"r{r}c{c}" for r in range(5) for c in range(64)],
        "若不合格：停位映射/取字节方式有偏，某些停位过多或过少。")
    pos_tab["spins_counted"] = n_spins_all
    findings.append(pos_f)

    ac = RA.t_outcome_lag1(base_pos0, alpha).to_dict()
    ac = _rename_finding(ac, "FAIR-SLOT-AC", "序列独立性")
    ac["name"] = "老虎机第 1 列停位 lag-1 自相关"
    findings.append(ac)
    run = RA.t_outcome_runs(base_pos0, alpha, theory_mid=31.5).to_dict()
    run = _rename_finding(run, "FAIR-SLOT-RUN", "序列独立性")
    run["name"] = "老虎机第 1 列停位高低游程检验"
    findings.append(run)

    details = {
        "lines": lines, "bet_credits": bet,
        "free_triggers": free_triggers,
        "free_trigger_rate_pct": free_triggers / rounds * 100.0 if rounds else 0.0,
        "retriggers": retriggers,
        "free_spins_total": free_spins,
        "hit_rounds": hit_rounds,
        "hit_rate_pct": hit_rounds / rounds * 100.0 if rounds else 0.0,
        "max_win_units": max_win_units,
        "return_buckets_units": {
            "0": buckets[0], "0~1": buckets[1], "1~5": buckets[2],
            "5~20": buckets[3], "20~50": buckets[4], "50~100": buckets[5],
            ">=100": buckets[6],
        },
    }
    return {
        "financial": fin,
        "details": details,
        "distributions": {"positions": pos_tab},
        "findings": findings,
    }


# ----------------------------------------------------------------- 百家乐
_BACC_VAL = [1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 0, 0, 0]   # A,2..9,10,J,Q,K


def _bac_total(cards: list[int]) -> int:
    return sum(_BACC_VAL[c >> 2] for c in cards) % 10


def _bac_need_banker(bt: int, p3_rank: int | None) -> bool:
    if p3_rank is None:
        return bt <= 5
    p3v = _BACC_VAL[p3_rank]
    if bt <= 2:
        return True
    if bt == 3:
        return p3v != 8
    if bt == 4:
        return 2 <= p3v <= 7
    if bt == 5:
        return 4 <= p3v <= 7
    if bt == 6:
        return p3v in (6, 7)
    return False


def _round_half_up(x: float) -> int:
    return int(math.floor(x + 0.5))


def sim_baccarat(q: ByteFeed, hands: int, bankroll: float, alpha: float) -> dict:
    stake = 100  # 注单位：100 信用点 = 1 注（避免免佣庄 6 点半赔在 1 点注上的取整失真）
    shoe: list[int] = []
    cut = 26
    reshuffles = 0
    rank_counts = [0] * 13
    suit_counts = [0] * 4
    res_counts = {"p": 0, "b": 0, "t": 0}
    pvb: list[int] = []          # P/B 序列（去掉和局），0=庄 1=闲
    first_color: list[int] = []  # 第一张牌颜色（红/黑），用于游程检验
    # 四个主注的每手净收益（注单位）
    bet_nets: dict[str, list[float]] = {k: [] for k in BAC_THEORY}
    # 牌靴级 Block 记账（审计 P1）：每完整牌靴各主注的净收益/总注；末靴为截断 Block
    shoe_nets: dict[str, list[float]] = {k: [] for k in BAC_THEORY}
    shoe_wagers: dict[str, list[float]] = {k: [] for k in BAC_THEORY}
    shoe_trunc: list[bool] = []
    cur_shoe_net: dict[str, float] = {k: 0.0 for k in BAC_THEORY}
    cur_shoe_wager: dict[str, float] = {k: 0.0 for k in BAC_THEORY}
    p3_count = 0
    b6_win = 0

    def close_bac_shoe_block(truncated: bool = False):
        appended = False
        for k in BAC_THEORY:
            if cur_shoe_wager[k] > 0:
                shoe_nets[k].append(cur_shoe_net[k])
                shoe_wagers[k].append(cur_shoe_wager[k])
                appended = True
            cur_shoe_net[k] = 0.0
            cur_shoe_wager[k] = 0.0
        if appended:
            shoe_trunc.append(truncated)   # 每次关闭均追加布尔值，与 shoe_nets/shoe_wagers 一一对应

    for _ in range(hands):
        if len(shoe) < cut:
            if shoe:
                close_bac_shoe_block()
            deck = [r * 4 + s for _ in range(8) for r in range(13) for s in range(4)]
            q.shuffle(deck)
            shoe = deck
            reshuffles += 1
        p = [shoe.pop()]
        b = [shoe.pop()]
        p.append(shoe.pop())
        b.append(shoe.pop())
        pt, bt = _bac_total(p), _bac_total(b)
        if pt < 8 and bt < 8:
            p3 = None
            if pt <= 5:
                p3 = shoe.pop()
                p.append(p3)
                pt = _bac_total(p)
                p3_count += 1
            if _bac_need_banker(bt, None if p3 is None else (p3 >> 2)):
                b.append(shoe.pop())
                bt = _bac_total(b)
        for c in p + b:
            rank_counts[c >> 2] += 1
            suit_counts[c & 3] += 1
        first_color.append(1 if (p[0] & 3) in (0, 1) else 0)   # S/H 一色，C/D 另一色 → 50/50
        res = "p" if pt > bt else ("b" if bt > pt else "t")
        res_counts[res] += 1
        if res != "t":
            pvb.append(1 if res == "p" else 0)
        if res == "b" and bt == 6:
            b6_win += 1

        # 四个主注（单位：1 注 = stake 信用点）
        ret_p = 2.0 if res == "p" else (1.0 if res == "t" else 0.0)
        if res == "b":
            b_comm_profit = _round_half_up(stake * 0.95) / stake
            b_free_profit = (_round_half_up(stake * 0.50) / stake) if bt == 6 else 1.0
            ret_bc = 1.0 + b_comm_profit
            ret_bf = 1.0 + b_free_profit
        else:
            ret_bc = ret_bf = (1.0 if res == "t" else 0.0)
        ret_t = 9.0 if res == "t" else 0.0
        bet_nets["player"].append(ret_p - 1.0)
        bet_nets["banker_comm"].append(ret_bc - 1.0)
        bet_nets["banker_free"].append(ret_bf - 1.0)
        bet_nets["tie"].append(ret_t - 1.0)
        cur_shoe_net["player"] += ret_p - 1.0
        cur_shoe_net["banker_comm"] += ret_bc - 1.0
        cur_shoe_net["banker_free"] += ret_bf - 1.0
        cur_shoe_net["tie"] += ret_t - 1.0
        for k in BAC_THEORY:
            cur_shoe_wager[k] += 1.0
    close_bac_shoe_block(truncated=_last_shoe_truncated(len(shoe), cut, "bac"))

    bet_fin = {}
    bet_findings = []
    bet_labels = {
        "player": "闲家 1:1", "banker_comm": "庄家·有佣 0.95:1",
        "banker_free": "庄家·免佣(默认，庄6点半赔)", "tie": "和局 8:1",
    }
    for side in ("player", "banker_comm", "banker_free", "tie"):
        nets = bet_nets[side]
        fin, fnd = summarize_financial(nets, [1.0] * hands, bankroll,
                                       BAC_THEORY[side], alpha, f"BAC-{side}",
                                       shoe_nets=shoe_nets[side],
                                       shoe_wagers=shoe_wagers[side],
                                       shoe_trunc=shoe_trunc)
        fnd = _rename_finding(fnd, f"FAIR-BAC-RTP-{side.upper()}", "RTP一致性")
        fnd["name"] = f"百家乐 {bet_labels[side]} RTP vs 理论"
        bet_fin[side] = fin
        bet_findings.append(fnd)

    # 主财务口径：默认台面（免佣庄）
    primary = "banker_free"
    fin = dict(bet_fin[primary])
    fin["primary_bet"] = primary
    fin["primary_bet_label"] = bet_labels[primary]
    fin["stake_credits"] = stake
    findings = list(bet_findings)

    out_counts = [res_counts["p"], res_counts["b"], res_counts["t"]]
    out_probs = [BAC_OUTCOME_THEORY["p"], BAC_OUTCOME_THEORY["b"], BAC_OUTCOME_THEORY["t"]]
    o_f, o_tab = chi2_test_finding(
        "FAIR-BAC-OUTCOME", "随机映射", "百家乐庄/闲/和结果频率 vs 理论",
        "统计 8 副牌照标准补牌规则得到的 P/B/T 频数 vs 无限牌靴理论概率。",
        out_counts, out_probs, alpha, ["player", "banker", "tie"],
        "若不合格：补牌规则或洗牌/发牌实现有偏。")
    findings.append(o_f)

    rk_f, rk_tab = chi2_test_finding(
        "FAIR-BAC-RANK", "随机映射", "百家乐发牌点数分布均匀性",
        "统计所有实际发出的牌（13 档点数）是否均匀（8 副牌每点 32 张）。",
        rank_counts, [1 / 13] * 13, alpha,
        ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"],
        "若不合格：洗牌/发牌映射有偏，某些点数偏多/偏少。")
    findings.append(rk_f)
    su_f, su_tab = chi2_test_finding(
        "FAIR-BAC-SUIT", "随机映射", "百家乐发牌花色分布均匀性",
        "统计所有实际发出的牌花色（4 档）是否均匀（8 副牌每花色 104 张）。",
        suit_counts, [0.25] * 4, alpha, ["S", "H", "C", "D"],
        "若不合格：洗牌映射存在花色偏置。")
    findings.append(su_f)

    ac = RA.t_outcome_lag1(pvb, alpha).to_dict()
    ac = _rename_finding(ac, "FAIR-BAC-AC", "序列独立性")
    ac["name"] = "百家乐 庄/闲 序列 lag-1 自相关（去和局）"
    findings.append(ac)
    run = RA.t_outcome_runs(first_color, alpha, theory_mid=0.5).to_dict()
    run = _rename_finding(run, "FAIR-BAC-RUN", "序列独立性")
    run["name"] = "百家乐 每手首牌颜色高低游程检验"
    findings.append(run)

    details = {
        "stake_credits": stake,
        "primary_bet": primary,
        "reshuffles": reshuffles,
        "player_win": res_counts["p"], "banker_win": res_counts["b"], "tie": res_counts["t"],
        "player_rate_pct": res_counts["p"] / hands * 100.0,
        "banker_rate_pct": res_counts["b"] / hands * 100.0,
        "tie_rate_pct": res_counts["t"] / hands * 100.0,
        "player_third_card_count": p3_count,
        "banker_6_win_count": b6_win,
        "shoe_blocks": len(shoe_nets["player"]),
        "shoe_trunc_blocks": sum(1 for t in shoe_trunc if t),
        "shoe_trunc_mask_len": len(shoe_trunc),
        "last_shoe_remaining": len(shoe),
        "bets": {k: bet_fin[k] for k in bet_fin},
    }
    return {
        "financial": fin,
        "details": details,
        "distributions": {"outcome": o_tab, "rank": rk_tab, "suit": su_tab},
        "findings": findings,
    }


# ----------------------------------------------------------------- 骰宝
def _dice_payout(d: list[int], bet: str) -> float:
    a, b, c = d
    s = a + b + c
    triple = (a == b == c)
    odd = (s % 2) == 1
    if bet == "big":
        return 2.0 if (11 <= s <= 17 and not triple) else 0.0
    if bet == "small":
        return 2.0 if (4 <= s <= 10 and not triple) else 0.0
    if bet == "odd":
        return 2.0 if (odd and not triple) else 0.0
    if bet == "even":
        return 2.0 if ((not odd) and not triple) else 0.0
    if bet == "triple":
        return 31.0 if triple else 0.0
    if bet == "sum4":
        return 51.0 if s == 4 else 0.0
    if bet == "sum17":
        return 51.0 if s == 17 else 0.0
    if bet == "sum5":
        return 31.0 if s == 5 else 0.0
    if bet == "sum16":
        return 31.0 if s == 16 else 0.0
    n = int(bet[1:])
    cnt = (1 if a == n else 0) + (1 if b == n else 0) + (1 if c == n else 0)
    return float(1 + cnt) if cnt > 0 else 0.0


# ----------------------------------------------------------------- 德州扑克
def eval7_category(cards: list[int]) -> int:
    """7 张牌最佳五张牌型类别 0..8（0 高牌 / 8 同花顺）。牌编码 = 点数*4+花色。"""
    rank_counts = [0] * 13
    suit_counts = [0] * 4
    suit_ranks = [[], [], [], []]
    for c in cards:
        r = c >> 2
        s = c & 3
        rank_counts[r] += 1
        suit_counts[s] += 1
        suit_ranks[s].append(r)
    flush_suit = -1
    for s in range(4):
        if suit_counts[s] >= 5:
            flush_suit = s
            break
    present = {r for r in range(13) if rank_counts[r] > 0}

    def has_straight(rset: set[int]) -> bool:
        for high in range(12, 3, -1):
            if all((high - k) in rset for k in range(5)):
                return True
        return {12, 0, 1, 2, 3}.issubset(rset)   # A-2-3-4-5

    if flush_suit >= 0 and has_straight(set(suit_ranks[flush_suit])):
        return 8
    cnt = sorted(rank_counts, reverse=True)
    if cnt[0] == 4:
        return 7
    if cnt[0] == 3 and cnt[1] >= 2:
        return 6
    if flush_suit >= 0:
        return 5
    if has_straight(present):
        return 4
    if cnt[0] == 3:
        return 3
    if cnt[0] == 2 and cnt[1] == 2:
        return 2
    if cnt[0] == 2:
        return 1
    return 0


def sim_holdem(q: ByteFeed, hands: int, bankroll: float, alpha: float) -> dict:
    cat_counts = [0] * 9
    rank_counts = [0] * 13
    suit_counts = [0] * 4
    cats: list[int] = []
    first_color: list[int] = []
    for _ in range(hands):
        deck = list(range(52))
        # 部分 Fisher-Yates：取前 7 张即均匀 7 张组合（与 fairness.test.js 2b 同口径）
        for k in range(7):
            j = k + q.rnd_int(52 - k)
            deck[k], deck[j] = deck[j], deck[k]
        hand = deck[:7]
        for c in hand:
            rank_counts[c >> 2] += 1
            suit_counts[c & 3] += 1
        first_color.append((hand[0] & 3) in (0, 1))
        cat = eval7_category(hand)
        cat_counts[cat] += 1
        cats.append(cat)

    probs = [HOLDEM_THEORY[i] for i in range(9)]
    cat_f, cat_tab = chi2_test_finding(
        "FAIR-HOLDEM-CAT", "随机映射", "德州扑克 7 张牌型分布 vs 理论",
        "统计 7 张牌最佳五张的牌型频率，对照 C(52,7) 精确组合概率做卡方检验。",
        cat_counts, probs, alpha, HOLDEM_NAMES,
        "若不合格：洗牌/牌型评估有偏，或随机流映射异常。")
    rk_f, rk_tab = chi2_test_finding(
        "FAIR-HOLDEM-RANK", "随机映射", "德州扑克发牌点数分布均匀性",
        "统计所有实际发出的牌（13 档点数）是否均匀（每点 4 张）。",
        rank_counts, [1 / 13] * 13, alpha,
        ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"],
        "若不合格：洗牌/取牌映射有偏。")
    su_f, su_tab = chi2_test_finding(
        "FAIR-HOLDEM-SUIT", "随机映射", "德州扑克发牌花色分布均匀性",
        "统计所有实际发出的牌花色（4 档）是否均匀（每花色 13 张）。",
        suit_counts, [0.25] * 4, alpha, ["S", "H", "C", "D"],
        "若不合格：洗牌映射存在花色偏置。")
    ac = RA.t_outcome_lag1(cats, alpha).to_dict()
    ac = _rename_finding(ac, "FAIR-HOLDEM-AC", "序列独立性")
    ac["name"] = "德州扑克每手牌型类别 lag-1 自相关"
    run = RA.t_outcome_runs(first_color, alpha, theory_mid=0.5).to_dict()
    run = _rename_finding(run, "FAIR-HOLDEM-RUN", "序列独立性")
    run["name"] = "德州扑克每手首牌颜色高低游程检验"
    findings = [cat_f, rk_f, su_f, ac, run]
    details = {
        "hand_type_counts": {HOLDEM_NAMES[i]: cat_counts[i] for i in range(9)},
        "note": "德州扑克为玩家对 NPC 牌局，不存在庄家 RTP/资金曲线口径；本游戏仅做牌型与牌面公平性检验。",
    }
    return {
        "financial": None,
        "details": details,
        "distributions": {"hand_type": cat_tab, "rank": rk_tab, "suit": su_tab},
        "findings": findings,
    }


# ----------------------------------------------------------------- 骰宝（正式实现）
def sim_dice(q: ByteFeed, hands: int, bankroll: float, alpha: float) -> dict:
    """与 dice.html 消费顺序一致：每局 3×rndInt(6) 结果 + 3×rndInt(2) 动画圈数
    （spinTo 的 turns = 3 + rndInt(2)，Promise.all 并发但字节队列顺序消费），
    约 12 B/局 + rndInt(6) 拒绝采样少量额外（审计 P2-3）。"""
    face_counts = [0] * 7
    sums: list[int] = []
    bet_returns = {k: 0.0 for k in DICE_BETS}
    bet_net_sum = {k: 0.0 for k in DICE_BETS}
    bet_net_sq = {k: 0.0 for k in DICE_BETS}
    nets_big: list[float] = []
    turns_hist = {3: 0, 4: 0}
    for _ in range(hands):
        d = [1 + q.rnd_int(6), 1 + q.rnd_int(6), 1 + q.rnd_int(6)]
        # 动画圈数（每颗骰子一次 rndInt(2)：3 或 4 圈），页面 spinTo 同款
        for _ in range(3):
            turns_hist[3 + q.rnd_int(2)] += 1
        for v in d:
            face_counts[v] += 1
        sums.append(d[0] + d[1] + d[2])
        for k in DICE_BETS:
            ret = _dice_payout(d, k)
            net = ret - 1.0
            bet_returns[k] += ret
            bet_net_sum[k] += net
            bet_net_sq[k] += net * net
            if k == "big":
                nets_big.append(net)

    fin, _ = summarize_financial(nets_big, [1.0] * hands, bankroll,
                                 DICE_THEORY_RTP["big"], alpha, "DICE")
    fin["primary_bet"] = "big"
    fin["primary_bet_label"] = "大 (11..17 非围骰) 1:1"
    findings = []

    # 15 个注位 RTP 与理论 z 检验
    bet_stats = {}
    n = hands
    for k in DICE_BETS:
        mean_net = bet_net_sum[k] / n
        var = max(0.0, bet_net_sq[k] / n - mean_net * mean_net)
        std = math.sqrt(var)
        total_net = bet_net_sum[k]
        total_wager = float(n)
        theory = DICE_THEORY_RTP[k]
        rtp = (total_net + total_wager) / total_wager
        expected_net = (theory - 1.0) * total_wager
        se = std * math.sqrt(n)
        z = (total_net - expected_net) / se if se > 0 else 0.0
        p = RA.norm_two_sided_p(z)
        verdict = "PASS" if p >= alpha else "FAIL"
        sev = RA.severity_from_p(p, alpha)
        bet_stats[k] = {
            "rtp_pct": rtp * 100.0, "theory_rtp_pct": theory * 100.0,
            "house_edge_pct": (1 - rtp) * 100.0,
            "z": z, "p": p, "verdict": verdict, "severity": sev,
            "std_net": std,
        }
        findings.append(_finding(
            f"FAIR-DICE-RTP-{k.upper()}", "RTP一致性", f"骰宝 {k} 注位 RTP vs 理论",
            "各注位长期实证返还率与 216 种等概率理论 RTP 的 z 检验。",
            f"RTP={rtp*100:.3f}%", f"z={z:+.3f}", f"p≥{alpha} 合格",
            verdict, sev,
            f"n={n}，RTP={rtp*100:.4f}%（理论 {theory*100:.4f}%），"
            f"std={std:.3f}，z={z:+.3f}，p={p:.3e}",
            "若显著偏离：赔付表或随机映射实现漂移。" if verdict == "FAIL" else ""))

    # 骰面均匀性（3 颗合并 6 档）
    die_f, die_tab = chi2_test_finding(
        "FAIR-DICE-DIE", "随机映射", "骰宝三骰点数分布均匀性",
        "统计 3×N 颗骰子的 1..6 面频数是否均匀（每面 1/6）。",
        face_counts[1:7], [1 / 6] * 6, alpha, ["1", "2", "3", "4", "5", "6"],
        "若不合格：rndInt(6) 拒绝采样或字节映射有偏。")
    findings.append(die_f)

    theo = RA.theoretical_sicbo_sum()
    probs = {s: theo[s] / 216.0 for s in range(3, 19)}
    sum_f, sum_tab = chi2_test_finding(
        "FAIR-DICE-SUM", "随机映射", "骰宝三骰和分布 vs 理论三角分布",
        "统计三骰和值 3..18 的频数 vs 216 种等概率的理论三角分布（卡方）。",
        [sums.count(s) for s in range(3, 19)], [probs[s] for s in range(3, 19)],
        alpha, [str(s) for s in range(3, 19)],
        "若不合格：骰子映射或随机源有偏。")
    findings.append(sum_f)
    ent = RA.t_outcome_entropy(sums, alpha, probs).to_dict()
    ent = _rename_finding(ent, "FAIR-DICE-ENT", "序列独立性")
    ent["name"] = "骰宝和值 Shannon 熵（对照理论分布）"
    findings.append(ent)
    ac = RA.t_outcome_lag1(sums, alpha).to_dict()
    ac = _rename_finding(ac, "FAIR-DICE-AC", "序列独立性")
    ac["name"] = "骰宝和值序列 lag-1 自相关"
    findings.append(ac)
    run = RA.t_outcome_runs(sums, alpha, theory_mid=10.5).to_dict()
    run = _rename_finding(run, "FAIR-DICE-RUN", "序列独立性")
    run["name"] = "骰宝和值高低游程检验（理论中位点 10.5）"
    findings.append(run)

    details = {
        "primary_bet": "big",
        "face_counts": {str(i): face_counts[i] for i in range(1, 7)},
        "spin_turns": dict(turns_hist),
        "animation_consumption_note": "每局 3×rndInt(6) 结果 + 3×rndInt(2) 动画圈数（与页面一致）",
        "bets": bet_stats,
    }
    return {
        "financial": fin,
        "details": details,
        "distributions": {"dice_face": die_tab, "sum": sum_tab},
        "findings": findings,
    }


SIMULATORS = {
    "blackjack": sim_blackjack,
    "slot": sim_slot,
    "baccarat": sim_baccarat,
    "dice": sim_dice,
    "holdem": sim_holdem,
}


# ----------------------------------------------------------------- 报告
def game_summary_row(name: str, res: dict) -> dict:
    fin = res.get("financial")
    findings = res["findings"]
    fails = [f["id"] for f in findings if f["verdict"] == "FAIL"]
    max_sev = "INFO"
    order = {s: i for i, s in enumerate(RA.SEV_ORDER)}
    for f in findings:
        if order[f["severity"]] > order[max_sev]:
            max_sev = f["severity"]
    row = {
        "game": name,
        "hands": res["hands"],
        "findings": len(findings),
        "fails": fails,
        "max_severity": max_sev,
        "verdict": _verdict_of(findings),
    }
    if fin:
        row.update({
            "rtp_pct": fin["rtp_pct"],
            "rtp_ci95_pct": fin["rtp_ci95_pct"],
            "theory_rtp_pct": fin["theory_rtp_pct"],
            "house_edge_pct": fin["house_edge_pct"],
            "rtp_z": fin["rtp_z"],
            "rtp_p": fin["rtp_p"],
            "variance_net_per_hand": fin["variance_net_per_hand"],
            "std_net_per_hand": fin["std_net_per_hand"],
            "max_drawdown_units": fin["max_drawdown_units"],
            "max_drawdown_pct_of_start": fin["max_drawdown_pct_of_start"],
        })
    return row


def _fmt_pct(x: float) -> str:
    return f"{x:.4f}%"


def render_markdown(rep: dict) -> str:
    cfg = rep["config"]
    src = rep["source"]
    lines = []
    lines.append("# 长稳公平性流水线报告")
    lines.append("")
    lines.append(f"- 生成时间：{rep['generated_iso']}")
    lines.append(f"- 工具版本：{rep['tool']} v{rep['tool_version']}")
    lines.append(f"- 样本规模：每游戏 **{cfg['hands']:,} 手**；游戏：{', '.join(cfg['games'])}")
    lines.append(f"- 随机源：`{src['type']}`；显著性水平 α={cfg['alpha']}（多项检验保守取值）")
    if src.get("type") == "fixed":
        lines.append(f"  - 固定种子：{src.get('seed_mode')} `{src.get('seed_text') or src.get('seed_hex')}`；"
                     f"材料 SHA-256 `{src.get('seed_material_sha256')}`")
    elif src.get("type") == "seedpool":
        lines.append(f"  - 种子池表：`{src.get('table')}`（SHA-256 `{src.get('table_sha256')}`），"
                     f"段号 **{src.get('segment')}** / {src.get('segments_total')}；"
                     f"段字节 {src.get('segment_bytes')} B；材料 SHA-256 `{src.get('seed_material_sha256')}`")
        lines.append(f"  - 复算：`py -3.12 fairness_pipeline.py --source fixed --seed-hex <见 JSON source.segment_hex>`")
    elif src.get("type") == "h743":
        lines.append(f"  - 真实串口：端口 `{src.get('port')}`，协议 `{src.get('proto')}`；"
                     f"拉取字节 {rep.get('h743_bytes_fetched', 0):,} B / {rep.get('h743_requests', 0)} 次请求")
        lines.append("  - 偏移零点：`offset_start/end_bytes` 以本次报告首个随机负载字节为 0 起算，"
                     "不含设备复位后 `$?STAT` 初始自检计数（如 512 B）；"
                     "设备最终 STAT = 初始自检计数 + 本次拉取总量")
    lines.append(f"- 注单位：每游戏以「1 次基础下注」为 1 注单位（21 点=1、老虎机=9 线×1、"
                 f"百家乐=100 信用点、骰宝=1）；起始资金 {cfg['bankroll_start']:.0f} 注单位")
    lines.append("")
    lines.append("## 一、总览")
    lines.append("")
    lines.append("| 游戏 | 手数 | RTP | 95% CI | 理论 RTP | 庄家优势 | RTP z | p | 每手方差 | 最大回撤(注) | 回撤/起始 | 最严重 | 结论 |")
    lines.append("|---|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---|---|")
    for g in cfg["games"]:
        row = rep["summary"]["games"][g]
        if "rtp_pct" in row:
            lines.append(
                f"| {g} | {row['hands']:,} | {row['rtp_pct']:.4f}% | "
                f"[{row['rtp_ci95_pct'][0]:.4f}%, {row['rtp_ci95_pct'][1]:.4f}%] | "
                f"{row['theory_rtp_pct']:.4f}% | {row['house_edge_pct']:.4f}% | "
                f"{row['rtp_z']:+.3f} | {row['rtp_p']:.3e} | "
                f"{row['variance_net_per_hand']:.4f} | {row['max_drawdown_units']:.2f} | "
                f"{row['max_drawdown_pct_of_start']:.2f}% | {row['max_severity']} | {row['verdict']} |")
        else:
            lines.append(
                f"| {g} | {row['hands']:,} | — | — | — | — | — | — | — | — | — | "
                f"{row['max_severity']} | {row['verdict']} |")
    lines.append("")
    lines.append(f"**总体结论：{rep['summary']['verdict']}** "
                 f"（发现项合计 {rep['summary']['findings_total']}；"
                 f"PASS={rep['summary']['verdict_counts']['PASS']}，"
                 f"FAIL={rep['summary']['verdict_counts']['FAIL']}）")
    if rep["summary"]["failed"]:
        lines.append("")
        lines.append("**未通过检验**：")
        for fid in rep["summary"]["failed"]:
            lines.append(f"- `{fid}`")
    lines.append("")

    lines.append("## 二、各游戏明细")
    lines.append("")
    for g in cfg["games"]:
        res = rep["games"][g]
        lines.append(f"### {g}")
        lines.append("")
        gsrc = res.get("source") or {}
        if gsrc.get("mode") == "shared_sequential":
            lines.append(
                f"- **真机字节**：拉取区间 {gsrc['offset_start_bytes']:,}→{gsrc['offset_end_bytes']:,}"
                f"（{gsrc['bytes_fetched']:,} B / {gsrc['requests']} 次请求）；"
                f"实际消费 {gsrc['bytes_consumed']:,} B；预取后丢弃尾部 "
                f"{gsrc['bytes_discarded_after_game']:,} B（不留给下一游戏）")
        fin = res.get("financial")
        if fin:
            lines.append(f"- **RTP**：{fin['rtp_pct']:.4f}%"
                         f"（95% CI {fin['rtp_ci95_pct'][0]:.4f}% ~ {fin['rtp_ci95_pct'][1]:.4f}%；"
                         f"理论 {fin['theory_rtp_pct']:.4f}%，庄家优势 {fin['house_edge_pct']:.4f}%）")
            lines.append(f"- **每手净收益**：均值 {fin['mean_net_per_hand']:+.5f} 注，"
                         f"方差 {fin['variance_net_per_hand']:.4f}，标准差 {fin['std_net_per_hand']:.4f}，"
                         f"平均注额 {fin['avg_wager_per_hand']:.4f} 注/手")
            lines.append(f"- **资金曲线（起始 {fin['bankroll_start']:.0f} 注）**："
                         f"期末 {fin['final_equity']:.2f}，最低 {fin['min_equity']:.2f}；"
                         f"最大回撤 **{fin['max_drawdown_units']:.2f} 注**"
                         f"（占起始 {fin['max_drawdown_pct_of_start']:.2f}% / 占峰值 {fin['max_drawdown_pct_of_peak']:.2f}%），"
                         f"发生于第 {fin['max_drawdown_peak_hand']:,} 手峰值 {fin['max_drawdown_peak_equity']:.2f} "
                         f"→ 第 {fin['max_drawdown_trough_hand']:,} 手谷值 {fin['max_drawdown_trough_equity']:.2f}")
            if fin.get("primary_bet_label"):
                lines.append(f"- 财务主口径注位：**{fin['primary_bet_label']}**")
        else:
            lines.append("- 无庄家资金口径（德州扑克仅做牌型与牌面公平性检验）。")
        d = res.get("details") or {}
        if g == "blackjack":
            lines.append(f"- 每手结果：赢 {d['round_win']}（{d['win_rate_pct']:.2f}%）/ "
                         f"输 {d['round_lose']}（{d['lose_rate_pct']:.2f}%）/ "
                         f"和 {d['round_push']}（{d['push_rate_pct']:.2f}%）；"
                         f"玩家黑杰克 {d['blackjack']}，爆牌手 {d['bust_hands']}，"
                         f"分牌 {d['splits']}，加倍 {d['doubles']}；重洗 {d['reshuffles']} 次")
        elif g == "slot":
            lines.append(f"- 免费转：触发 {d['free_triggers']} 次（{d['free_trigger_rate_pct']:.3f}%），"
                         f"再触发 {d['retriggers']}，免费转总数 {d['free_spins_total']}；"
                         f"命中率 {d['hit_rate_pct']:.2f}%，最大单局 {d['max_win_units']:.1f} × 总注")
        elif g == "baccarat":
            lines.append(f"- 结果分布：闲 {d['player_win']}（{d['player_rate_pct']:.3f}%）/ "
                         f"庄 {d['banker_win']}（{d['banker_rate_pct']:.3f}%）/ "
                         f"和 {d['tie']}（{d['tie_rate_pct']:.3f}%）；重洗 {d['reshuffles']} 次；"
                         f"闲补第三张 {d['player_third_card_count']} 次，庄 6 点赢 {d['banker_6_win_count']} 次")
            lines.append("")
            lines.append("| 主注 | RTP | 理论 | 庄家优势 | z | p | 结论 |")
            lines.append("|---|---:|---:|---:|---:|---:|---|")
            for side, lbl in (("player", "闲 1:1"), ("banker_comm", "庄·有佣 0.95:1"),
                              ("banker_free", "庄·免佣(默认)"), ("tie", "和 8:1")):
                bf = d["bets"][side]
                lines.append(f"| {lbl} | {bf['rtp_pct']:.4f}% | {bf['theory_rtp_pct']:.4f}% | "
                             f"{bf['house_edge_pct']:.4f}% | {bf['rtp_z']:+.3f} | {bf['rtp_p']:.3e} | "
                             f"{'PASS' if bf['rtp_p'] >= cfg['alpha'] else 'FAIL'} |")
        elif g == "dice":
            lines.append("")
            lines.append("| 注位 | RTP | 理论 | 庄家优势 | z | p | 结论 |")
            lines.append("|---|---:|---:|---:|---:|---:|---|")
            for k in DICE_BETS:
                bf = d["bets"][k]
                lines.append(f"| {k} | {bf['rtp_pct']:.4f}% | {bf['theory_rtp_pct']:.4f}% | "
                             f"{bf['house_edge_pct']:.4f}% | {bf['z']:+.3f} | {bf['p']:.3e} | "
                             f"{bf['verdict']} |")
        elif g == "holdem":
            hc = d["hand_type_counts"]
            lines.append("- 7 张牌型观测：" + "，".join(f"{k} {v}" for k, v in hc.items()))
        lines.append("")
        lines.append("| 检验 | 统计量 | 指标 | 结论 | 严重度 | 明细 |")
        lines.append("|---|---|---|---|---|---|")
        for f in res["findings"]:
            detail = (f.get("detail") or "").replace("|", "/")
            lines.append(f"| {f['id']} {f['name']} | {f['statistic']} | {f['metric']} | "
                         f"{f['verdict']} | {f['severity']} | {detail} |")
        lines.append("")

    lines.append("## 三、判定口径与边界")
    lines.append("")
    lines.append("- 判定：任何检验 `p<α` 记 FAIL；总体结论 FAIL 时进程退出码 1。默认 α=0.001（40+ 项检验取保守值）。"
                 "verdict 与 severity 分开：PASS 但 α≤p<0.1 的检验保留 **LOW** 弱提示（如本报告总览的"
                 "「最严重」列），LOW 不触发失败，仅提示该检验的统计信号处于临界区间。")
    lines.append("- SE 口径：21 点/百家乐以**完整牌靴为 Block**（靴内无放回抽样，逐手独立假设不成立），"
                 "SE=聚类稳健比率标准误 √(B/(B−1)·ΣU_b²)/ΣW_b（U_b=靴内残差，B=靴数，B<30 时回退每手口径并标注）；骰宝/老虎机为逐局独立，"
                 "沿用每手标准差/√n。每手方差与资金曲线最大回撤为描述性口径，不参与判级。")
    lines.append("- RTP/方差/回撤基于同一批随机流逐手记账；回撤为玩家资金曲线（起始资金 + 累计净收益，"
                 "不设破产截断）从历史峰值到随后谷值的最大跌幅，同时给出绝对注单位与占起始/占峰值百分比。")
    lines.append("- 理论 RTP：21 点=6 副 S17 基本策略（WoO 0.4026% 庄家优势）；老虎机=9 线标定基线"
                 " 93.98%（非解析解，3 组 100 万局均值）；百家乐=标准 8 副主注理论表；骰宝=216 种"
                 "等概率枚举；德州扑克=C(52,7) 精确组合概率。")
    lines.append("- **认证边界**：本报告只验证游戏映射、赔付实现与随机消费链路的统计公平性与长稳"
                 "收敛，**不是最小熵评估，也不构成 SP 800-90B 或任何博彩监管认证**。离线种子池"
                 "模式是确定性可复算的；不可预测性取决于种子材料保密与每会话换段。")
    lines.append("")
    return "\n".join(lines)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="长稳公平性流水线（10 万~100 万手 RTP/方差/回撤/统计检验）")
    ap.add_argument("--hands", type=int, default=100_000, help="每个游戏的手数（默认 100000）")
    ap.add_argument("--games", default=",".join(GAMES),
                    help="逗号分隔游戏子集：blackjack,slot,baccarat,dice,holdem")
    ap.add_argument("--source", choices=("seedpool", "fixed", "h743"), default="seedpool")
    ap.add_argument("--seed", default=None, help="fixed 模式文本种子（默认 fairness-pipeline-default-v1）")
    ap.add_argument("--seed-hex", default=None, help="fixed 模式十六进制种子材料（可复算 seedpool 段）")
    ap.add_argument("--h743-port", default=None, help="h743 模式串口（默认自动枚举 CH340）")
    ap.add_argument("--alpha", type=float, default=ALPHA_DEFAULT, help="显著性水平（默认 0.01）")
    ap.add_argument("--bankroll", type=float, default=DEFAULT_BANKROLL, help="起始资金（注单位，默认 1000）")
    ap.add_argument("--json", dest="json_path", default=None, help="JSON 报告输出路径")
    ap.add_argument("--md", dest="md_path", default=None, help="Markdown 报告输出路径")
    ap.add_argument("--out-dir", default=str(ROOT / "reports"),
                    help="未指定 --json/--md 时的输出目录（默认 reports/）")
    ap.add_argument("--quiet", action="store_true", help="不打印逐项报告，仅输出结论行")
    args = ap.parse_args(argv)

    games = [g.strip() for g in args.games.split(",") if g.strip()]
    bad = [g for g in games if g not in GAMES]
    if bad:
        ap.error(f"未知游戏: {bad}，可选: {', '.join(GAMES)}")
    if args.hands < 1:
        ap.error("--hands 必须 >= 1")
    if args.seed and args.seed_hex:
        ap.error("--seed 与 --seed-hex 不能同时指定")
    if args.source != "fixed" and (args.seed or args.seed_hex):
        ap.error("--seed/--seed-hex 仅用于 --source fixed")

    t0 = time.time()
    started = datetime.now()
    try:
        src = SourceManager(args.source, seed_text=args.seed, seed_hex=args.seed_hex,
                            h743_port=args.h743_port)
    except Exception as e:
        print(f"[fairness_pipeline] 初始化随机源失败：{e}", file=sys.stderr)
        return 2

    rep = {
        "tool": "fairness_pipeline.py",
        "tool_version": TOOL_VERSION,
        "generated_iso": started.isoformat(timespec="seconds"),
        "command": " ".join([Path(sys.argv[0]).name] + (argv if argv is not None else sys.argv[1:])),
        "config": {
            "hands": args.hands,
            "games": games,
            "source": args.source,
            "alpha": args.alpha,
            "bankroll_start": args.bankroll,
        },
        "source": src.base_info,
        "games": {},
        "summary": {},
    }

    for g in games:
        gt0 = time.time()
        stream, ginfo, closer = src.game_stream(g)
        q = ByteFeed(stream)
        try:
            res = SIMULATORS[g](q, args.hands, args.bankroll, args.alpha)
        except Exception as e:
            src.close()
            print(f"[fairness_pipeline] {g} 模拟失败：{type(e).__name__}: {e}", file=sys.stderr)
            return 2
        src.finish_game(ginfo, stream, q.consumed, closer)
        # verdict 与 severity 分开（审计 P2）：PASS 仍可能带 LOW 弱提示（α≤p<0.1），
        # 不再把 PASS 强制降级为 INFO 隐藏统计信号。
        res["hands"] = args.hands
        res["elapsed_s"] = round(time.time() - gt0, 3)
        res["source"] = ginfo
        res["verdict"] = _verdict_of(res["findings"])
        rep["games"][g] = res
        if not args.quiet:
            fin = res.get("financial")
            if fin:
                print(f"[{g}] {args.hands:,} 手 | RTP {fin['rtp_pct']:.4f}% "
                      f"(理论 {fin['theory_rtp_pct']:.4f}%, p={fin['rtp_p']:.3e}) | "
                      f"方差 {fin['variance_net_per_hand']:.3f} | "
                      f"最大回撤 {fin['max_drawdown_units']:.2f} 注 "
                      f"({fin['max_drawdown_pct_of_start']:.2f}%) | {res['verdict']} "
                      f"| {res['elapsed_s']:.2f}s", flush=True)
            else:
                print(f"[{g}] {args.hands:,} 手 | 公平性检验 {len(res['findings'])} 项 | "
                      f"{res['verdict']} | {res['elapsed_s']:.2f}s", flush=True)

    h743 = src.h743_stream
    if h743 is not None:
        rep["h743_bytes_fetched"] = h743.fetched
        rep["h743_requests"] = h743.requests
    src.close()
    rep["elapsed_s"] = round(time.time() - t0, 3)
    rep["finished_iso"] = datetime.now().isoformat(timespec="seconds")

    # 汇总
    all_findings = []
    rows = {}
    for g in games:
        res = rep["games"][g]
        all_findings.extend(res["findings"])
        rows[g] = game_summary_row(g, res)
    sev_counts = {s: 0 for s in RA.SEV_ORDER}
    for f in all_findings:
        sev_counts[f["severity"]] = sev_counts.get(f["severity"], 0) + 1
    failed = [f["id"] for f in all_findings if f["verdict"] == "FAIL"]
    verdict_counts = {"PASS": 0, "FAIL": 0, "WARN": 0}
    for f in all_findings:
        verdict_counts[f["verdict"]] = verdict_counts.get(f["verdict"], 0) + 1
    overall = "FAIL" if failed else _verdict_of(all_findings)
    rep["summary"] = {
        "games": rows,
        "findings_total": len(all_findings),
        "verdict_counts": verdict_counts,
        "severity_counts": sev_counts,
        "failed": failed,
        "verdict": overall,
    }

    json_path = Path(args.json_path) if args.json_path else Path(args.out_dir) / f"fairness_{args.hands}.json"
    md_path = Path(args.md_path) if args.md_path else Path(args.out_dir) / f"fairness_{args.hands}.md"
    for p in (json_path, md_path):
        if p.parent and str(p.parent) not in ("", "."):
            os.makedirs(p.parent, exist_ok=True)
    with open(json_path, "w", encoding="utf-8", newline="\n") as f:
        json.dump(rep, f, ensure_ascii=False, indent=2)
    with open(md_path, "w", encoding="utf-8", newline="\n") as f:
        f.write(render_markdown(rep))

    if not args.quiet:
        print("")
        print(f"总体结论: {overall} | 检验 {len(all_findings)} 项 "
              f"(PASS={verdict_counts['PASS']} FAIL={verdict_counts['FAIL']}) | "
              f"耗时 {rep['elapsed_s']:.2f}s")
        print(f"JSON: {json_path}")
        print(f"MD  : {md_path}")
        if failed:
            print("未通过: " + ", ".join(failed))
    else:
        print(f"fairness_pipeline: {overall} ({len(games)} games, {args.hands} hands each, "
              f"fails={len(failed)}, {rep['elapsed_s']:.2f}s)")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
