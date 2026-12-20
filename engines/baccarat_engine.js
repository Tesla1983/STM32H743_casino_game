/* =====================================================================
 *  casino core — baccarat 引擎：百家乐规则纯函数（从 baccarat.html 抽出）
 * ---------------------------------------------------------------------
 *  无 DOM 依赖，可在 Node 单测里直接跑（tools/verify/baccarat_engine.test.js）。
 *  覆盖：牌值/点数、庄家补牌表（RM0433 无关，标准百家乐第三张牌规则）、
 *  对子判定、主注与附加注（闲对/庄对/幸运六）结算，有佣与免佣两种台面。
 * ===================================================================== */
window.CasinoCore = window.CasinoCore || {};
(function () {
  "use strict";

  /* 赔付表（与规则卡一致；整数百分比避免浮点误差） */
  var PAY = {
    B: 95,        // 有佣台：庄赢按 95% 派彩（5% 佣金）
    CF_B6: 50,    // 免佣台：庄以 6 点赢只赔 50%（0.5:1），其余庄赢满赔
    T: 8,         // 和 8:1
    PAIR: 11,     // 对子 11:1（闲对 / 庄对）
    L6_2: 12,     // 幸运六：庄以 6 点赢且只用两张牌 12:1
    L6_3: 20      // 幸运六：庄以 6 点赢且补了第三张 20:1
  };

  function cardVal(c) {
    var r = c.slice(0, -1);
    if (r === "A") return 1;
    if (r === "10" || r === "J" || r === "Q" || r === "K") return 0;
    return parseInt(r, 10);
  }

  function handTotal(cs) {
    var s = 0;
    for (var i = 0; i < cs.length; i++) s += cardVal(cs[i]);
    return s % 10;
  }

  /* 庄家第三张补牌表：闲不补牌时 p3 传 null */
  function needBankerDraw(bt, p3) {
    if (p3 == null) return bt <= 5;
    if (bt <= 2) return true;
    if (bt === 3) return p3 !== 8;
    if (bt === 4) return p3 >= 2 && p3 <= 7;
    if (bt === 5) return p3 >= 4 && p3 <= 7;
    if (bt === 6) return p3 === 6 || p3 === 7;
    return false;
  }

  /* 对子 = 头两张牌【牌面点数相同】（10/J/Q/K 按牌面判对，不看 0 点牌值） */
  function pairOf(cs) {
    if (!cs || cs.length < 2) return false;
    return cs[0].slice(0, -1) === cs[1].slice(0, -1);
  }

  /* 结算纯函数：只依赖牌面点数、注额与台面模式快照 h.cf。
     返回 credit = 本金退还 + 净赢（注额在发牌前已整笔扣掉）。 */
  function settleOf(h, bs) {
    var pp = bs.pp || 0, bp = bs.bp || 0, l6 = bs.l6 || 0;
    var total = bs.p + bs.b + bs.t + pp + bp + l6;
    var res = (h.pt > h.bt) ? "p" : (h.bt > h.pt) ? "b" : "t";
    var cf = (h.cf === 1) ? 1 : 0;
    var credit = 0, bProfit = 0;
    if (res === "p") {
      credit = bs.p * 2;
    } else if (res === "b") {
      // 按比例派彩取最近整数（Math.round）：避免小额注被系统性少赔
      bProfit = cf ? (h.bt === 6 ? Math.round(bs.b * PAY.CF_B6 / 100) : bs.b)
                   : Math.round(bs.b * PAY.B / 100);
      credit = bs.b + bProfit;
    } else {
      credit = bs.p + bs.b + bs.t * (PAY.T + 1);
    }
    var ppWin = (pp > 0) && pairOf(h.p);
    if (ppWin) credit += pp * (PAY.PAIR + 1);
    var bpWin = (bp > 0) && pairOf(h.b);
    if (bpWin) credit += bp * (PAY.PAIR + 1);
    var l6Rate = (l6 > 0 && res === "b" && h.bt === 6) ? (h.b.length === 2 ? PAY.L6_2 : PAY.L6_3) : 0;
    if (l6Rate) credit += l6 * (l6Rate + 1);
    return { res: res, credit: credit, net: credit - total, total: total, cf: cf,
             bProfit: bProfit, ppWin: ppWin, bpWin: bpWin, l6Rate: l6Rate };
  }

  CasinoCore.baccarat = {
    PAY: PAY, cardVal: cardVal, handTotal: handTotal,
    needBankerDraw: needBankerDraw, pairOf: pairOf, settleOf: settleOf
  };
})();
