# -*- coding: utf-8 -*-
"""M4: slot_machine.html 迁移到异步 IDB 钱包。"""
import io

p = "slot_machine.html"
s = io.open(p, encoding="utf-8").read()

def rep(old, new, cnt=1):
    global s
    n = s.count(old)
    assert n == cnt, f"预期 {cnt} 处，实际 {n} 处：{old[:70]!r}"
    s = s.replace(old, new)

# 1) script 标签
rep('<script src="core/wallet.js"></script>\n',
    '<script src="core/idb_store.js"></script>\n<script src="core/wallet.js"></script>\n')

# 2) wallet 初始化：播种 + ready 同步视图 + 异步恢复
rep('''  /* 统一钱包：交易流水 + 幂等结算。启动只恢复「本游戏 + 已过租约（8s）」的
     遗留 PENDING（崩溃/刷新遗留的注金退回），绝不碰别的游戏的牌局。 */
  var wallet = new CasinoCore.Wallet("slot");
  (function(){
    var rec = wallet.recover({ game: "slot", minAgeMs: 8000 });
    if (rec) credits = wallet.balance();
  })();''',
'''  /* 统一钱包（IndexedDB 原子账本 + localStorage 镜像）：
     - 首次运行用页面初值播种（credits；卡余额由镜像/默认 0 播种）；
     - 就绪后以账本为准同步视图；
     - 启动只恢复「本游戏 + 已过租约（8s）」的遗留 PENDING，绝不碰别的游戏的牌局。 */
  var wallet = new CasinoCore.Wallet("slot", { seed: credits });
  wallet.ready.then(function () {
    credits = wallet.balance();
    if (typeof cardBalance === "number") cardBalance = wallet.cardBalance();
    if (typeof updateHUD === "function") updateHUD();
    return wallet.recover({ game: "slot", minAgeMs: 8000 });
  }).then(function (rec) {
    if (rec){ credits = wallet.balance(); if (typeof updateHUD === "function") updateHUD(); }
  });''')

# 3) persistWallet 不再直接写 credits 镜像（账本负责余额镜像），只写奖池/银行卡
rep('  function persistWallet(){ lsSave(LS_CREDITS, credits); lsSave(LS_JACKPOT, jackpot); lsSave(LS_CARD, cardBalance); }',
    '  /* credits 镜像由统一账本维护（IDB 事务后回写）；此处只落奖池与银行卡 */\n'
    '  function persistWallet(){ lsSave(LS_JACKPOT, jackpot); lsSave(LS_CARD, cardBalance); }')

# 4) 调试奖池派发 → 账本 adjust
rep('''    payout: function(){
      var paid = payoutJackpot();
      credits += paid;
      persistWallet();
      updateHUD();''',
'''    payout: async function(){
      var paid = payoutJackpot();
      credits = await wallet.adjust(paid, "JACKPOT");   /* 账本原子入账 */
      persistWallet();
      updateHUD();''')

# 5) 存取款/救济 → 账本原子互转
rep('''  function depositCard(){
    if (spinning || freeSpinsLeft > 0) return;
    var amt = _cardAmount();
    if (amt < 0) amt = credits;                        // 空框＝全部
    amt = Math.min(amt, Math.floor(credits));          // 超额自动截到可用积分，不再点了没反应
    if (!(amt > 0)) return;
    credits -= amt; cardBalance += amt;
    cardLastDir = "in";
    if (cardAmtEl) cardAmtEl.value = String(amt);      // 框里保留本次实际存入的金额
    persistWallet(); updateHUD();
  }''',
'''  async function depositCard(){
    if (spinning || freeSpinsLeft > 0) return;
    var amt = _cardAmount();
    if (amt < 0) amt = credits;                        // 空框＝全部
    amt = Math.min(amt, Math.floor(credits));          // 超额自动截到可用积分，不再点了没反应
    if (!(amt > 0)) return;
    var _tr = await wallet.transferCard("in", amt);    /* 积分→卡 原子互转 */
    if (!_tr.ok) return;
    credits = _tr.credits; cardBalance = _tr.card;
    cardLastDir = "in";
    if (cardAmtEl) cardAmtEl.value = String(amt);      // 框里保留本次实际存入的金额
    persistWallet(); updateHUD();
  }''')

rep('''  function withdrawCard(){
    if (spinning || freeSpinsLeft > 0) return;
    var amt = _cardAmount();
    if (amt < 0) amt = cardBalance;                    // 空框＝全部
    amt = Math.min(amt, Math.floor(cardBalance));      // 超额自动截到卡内余额
    if (!(amt > 0)) return;
    cardBalance -= amt; credits += amt;
    cardLastDir = "out";''',
'''  async function withdrawCard(){
    if (spinning || freeSpinsLeft > 0) return;
    var amt = _cardAmount();
    if (amt < 0) amt = cardBalance;                    // 空框＝全部
    amt = Math.min(amt, Math.floor(cardBalance));      // 超额自动截到卡内余额
    if (!(amt > 0)) return;
    var _tr = await wallet.transferCard("out", amt);   /* 卡→积分 原子互转 */
    if (!_tr.ok) return;
    credits = _tr.credits; cardBalance = _tr.card;
    cardLastDir = "out";''')

rep('''  function withdrawAllToContinue(){
    var amt = Math.floor(cardBalance);
    if (amt > 0){ credits += amt; cardBalance = 0; persistWallet(); }''',
'''  async function withdrawAllToContinue(){
    var amt = Math.floor(cardBalance);
    if (amt > 0){
      var _tr = await wallet.transferCard("out");      /* 卡内余额全部取出（原子） */
      if (_tr.ok){ credits = _tr.credits; cardBalance = _tr.card; persistWallet(); }
    }''')

# 6) 猜大小：await + 取数失败/不足时统一早退，不再绕开账本
rep('''    /* 统一钱包：押上 → 立刻按结果收口（猜中 2 倍 / 猜错 0——输也必须有终态） */
    var _gt = wallet.bet(stake);
    if (_gt){
      credits = wallet.settleById(_gt.id, win ? stake * 2 : 0);
    } else {
      credits -= stake;
      if (win) credits += stake * 2;
    }''',
'''    /* 统一钱包：押上 → 立刻按结果收口（猜中 2 倍 / 猜错 0——输也必须有终态） */
    var _gt = await wallet.bet(stake);
    if (!_gt){
      /* 账本判定余额不足（视图过期/跨页竞争）：本轮作废，不绕开账本 */
      _gmBusy = false; settling = false;
      if (gmRedBtn) gmRedBtn.disabled = false;
      if (gmBlackBtn) gmBlackBtn.disabled = false;
      updateHUD(); updateGambleUI();
      return;
    }
    credits = await wallet.settleById(_gt.id, win ? stake * 2 : 0);''')

# 7) doSpin：bet / refund / settle 全部 await
rep('''      var _bt = wallet.bet(wager);
      if (!_bt){''',
'''      var _bt = await wallet.bet(wager);
      if (!_bt){''')
rep('        credits = (spinTx ? wallet.refundById(spinTx.id) : credits + wager);  // 退还本局下注额（幂等）',
    '        credits = (spinTx ? await wallet.refundById(spinTx.id) : credits + wager);  // 退还本局下注额（幂等）')
rep('        credits = (spinTx ? wallet.settleById(spinTx.id, totalWin) : credits + totalWin);',
    '        credits = (spinTx ? await wallet.settleById(spinTx.id, totalWin) : credits + totalWin);')

io.open(p, "w", encoding="utf-8", newline="").write(s)
print("slot_machine.html 迁移完成")
