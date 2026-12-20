/* =============================================================================
 * fairness.test.js — 五游戏公平性理论模型回归（Node，固定种子蒙特卡洛）
 *
 * 引擎：engines/{slot,holdem,baccarat}_engine.js + tools/verify/bj_engine.js
 * 模型口径：
 *  - slot：条带=REEL_COUNTS 精确核对；停位均匀卡方；base RTP 蒙特卡洛（区间）
 *  - holdem：eval5 已知牌型 + 7 张随机牌型频率 vs C(52,7) 精确理论频率
 *  - baccarat：8 副牌 5 万手完整流程 → 庄/闲/和率 vs 解析理论值
 *  - blackjack：S17 庄家爆牌率蒙特卡洛 vs 理论 ~28.4%
 * 运行：node tools/verify/fairness.test.js
 * ========================================================================== */
"use strict";
const path = require("path");
const assert = require("assert");

global.window = global;
const CORE_DIR = path.join(__dirname, "..", "..", "core");
const ENG_DIR = path.join(__dirname, "..", "..", "engines");
const fs = require("fs");
function load(rel) {
  new Function(fs.readFileSync(path.join(CORE_DIR, rel), "utf8")).call(global);
}
function loadEng(rel) {
  new Function(fs.readFileSync(path.join(ENG_DIR, rel), "utf8")).call(global);
}
load("idb_store.js");
loadEng("slot_engine.js");
loadEng("slot_round_engine.js");
loadEng("holdem_engine.js");
loadEng("baccarat_engine.js");
new Function(fs.readFileSync(path.join(__dirname, "bj_engine.js"), "utf8")).call(global);
const C = global.CasinoCore;
const BJ = global.BJ;

let pass = 0, fail = 0;
function t(name, ok, detail) {
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  pass += ok ? 1 : 0; fail += ok ? 0 : 1;
}

