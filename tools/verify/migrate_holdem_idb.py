# -*- coding: utf-8 -*-
"""M4: texas_holdem.html 迁移到异步 IDB 钱包（并补上此前遗漏的 wallet 创建）。"""
import io

p = "texas_holdem.html"
s = io.open(p, encoding="utf-8").read()

def rep(old, new, cnt=1):
    global s
    n = s.count(old)
    assert n == cnt, f"预期 {cnt} 处，实际 {n} 处：{old[:70]!r}"
    s = s.replace(old, new)

# 1) script 标签
rep('<script src="core/random.js"></script>\n<script src="core/wallet.js"></script>\n',
    '<script src="core/random.js"></script>\n<script src="core/idb_store.js"></script>\n<script src="core/wallet.js"></script>\n')

# 2) wallet 创建（此前遗漏！holdem 里 wallet 未定义）+ ready 同步 + 恢复（跳过当前手局）
rep('''  function saveCredits(){ lsSet(LS.credits, credits); }''',
'''  function saveCredits(){ lsSet(LS.credits, credits); }
  /* 统一钱包（IndexedDB 原子账本 + localStorage 镜像）：
     - 首次运行按页面初值播种；就绪后以账本为准同步视图；
     - 启动只恢复「本游戏 + 已过租约（8s）」且不属于当前手局（G.heroTxs）的遗留
       PENDING——正在进行的牌局由刷新续局（restoreGame）接管。 */
  var wallet = new CasinoCore.Wallet("holdem", { seed: credits, cardSeed: cardBalance });
  wallet.ready.then(function () {
    credits = wallet.balance(); cardBalance = wallet.cardBalance();
    var skip = (G && G.heroTxs) ? G.heroTxs.slice() : [];
    return wallet.recover({ game: "holdem", minAgeMs: 8000, skipIds: skip });
  }).then(function (rec) {
    if (rec){
      credits = wallet.balance();
      if (typeof syncHeroStack === "function" && G && G.seats && G.seats.length && G.started) syncHeroStack();
      if (typeof renderAll === "function") renderAll();
    }
  });''')

# 3) applyAction → async
rep('''  function applyAction(idx, a){''', '''  async function applyAction(idx, a){''')
rep('''      var _t = wallet.bet(putIn);
      if (!_t){ cancelHand("msg.srcFail"); return; }   // 跨页把余额抽走等极端情形：整手取消退款''',
'''      var _t = await wallet.bet(putIn);
      if (!_t){ await cancelHand("msg.srcFail"); return; }   // 跨页把余额抽走等极端情形：整手取消退款''')
rep('''      applyAction(idx, a);
      renderAll();
      await afterAction();''',
'''      await applyAction(idx, a);
      renderAll();
      await afterAction();''')

# 4) postBlind → async
rep('''  function postBlind(s, amt){''', '''  async function postBlind(s, amt){''')
rep('''      var _b = wallet.bet(put);
      if (!_b){ cancelHand("msg.srcFail"); return; }''',
'''      var _b = await wallet.bet(put);
      if (!_b){ await cancelHand("msg.srcFail"); return; }''')
rep('''      postBlind(G.seats[sb], BLINDS.sb);
      postBlind(G.seats[bb], BLINDS.bb);''',
'''      await postBlind(G.seats[sb], BLINDS.sb);
      await postBlind(G.seats[bb], BLINDS.bb);''')

# 5) cancelHand → async + await
rep('''  function cancelHand(hintKey){''', '''  async function cancelHand(hintKey){''')
rep('''    for (var _i = 0; _i < _ids.length; _i++) credits = wallet.refundById(_ids[_i]);''',
    '''    for (var _i = 0; _i < _ids.length; _i++) credits = await wallet.refundById(_ids[_i]);''')
rep('''      logEvent("error", G.dealErr);
      cancelHand(classifyError(e));
      return;''',
'''      logEvent("error", G.dealErr);
      await cancelHand(classifyError(e));
      return;''')
rep('''    if (cont.length > 1 && G.board.length < 5){ cancelHand("msg.dataBad"); return; }''',
    '''    if (cont.length > 1 && G.board.length < 5){ await cancelHand("msg.dataBad"); return; }''')
rep('''      logEvent("error", G.dealErr);
      cancelHand(classifyError(e));             // 取消本手、退还筹码、稍后重试；绝不用本地随机''',
'''      logEvent("error", G.dealErr);
      await cancelHand(classifyError(e));             // 取消本手、退还筹码、稍后重试；绝不用本地随机''')

# 6) settle：await closeRound
rep('''    credits = wallet.closeRound(G.heroTxs, _ret);''',
    '''    credits = await wallet.closeRound(G.heroTxs, _ret);''')

# 7) handleBankrupt → async（topup 走账本）
rep('''  function handleBankrupt(){
    if (credits > 0) return;''',
'''  async function handleBankrupt(){
    if (credits > 0) return;''')
rep('''    credits = START_CREDITS; saveCredits();
    statBroke += 1; lsSet(LS.broke, statBroke);''',
'''    credits = await wallet.setTo(START_CREDITS, "TOPUP");
    saveCredits();
    statBroke += 1; lsSet(LS.broke, statBroke);''')

# 8) 存取款 → 账本原子互转
rep('''  function depositCard(){
    var amt = _cardAmount(); if (amt < 0) amt = credits; amt = Math.min(amt, Math.floor(credits));
    if (!(amt > 0)) return;
    credits -= amt; cardBalance += amt; cardLastDir = "in";
    if (cardAmtEl) cardAmtEl.value = String(amt);
    saveCredits(); lsSet(LS.card, cardBalance); syncHeroStack(); renderAll();
  }
  function withdrawCard(){
    var amt = _cardAmount(); if (amt < 0) amt = cardBalance; amt = Math.min(amt, Math.floor(cardBalance));
    if (!(amt > 0)) return;
    cardBalance -= amt; credits += amt; cardLastDir = "out";
    if (cardAmtEl) cardAmtEl.value = String(amt);
    saveCredits(); lsSet(LS.card, cardBalance); syncHeroStack(); renderAll();
  }''',
'''  async function depositCard(){
    var amt = _cardAmount(); if (amt < 0) amt = credits; amt = Math.min(amt, Math.floor(credits));
    if (!(amt > 0)) return;
    var _tr = await wallet.transferCard("in", amt);         /* 积分→卡 原子互转 */
    if (!_tr.ok) return;
    credits = _tr.credits; cardBalance = _tr.card; cardLastDir = "in";
    if (cardAmtEl) cardAmtEl.value = String(amt);
    saveCredits(); lsSet(LS.card, cardBalance); syncHeroStack(); renderAll();
  }
  async function withdrawCard(){
    var amt = _cardAmount(); if (amt < 0) amt = cardBalance; amt = Math.min(amt, Math.floor(cardBalance));
    if (!(amt > 0)) return;
    var _tr = await wallet.transferCard("out", amt);        /* 卡→积分 原子互转 */
    if (!_tr.ok) return;
    credits = _tr.credits; cardBalance = _tr.card; cardLastDir = "out";
    if (cardAmtEl) cardAmtEl.value = String(amt);
    saveCredits(); lsSet(LS.card, cardBalance); syncHeroStack(); renderAll();
  }''')

io.open(p, "w", encoding="utf-8", newline="").write(s)
print("texas_holdem.html 迁移完成")
