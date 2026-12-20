/* =============================================================================
 * slot_engine.js — 老虎机核心引擎（纯逻辑，与 UI 解耦）
 *
 * 抽自 slot_machine.html 内联实现（2026-12-20 第四轮审计阶段4）。
 * 与 rtp_sim.py / REEL_COUNTS / PAY 常量逐字一致，RTP 口径以 rtp_sim.py 标定为准。
 * 纯函数、无 DOM、无随机——停位由调用方注入（生产接 H743 熵，测试用固定种子）。
 * ========================================================================== */
window.CasinoCore = window.CasinoCore || {};
(function () {
  "use strict";

  var WILD = "wild", SCAT = "scatter";
  var SYM_ORDER = ["seven", "diamond", "bell", "bar", "cherry", "lemon", "star", "wild", "scatter"];

  /* 每轮 64 格、各符号数量（总数须=64）。越靠右 7 略多 -> 制造"差一点"的悬念。 */
  var REEL_COUNTS = [
    {seven:2,diamond:3,bell:4,bar:6,cherry:15,lemon:16,star:14,wild:2,scatter:2},
    {seven:2,diamond:3,bell:5,bar:7,cherry:14,lemon:15,star:13,wild:3,scatter:2},
    {seven:3,diamond:4,bell:5,bar:7,cherry:14,lemon:14,star:12,wild:3,scatter:2},
    {seven:2,diamond:3,bell:5,bar:7,cherry:14,lemon:15,star:14,wild:2,scatter:2},
    {seven:3,diamond:4,bell:6,bar:8,cherry:14,lemon:14,star:12,wild:1,scatter:2}
  ];

  /* 与 Python 端算法一致：多重集 + 与 64 互质步长 31 均匀落位（全排列）。 */
  function buildReel(counts) {
    var bag = [];
    SYM_ORDER.forEach(function (sym) {
      var n = counts[sym] || 0;
      for (var i = 0; i < n; i++) bag.push(sym);
    });
    var STEP = 31;
    var strip = new Array(64);
    for (var i = 0; i < 64; i++) strip[i] = bag[(i * STEP) % 64];
    return strip;
  }
  var REELS = REEL_COUNTS.map(buildReel);

  /* 每条线 = 5 个滚轮各自取哪一行(0=上,1=中,2=下) */
  var LINES = [
    [1,1,1,1,1],[0,0,0,0,0],[2,2,2,2,2],
    [0,1,2,1,0],[2,1,0,1,2],
    [0,0,1,2,2],[2,2,1,0,0],
    [1,0,0,0,1],[1,2,2,2,1]
  ];

  /* 每条线 3/4/5 连赔率（× betPerLine）；与 rtp_sim.py 一致 */
  var PAY = {
    seven:[31,118,590], diamond:[14,58,295], bell:[11,31,118],
    bar:[7,17,90], cherry:[7,14,58], lemon:[3,11,47], star:[3,11,47]
  };
  var SCAT_PAY = {3:2, 4:9, 5:46};   /* × 总 bet */

  function gridFrom(pos) {
    var g = [[], [], []];
    for (var r = 0; r < 3; r++) {
      for (var i = 0; i < 5; i++) {
        g[r][i] = REELS[i][((pos[i] - (1 - r)) % 64 + 64) % 64];  // r=1->pos, r=0->pos-1, r=2->pos+1
      }
    }
    return g;
  }

  /* 扩展 WILD：仅「中间三列的中行」出现 WILD 时整列（除 SCATTER）视为 WILD */
  function expandWilds(g) {
    var e = [[], [], []];
    for (var i = 0; i < 5; i++) {
      var hasWild = (i >= 1 && i <= 3) && (g[1][i] === WILD);
      for (var r = 0; r < 3; r++) {
        e[r][i] = (hasWild && g[r][i] !== SCAT) ? WILD : g[r][i];
      }
    }
    return e;
  }

  function evalLine(g, line, betPerLine) {
    var target = null, matched = 0;
    for (var i = 0; i < 5; i++) {
      var s = g[line[i]][i];
      if (s === WILD) { matched++; }
      else if (s === SCAT) { break; }
      else if (target === null) { target = s; matched++; }
      else if (s === target) { matched++; }
      else break;
    }
    if (matched >= 3) {
      var sym = (target === null) ? "seven" : target;   /* 全 wild 按最高赔 */
      return PAY[sym][matched - 3] * betPerLine;
    }
    return 0;
  }

  /* evaluate(pos, opts)：opts = {betPerLine, betVal, activeLines} */
  function evaluate(pos, opts) {
    opts = opts || {};
    var betPerLine = opts.betPerLine || 1;
    var betVal = opts.betVal || 1;
    var N = opts.activeLines != null ? opts.activeLines : LINES.length;
    var g = expandWilds(gridFrom(pos));
    var total = 0, winLines = [];
    for (var li = 0; li < N; li++) {
      var w = evalLine(g, LINES[li], betPerLine);
      if (w > 0) { total += w; winLines.push(li); }
    }
    var scat = 0;
    for (var r = 0; r < 3; r++) for (var i = 0; i < 5; i++) if (g[r][i] === SCAT) scat++;
    var scatWin = 0;
    if (scat >= 3) {
      scatWin = (SCAT_PAY[scat] || SCAT_PAY[5]) * betVal;
      total += scatWin;
    }
    return { total: total, winLines: winLines, scat: scat, scatWin: scatWin };
  }

  CasinoCore.slot = {
    WILD: WILD, SCAT: SCAT, SYM_ORDER: SYM_ORDER, REEL_COUNTS: REEL_COUNTS,
    buildReel: buildReel, REELS: REELS, LINES: LINES, LINES_N: LINES.length,
    PAY: PAY, SCAT_PAY: SCAT_PAY,
    gridFrom: gridFrom, expandWilds: expandWilds, evalLine: evalLine, evaluate: evaluate
  };
})();
