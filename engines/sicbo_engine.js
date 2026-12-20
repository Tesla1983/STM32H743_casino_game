/* =====================================================================
 *  casino core — sicbo 引擎：骰宝结算（从 dice.html 抽出）
 * ---------------------------------------------------------------------
 *  纯函数、无 DOM 依赖，可在 Node 单测里直接跑
 *  （tools/verify/sicbo_engine.test.js）。
 *
 *  赔付口径（与规则卡一致，rate = 净赔率）：
 *    大/小/单/双 1:1（围骰时大小单双通吃）
 *    围骰 30:1 · 和4/和17 50:1 · 和5/和16 30:1
 *    单点 f1..f6 按 1:1 逐颗计（两颗 2:1、三颗 3:1）
 *
 *  返回 payout = 返还额（含本金）；本金在投掷时已扣，故 payout=0 即输。
 * ===================================================================== */
window.CasinoCore = window.CasinoCore || {};
(function () {
  "use strict";

  function settleOf(dice, bets) {
    var a = dice[0], b = dice[1], c = dice[2];
    var sum = a + b + c;
    var triple = (a === b && b === c);
    var odd = (sum % 2) === 1;
    var payout = 0;                       // 返还额（含本金）；本金在投掷时已扣
    var hits = {};                        // 供 UI 统计中奖注位

    function win(key, rate) {             // rate = 净赔率（1:1 → 1）
      var v = bets[key] || 0;
      if (v > 0) { payout += v * (1 + rate); hits[key] = rate; }
    }

    if (!triple) {
      if (sum >= 4 && sum <= 10) win("small", 1);
      if (sum >= 11 && sum <= 17) win("large", 1);
      if (odd) win("odd", 1); else win("even", 1);
    }
    for (var n = 1; n <= 6; n++) {
      var cnt = (a === n ? 1 : 0) + (b === n ? 1 : 0) + (c === n ? 1 : 0);
      if (cnt > 0) win("f" + n, cnt);
    }
    if (triple) win("triple", 30);
    if (sum === 4) win("sum4", 50);
    if (sum === 17) win("sum17", 50);
    if (sum === 5) win("sum5", 30);
    if (sum === 16) win("sum16", 30);

    return { dice: [a, b, c], sum: sum, triple: triple, odd: odd, payout: payout, hits: hits };
  }

  CasinoCore.sicbo = { settleOf: settleOf };
})();
