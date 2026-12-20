/* =============================================================================
 * slot_round_engine.js — 老虎机「整局 + 免费转链」纯函数模型
 * ---------------------------------------------------------------------
 * R5 审计 P2-7：此前的 fairness 测试只跑了基础局 evaluate()，无法验证「含免费
 * 转链的整体 RTP（~95%）」。本模块把完整一局的资金口径抽成纯函数：
 *
 *   spinOnce(pos, cfg)      —— 单次旋转：线奖（免费转期 ×FREE_MULT）+ scatter 派彩
 *                              + 单局封顶；返回 {baseWin, lineWin, scatWin, capped, scat}
 *   playRound(rngFn, cfg)   —— 从一次「付费旋转」起完整投注：基础局若触发 ≥3 SCATTER
 *                              则进入免费转链（15 次，期间线奖 ×3，scatter 派彩不乘，
 *                              再触发可续转，直至免转数为 0）；返回 {wagered, returned,
 *                              freeSpins, hit}
 *
 * 口径与 slot_machine.html 的 holdSpin 结算段逐字对应（线奖 ×FREE_MULT，scatter
 * 派彩不乘，封顶 MAX_WIN_MULT×总注，JACKPOT 不属于常规 RTP 不计入）。
 * 参数 FREE_TRIGGER / FREE_MULT / MAX_WIN_MULT / SCATTER 阈值统一由本模块导出，
 * 页面与测试共用，杜绝两处维护一套规则。
 * 纯函数、无 DOM；停位由调用方注入（生产接 H743 熵，测试用固定种子 LCG）。
 * ========================================================================== */
window.CasinoCore = window.CasinoCore || {};
(function () {
  "use strict";

  var S = CasinoCore.slot;
  if (!S) throw new Error("slot_round_engine: need CasinoCore.slot loaded first");

  /* ---- 规则常量（页面与测试共用） ---- */
  var FREE_TRIGGER = 15;      // ≥3 scatter → 15 次免费转
  var FREE_MULT = 3;          // 免费转期间线奖 ×3（scatter 派彩不乘）
  var MAX_WIN_MULT = 5000;    // 单局封顶 = 5000 × 总注（不含 JACKPOT）
  var SCAT_MIN = 3;           // scatter 触发/派彩门槛

  function defaultCfg(cfg) {
    cfg = cfg || {};
    return {
      betPerLine: cfg.betPerLine != null ? cfg.betPerLine : 1,
      activeLines: cfg.activeLines != null ? cfg.activeLines : S.LINES_N,
      FREE_TRIGGER: cfg.FREE_TRIGGER != null ? cfg.FREE_TRIGGER : FREE_TRIGGER,
      FREE_MULT: cfg.FREE_MULT != null ? cfg.FREE_MULT : FREE_MULT,
      MAX_WIN_MULT: cfg.MAX_WIN_MULT != null ? cfg.MAX_WIN_MULT : MAX_WIN_MULT
    };
  }
  function totalBet(cfg) { return cfg.activeLines * cfg.betPerLine; }

  /* 单次旋转的派彩（不含 JACKPOT）。isFree 决定线奖是否 ×FREE_MULT。
     内部补默认 cfg：直接调用时即便漏传 FREE_MULT/activeLines 也得到确定结果
     （此前漏传会 0*undefined=NaN，属脆弱 API，R6 修正）。 */
  function spinOnce(pos, cfg, isFree) {
    cfg = defaultCfg(cfg);
    var res = S.evaluate(pos, { betPerLine: cfg.betPerLine, betVal: totalBet(cfg), activeLines: cfg.activeLines });
    var lineWin = res.total - res.scatWin;
    if (isFree) lineWin *= cfg.FREE_MULT;
    var win = lineWin + res.scatWin;
    var cap = cfg.MAX_WIN_MULT * totalBet(cfg), capped = false;
    if (win > cap) { win = cap; capped = true; }
    return { win: win, lineWin: lineWin, scatWin: res.scatWin, scat: res.scat, capped: capped };
  }

  /* 完整一局：一次付费旋转 + 可能的免费转链。
     rngFn() → [0,1) 均匀随机；用于抽停位（生产传 H743 熵，测试传 LCG）。
     返回 { wagered, returned, baseWin, freeSpinWin, freeSpins, hit }。
     wagered 仅计付费旋转（免费转不扣注）。 */
  function playRound(rngFn, cfg) {
    cfg = defaultCfg(cfg);
    var wag = totalBet(cfg);
    var pos = [0, 1, 2, 3, 4].map(function () { return Math.floor(rngFn() * 64); });
    var base = spinOnce(pos, cfg, false);
    var returned = base.win, freeWin = 0, freeLeft = 0, freeTotal = 0;

    if (base.scat >= SCAT_MIN) freeLeft += cfg.FREE_TRIGGER;
    /* 防御：极端参数下免转可能无限续；上限 5000 次封顶（远超真机，仅防死循环） */
    var guard = 0;
    while (freeLeft > 0 && guard < 5000) {
      guard++;
      freeLeft--; freeTotal++;
      var fpos = [0, 1, 2, 3, 4].map(function () { return Math.floor(rngFn() * 64); });
      var fr = spinOnce(fpos, cfg, true);
      freeWin += fr.win;
      if (fr.scat >= SCAT_MIN) freeLeft += cfg.FREE_TRIGGER;   /* 免费转中再触发：续转 */
    }
    returned += freeWin;
    return { wagered: wag, returned: returned, baseWin: base.win, freeSpinWin: freeWin,
             freeSpins: freeTotal, hit: returned > 0 };
  }

  CasinoCore.slotRound = {
    FREE_TRIGGER: FREE_TRIGGER, FREE_MULT: FREE_MULT, MAX_WIN_MULT: MAX_WIN_MULT, SCAT_MIN: SCAT_MIN,
    totalBet: totalBet, spinOnce: spinOnce, playRound: playRound
  };
})();
