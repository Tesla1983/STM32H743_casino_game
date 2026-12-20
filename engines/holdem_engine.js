/* =============================================================================
 * holdem_engine.js — 德州扑克牌力评估引擎（纯逻辑，与 UI 解耦）
 *
 * 抽自 texas_holdem.html 内联实现（2026-12-20 第四轮审计阶段4）。
 * 牌力 score 口径：[类别0-8, ...踢脚]，类别与 HAND_NAMES 一致
 * （0 高牌 / 1 一对 / 2 两对 / 3 三条 / 4 顺子 / 5 同花 / 6 葫芦 / 7 四条 / 8 同花顺）。
 * 纯函数、无 DOM、无随机。
 * ========================================================================== */
window.CasinoCore = window.CasinoCore || {};
(function () {
  "use strict";

  var RANKS = ["2","3","4","5","6","7","8","9","10","J","Q","K","A"];
  var SUITS = ["S","H","C","D"];
  var CARD_RE = /^(10|[2-9]|J|Q|K|A)[SHCD]$/;

  function parseCard(code) {
    if (!CARD_RE.test(code)) throw new Error("DATA:bad card");
    return { r: RANKS.indexOf(code.slice(0, -1)), s: SUITS.indexOf(code.slice(-1)) };
  }

  function eval5(cs) {
    if (!cs || cs.length !== 5) throw new Error("eval5: need exactly 5 cards");
    var rs = cs.map(function (c) { return c.r; }).sort(function (a, b) { return b - a; });
    var flush = cs.every(function (c) { return c.s === cs[0].s; });
    var counts = {}, uniq = [];
    rs.forEach(function (r) { counts[r] = (counts[r] || 0) + 1; if (uniq.indexOf(r) < 0) uniq.push(r); });
    var groups = Object.keys(counts).map(Number).sort(function (a, b) {
      return counts[b] - counts[a] || b - a;
    });
    var straight = -1;
    if (uniq.length === 5) {
      if (uniq[0] - uniq[4] === 4) straight = uniq[0];
      else if (uniq[0] === 12 && uniq[1] === 3 && uniq[2] === 2 && uniq[3] === 1 && uniq[4] === 0)
        straight = 3;                                   /* A-2-3-4-5 */
    }
    var g0 = groups[0], g1 = groups[1];
    if (flush && straight >= 0) return [8, straight];
    if (counts[g0] === 4) return [7, g0, g1];
    if (counts[g0] === 3 && counts[g1] === 2) return [6, g0, g1];
    if (flush) return [5].concat(uniq);
    if (straight >= 0) return [4, straight];
    if (counts[g0] === 3) return [3, g0].concat(uniq.filter(function (r) { return r !== g0; }));
    if (counts[g0] === 2 && counts[g1] === 2)
      return [2, Math.max(g0, g1), Math.min(g0, g1)].concat(
        uniq.filter(function (r) { return r !== g0 && r !== g1; }));
    if (counts[g0] === 2) return [1, g0].concat(uniq.filter(function (r) { return r !== g0; }));
    return [0].concat(uniq);
  }

  function cmpScore(a, b) {
    var n = Math.max(a.length, b.length);
    for (var i = 0; i < n; i++) { var x = a[i] || 0, y = b[i] || 0; if (x !== y) return x - y; }
    return 0;
  }

  /* 评估给定手牌（5/6/7 张）的最佳 5 张组合。
     P2-9（R5）严格校验：牌码必须合法、物理牌不得重复、张数必须 5/6/7；
     任何异常**显式返回 null**（不再静默跳过非法牌——那会让"损坏/重复牌"算出
     看似有效的牌型，在结算中是危险信号）。调用方对 null 已有兜底（|| [0]）。 */
  function bestOf(codes) {
    if (!codes || codes.length < 5 || codes.length > 7) return null;
    var cs = [], seen = {};
    for (var k = 0; k < codes.length; k++) {
      var code = codes[k];
      if (typeof code !== "string" || !CARD_RE.test(code)) return null;   /* 非法牌码 → 拒绝 */
      if (seen[code]) return null;                                       /* 物理牌重复 → 拒绝 */
      seen[code] = 1;
      cs.push(parseCard(code));
    }
    var n = cs.length;
    var best = null;
    for (var mask = 0; mask < (1 << n); mask++) {
      var bits = 0, five = [];
      for (var i = 0; i < n; i++) {
        if (mask & (1 << i)) { bits++; five.push(cs[i]); }
      }
      if (bits !== 5) continue;
      var sc = eval5(five);
      if (!best || cmpScore(sc, best) > 0) best = sc;
    }
    return best;
  }

  CasinoCore.holdem = { RANKS: RANKS, SUITS: SUITS, CARD_RE: CARD_RE, parseCard: parseCard, eval5: eval5, cmpScore: cmpScore, bestOf: bestOf };
})();