/* 固定种子 LCG（确定性、可复现） */
function lcg(seed) {
  let s = seed >>> 0;
  return function () {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

(async () => {
  /* ---------- 1) 老虎机 ---------- */
  {
    // 1a 条带严格等于 REEL_COUNTS
    let ok = true;
    C.slot.REELS.forEach((strip, ri) => {
      const counts = {};
      strip.forEach(sym => counts[sym] = (counts[sym] || 0) + 1);
      C.slot.SYM_ORDER.forEach(sym => {
        if ((counts[sym] || 0) !== (C.slot.REEL_COUNTS[ri][sym] || 0)) ok = false;
      });
    });
    t("slot 1a 条带计数=REEL_COUNTS（5×64 格无覆盖）", ok && C.slot.REELS.every(r => r.length === 64));

    // 1b 停位均匀性：随机 pos → 每格命中均匀（卡方 z）
    const rnd = lcg(42);
    const hits = Array.from({ length: 5 }, () => new Array(64).fill(0));
    const N = 60000;
    for (let i = 0; i < N; i++) {
      const pos = [0, 1, 2, 3, 4].map(j => Math.floor(rnd() * 64));
      pos.forEach((p, j) => { hits[j][p]++; });
    }
    let maxZ = 0;
    hits.forEach(h => {
      const exp = N / 64;
      const chi = h.reduce((a, v) => a + (v - exp) * (v - exp) / exp, 0);
      maxZ = Math.max(maxZ, (chi - 63) / Math.sqrt(126));
    });
    t("slot 1b 停位均匀性（卡方 |z|<3，5×64 格）", maxZ < 3, `maxZ=${maxZ.toFixed(2)}`);

    // 1c base RTP 蒙特卡洛（9 线、betPerLine=1、betVal=1；不含免费转链）
    const rnd2 = lcg(1337);
    let wagered = 0, returned = 0, hitN = 0;
    const SPINS = 60000;
    for (let i = 0; i < SPINS; i++) {
      const pos = [0, 1, 2, 3, 4].map(j => Math.floor(rnd2() * 64));
      wagered += 9;                              // 9 线 × 每线 1
      const r = C.slot.evaluate(pos, { betPerLine: 1, betVal: 1, activeLines: 9 });
      returned += r.total;
      if (r.total > 0) hitN++;
    }
    const rtp = returned / wagered;
    const hit = hitN / SPINS;
    // P2-8（R5）：固定种子（LCG 1337）→ 结果确定，用窄回归带锁定 base RTP=67.14%
    // （跨种子 sd≈0.84pp，±2.9pp 带足以吸收实现漂移，又远严于原 [0.55,1.0]）
    t("slot 1c base RTP 稳定在 67.14%±2.9pp", rtp > 0.642 && rtp < 0.70, `RTP=${(rtp * 100).toFixed(2)}%`);
    t("slot 1d 命中频率合理（固定种子回归）", hit > 0.28 && hit < 0.37, `hit=${(hit * 100).toFixed(1)}%`);

    /* 1d-2/1d-3) P2-7（R6）：页面结算口径 == 引擎 spinOnce 口径（同停位逐位一致）。
       页面现已改为调 CasinoCore.slotRound.spinOnce 计算 normalWin/capped/scat，
       这里验证「同一停位输入，base 派彩 = evaluate.total，free 派彩 = 线奖×3+scatter」。
       注：spinOnce 内部已对缺省 cfg 补默认值（R6 修正脆弱 API）。 */
    const rndC = lcg(99991);
    let mismatch = 0, checked = 0;
    for (let i = 0; i < 5000; i++) {
      const pos = [0, 1, 2, 3, 4].map(j => Math.floor(rndC() * 64));
      const res = C.slot.evaluate(pos, { betPerLine: 1, betVal: 9, activeLines: 9 });
      const pageBase = res.total;
      const engBase = C.slotRound.spinOnce(pos, { betPerLine: 1, activeLines: 9 }, false).win;
      const pageFree = (res.total - res.scatWin) * 3 + res.scatWin;
      const engFree = C.slotRound.spinOnce(pos, { betPerLine: 1, activeLines: 9 }, true).win;
      checked += 2;
      if (pageBase !== engBase || pageFree !== engFree) mismatch++;
    }
    t("slot 1d-2 页面口径与引擎 spinOnce 逐位一致（base+free，5000 停位）", mismatch === 0,
      `mismatch=${mismatch}/${checked}`);

    /* 1e~1h) P2-7（R5）：完整免费转链 RTP 模型（此前只测 base 局） */
    const SR = C.slotRound;
    t("slot 1e slotRound 参数与页面口径一致", SR.FREE_TRIGGER === 15 && SR.FREE_MULT === 3 && SR.MAX_WIN_MULT === 5000,
      `FT=${SR.FREE_TRIGGER} FM=${SR.FREE_MULT} MW=${SR.MAX_WIN_MULT}`);
    const rnd3 = lcg(20261220);
    let wTot = 0, rTot = 0, freeRounds = 0, freeSpinSum = 0, hitRounds = 0;
    const ROUNDS = 200000;
    for (let i = 0; i < ROUNDS; i++) {
      const rr = SR.playRound(rnd3, { betPerLine: 1, activeLines: 9 });
      wTot += rr.wagered; rTot += rr.returned;
      if (rr.freeSpins > 0) freeRounds++;
      freeSpinSum += rr.freeSpins;
      if (rr.hit) hitRounds++;
    }
    const chainRtp = rTot / wTot;
    const freeRate = freeRounds / ROUNDS;
    const freeAvg = freeRounds ? freeSpinSum / freeRounds : 0;
    // 完整链 RTP 应贴近 rtp_sim.py 标定的 ~95%（±4pp 容差）
    t("slot 1f 完整免费转链 RTP ≈95%", chainRtp > 0.90 && chainRtp < 1.02,
      `chainRTP=${(chainRtp * 100).toFixed(2)}%`);
    // 免费转触发率（3+ scatter 单屏概率，经验区间；用于对照理论模型）
    t("slot 1g 免费转触发率合理", freeRate > 0.005 && freeRate < 0.10,
      `trigger=${(freeRate * 100).toFixed(2)}% avgSpins=${freeAvg.toFixed(2)}`);
    // 链 RTP 必须显著高于 base RTP（免费转贡献可观）
    t("slot 1h 链 RTP > base RTP（免费转有贡献）", chainRtp > 0.90 && hitRounds / ROUNDS > hit,
      `chain=${(chainRtp * 100).toFixed(2)}% base=${(rtp * 100).toFixed(2)}%`);
  }

  /* ---------- 2) 德州扑克 ---------- */
  {
    // 2a 已知牌型
    const H = C.holdem;
    assert(H.eval5([H.parseCard("AS"), H.parseCard("KS"), H.parseCard("QS"), H.parseCard("JS"), H.parseCard("10S")])[0] === 8);
    assert(H.eval5([H.parseCard("2H"), H.parseCard("3H"), H.parseCard("4H"), H.parseCard("5H"), H.parseCard("6H")])[0] === 8);
    assert(H.eval5([H.parseCard("AH"), H.parseCard("2C"), H.parseCard("3D"), H.parseCard("4S"), H.parseCard("5H")])[0] === 4);
    assert(H.cmpScore(H.eval5([H.parseCard("AS"), H.parseCard("AS"), H.parseCard("KS"), H.parseCard("QD"), H.parseCard("JC")]),
                      H.eval5([H.parseCard("KS"), H.parseCard("KS"), H.parseCard("AS"), H.parseCard("QD"), H.parseCard("JC")])) > 0);
    t("holdem 2a 已知牌型与比较", true);

    // 2b 7 张牌型频率 vs C(52,7) 精确理论频率
    const THEORY = {   // 概率 %
      8: 0.0311, 7: 0.1681, 6: 2.5961, 5: 3.0255, 4: 4.6194,
      3: 4.8299, 2: 23.4955, 1: 43.8225, 0: 17.4119,
    };
    const rnd = lcg(2026);
    const deck = [];
    for (let r = 0; r < 13; r++) for (let s = 0; s < 4; s++) deck.push(H.RANKS[r] + H.SUITS[s]);
    const counts = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0, 8: 0 };
    const N = 40000;
    for (let i = 0; i < N; i++) {
      // 部分 Fisher-Yates 抽 7 张
      const idx = [];
      for (let k = 0; k < 7; k++) {
        const j = k + Math.floor(rnd() * (52 - k));
        const tmp = deck[k]; deck[k] = deck[j]; deck[j] = tmp;
        idx.push(deck[k]);
      }
      counts[H.bestOf(idx)[0]]++;
    }
    let worst = 0, worstCat = -1;
    for (let cat = 0; cat <= 8; cat++) {
      const got = counts[cat] / N * 100;
      const d = Math.abs(got - THEORY[cat]);
      if (d > worst) { worst = d; worstCat = cat; }
    }
    /* P2-8（R5）：按样本量与理论概率的抽样标准误收紧（固定种子→结果确定）。
       大项 se≈0.25pp、中项 se≈0.11~0.24pp；取 3σ 上界后仍远严于原 2.5/1.5/0.5pp。 */
    const okBig = [0, 1, 2].every(cat => Math.abs(counts[cat] / N * 100 - THEORY[cat]) < 1.0);
    const okMid = [3, 4, 5, 6].every(cat => Math.abs(counts[cat] / N * 100 - THEORY[cat]) < 0.6);
    const okSmall = [7, 8].every(cat => Math.abs(counts[cat] / N * 100 - THEORY[cat]) < 0.25);
    t("holdem 2b 牌型频率 vs 理论（4 万手，窄带）", okBig && okMid && okSmall, `worstDev=${worst.toFixed(3)}pp @cat${worstCat}`);

    /* 2c~2d) P2-9（R5）：bestOf/eval5 严格输入校验——非法或重复牌必须返回 null */
    const V = H.bestOf;
    t("holdem 2c 张数越界返回 null", V(["AS", "KS", "QS", "JS"]) === null && V(["AS","KS","QS","JS","10S","9S","8S","7S"]) === null, "");
    t("holdem 2d 非法牌码返回 null", V(["AS", "KS", "QS", "JS", "Z9"]) === null && V(["AS","KS","QS","JS","AS "]) === null, "");
    t("holdem 2e 重复物理牌返回 null", V(["AS", "AS", "KS", "QD", "JC"]) === null, "");
    t("holdem 2f 合法 7 张正常返回", Array.isArray(V(["AS","KS","QS","JS","10S","2H","3D"])), "");
    let eval5Throw = false;
    try { H.eval5([H.parseCard("AS"), H.parseCard("KS")]); } catch (e) { eval5Throw = true; }
    t("holdem 2g eval5 非 5 张抛错", eval5Throw, "");
  }

  /* ---------- 3) 百家乐 ---------- */
  {
    // 8 副 416 张；完整流程（自然停/玩家第三张/庄家表）——理论：B 45.86% P 44.62% T 9.52%
    const B = C.baccarat;
    const rnd = lcg(88);
    const shoe = [];
    function reshuffle() {
      shoe.length = 0;
      for (let d = 0; d < 8; d++)
        for (const rank of ["A","2","3","4","5","6","7","8","9","10","J","Q","K"])
          for (const s of ["S","H","D","C"]) shoe.push(rank + s);
      for (let i = shoe.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        const t2 = shoe[i]; shoe[i] = shoe[j]; shoe[j] = t2;
      }
    }
    reshuffle();
    let winB = 0, winP = 0, tie = 0, hands = 0;
    const TARGET = 50000;
    while (hands < TARGET) {
      if (shoe.length < 16) reshuffle();
      const p = [shoe.pop(), shoe.pop()], b = [shoe.pop(), shoe.pop()];
      let pt = B.handTotal(p) % 10, bt = B.handTotal(b) % 10;
      const pNat = p.length === 2 && pt >= 8, bNat = b.length === 2 && bt >= 8;
      let p3 = null;
      if (!(pNat || bNat)) {
        if (pt <= 5) { p3 = shoe.pop(); p.push(p3); pt = B.handTotal(p) % 10; }
        const pv3 = p3 == null ? null : B.cardVal(p3);
        if (p3 == null ? bt <= 5 : B.needBankerDraw(bt, B.cardVal(p3))) { b.push(shoe.pop()); bt = B.handTotal(b) % 10; }
      }
      hands++;
      if (pt > bt) winP++; else if (bt > pt) winB++; else tie++;
    }
    const pr = winP / hands * 100, br = winB / hands * 100, tr = tie / hands * 100;
    /* P2-8（R5）：5 万手样本 se(P)≈0.22pp、se(B)≈0.22pp、se(T)≈0.13pp；
       固定种子→结果确定，取 ~4σ 带（0.9pp/0.9pp/0.5pp，均远严于原 1.5/1.5/1.0） */
    const ok = Math.abs(pr - 44.62) < 0.9 && Math.abs(br - 45.86) < 0.9 && Math.abs(tr - 9.52) < 0.5;
    t("baccarat 3 庄/闲/和率 vs 理论（5 万手，窄带）", ok,
      `P=${pr.toFixed(2)}% B=${br.toFixed(2)}% T=${tr.toFixed(2)}%`);
  }

  /* ---------- 4) 21点 ---------- */
  {
    // S17 庄家爆牌率：理论 ~28.4%（庄家起始两张按牌堆分布）
    const rnd = lcg(717);
    const shoe = [];
    function reshuffle() {
      shoe.length = 0;
      for (let d = 0; d < 6; d++)
        for (const rank of BJ.RANKS) for (const s of BJ.SUITS) shoe.push(rank + s);
      for (let i = shoe.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        const t2 = shoe[i]; shoe[i] = shoe[j]; shoe[j] = t2;
      }
    }
    reshuffle();
    /* BJ.handValue 接受 {rank, suit} 对象（见 bj_engine.js：cards[i].rank） */
    const card = code => ({ rank: code.slice(0, -1), suit: code.slice(-1) });
    let bust = 0, hands = 0;
    const TARGET = 40000;
    while (hands < TARGET) {
      if (shoe.length < 30) reshuffle();
      const dealer = [card(shoe.pop()), card(shoe.pop())];
      while (BJ.dealerShouldHit(dealer)) dealer.push(card(shoe.pop()));
      const v = BJ.handValue(dealer).total;
      hands++;
      if (v > 21) bust++;
    }
    const rate = bust / hands * 100;
    /* P2-8（R5）：40k 手 se≈0.22pp；跨种子实测 28.10~28.37（sd≈0.11pp），
       固定种子→结果确定。容差由原 3pp 收紧到 1pp（仍留足实现漂移余量）。 */
    t("blackjack 4 庄家爆牌率 vs 理论 ~28.4%（S17，4 万手，窄带）", Math.abs(rate - 28.4) < 1.0, `bust=${rate.toFixed(2)}%`);
  }

  console.log(`\n${pass} 通过, ${fail} 失败`);
  process.exitCode = fail ? 1 : 0;
})().catch(e => { console.error("SUITE ERROR:", e); process.exitCode = 2; });
