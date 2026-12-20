# -*- coding: utf-8 -*-
"""M4: blackjack.html 迁移到异步 IDB 钱包（筹码下单改走 wallet.bet + placedTxs）。"""
import io

p = "blackjack.html"
s = io.open(p, encoding="utf-8").read()

def rep(old, new, cnt=1):
    global s
    n = s.count(old)
    assert n == cnt, f"预期 {cnt} 处，实际 {n} 处：{old[:70]!r}"
    s = s.replace(old, new)

# 1) script 标签
rep('<script src="core/random.js"></script>\n<script src="core/wallet.js"></script>\n',
    '<script src="core/random.js"></script>\n<script src="core/idb_store.js"></script>\n<script src="core/wallet.js"></script>\n')

# 2) wallet 初始化：播种 + placedTxs + ready 同步 + 恢复（跳过本手 txs）
rep('''  /* 统一钱包：一轮一册（roundTxs）。筹码逐个下注时已扣走注金，deal 时登记流水；
     保险/加倍/分牌实扣走 wallet.bet；结算/取消/刷新退款统一 closeRound 收口（ret 已含本金返还）。
     快照级 roundSettled 标志保证收口只做一次（与百家乐 applySettle 同口径）。 */
  var wallet = new CasinoCore.Wallet("blackjack");
  var roundTxs = [];
  var roundSettled = false;''',
'''  /* 统一钱包（IndexedDB 原子账本 + localStorage 镜像）：一轮一册（roundTxs）。
     逐筹码下注走 wallet.bet（每枚一枚 PENDING，记入 placedTxs）；发牌时并入
     roundTxs；保险/加倍/分牌实扣走 wallet.bet 并追加进 roundTxs；结算/取消/
     刷新退款统一 closeRound 收口（ret 已含本金返还，账本内整局幂等，
     与百家乐 applySettle 同口径）。 */
  var wallet = new CasinoCore.Wallet("blackjack", { seed: credits });
  var roundTxs = [];
  var roundSettled = false;
  var placedTxs = [];            /* 下注阶段逐筹码下注的流水 id（PENDING，未开牌） */
  wallet.ready.then(function () {
    credits = wallet.balance(); cardBalance = wallet.cardBalance();
    var skip = [];
    try { var _raw = loadHand(); if (_raw && Array.isArray(_raw.txs)) skip = _raw.txs.slice(); } catch (e) {}
    return wallet.recover({ game: "blackjack", minAgeMs: 8000, skipIds: skip });
  }).then(function (rec) {
    if (rec){ credits = wallet.balance(); if (typeof updateHUD === "function") updateHUD(); }
  });''')

# 3) placeBet → async，走 wallet.bet
rep('''  function placeBet(){
    if (!bettingOpen()){ setHintKey("msg.inplay"); return; }
    var d = CHIP_TIERS[chipIdx];
    if (bet.main + d > MAX_SPOT){
      setHintKey("bet.max");
      var spot = document.querySelector(".bspot.main");
      if (spot){ spot.classList.add("max-flash"); setTimeout(function(){ spot.classList.remove("max-flash"); }, 450); }
      return;
    }
    if (credits < d){ setHintKey("nc.title"); return; }
    credits -= d;
    lsSave(LS.credits, credits);
    bet.main += d;
    playSfx("chip");
    updateHUD();
    setVerdict(tt("verdict.place"));
  }''',
'''  async function placeBet(){
    if (!bettingOpen()){ setHintKey("msg.inplay"); return; }
    var d = CHIP_TIERS[chipIdx];
    if (bet.main + d > MAX_SPOT){
      setHintKey("bet.max");
      var spot = document.querySelector(".bspot.main");
      if (spot){ spot.classList.add("max-flash"); setTimeout(function(){ spot.classList.remove("max-flash"); }, 450); }
      return;
    }
    /* 统一钱包：逐筹码下注 = 一枚一枚真实扣款的 PENDING 流水（账本事务内校验余额） */
    var _pt = await wallet.bet(d);
    if (!_pt){ setHintKey("nc.title"); return; }
    placedTxs.push(_pt.id);
    credits = wallet.balance();
    bet.main += d;
    playSfx("chip");
    updateHUD();
    setVerdict(tt("verdict.place"));
  }''')

# 4) undoBet → async（退掉最后一枚的流水）
rep('''  function undoBet(){
    if (!bettingOpen()){ setHintKey("msg.inplay"); return; }
    if (bet.main <= 0) return;
    var d = Math.min(CHIP_TIERS[chipIdx], bet.main);
    bet.main -= d;
    credits += d;
    lsSave(LS.credits, credits);
    playSfx("chip");
    updateHUD();
  }''',
'''  async function undoBet(){
    if (!bettingOpen()){ setHintKey("msg.inplay"); return; }
    if (bet.main <= 0) return;
    var d = Math.min(CHIP_TIERS[chipIdx], bet.main);
    var _id = placedTxs.pop();
    if (_id) credits = await wallet.refundById(_id);       /* 退掉最后一枚的 PENDING 流水 */
    else credits = await wallet.adjust(d, "UNDO_BET");     /* 旧态兜底：无流水记录时走账本调整 */
    bet.main -= d;
    playSfx("chip");
    updateHUD();
  }''')

# 5) clearBet → async（逐笔退回全部已下筹码）
rep('''  function clearBet(){
    if (!bettingOpen()){ setHintKey("msg.inplay"); return; }
    if (bet.main <= 0) return;
    credits += bet.main;
    lsSave(LS.credits, credits);
    bet.main = 0;
    updateHUD();
    setHintKey("msg.cleared");
  }''',
'''  async function clearBet(){
    if (!bettingOpen()){ setHintKey("msg.inplay"); return; }
    if (bet.main <= 0) return;
    var _ids = placedTxs.slice(); placedTxs = [];
    for (var _i = 0; _i < _ids.length; _i++) credits = await wallet.refundById(_ids[_i]);
    bet.main = 0;
    updateHUD();
    setHintKey("msg.cleared");
  }''')

# 6) deal：注金流水并入 roundTxs（不再 stake 登记）
rep('''    startNewRound();
    /* 统一钱包：主注金已在逐筹码下注时扣走，此处登记 PENDING 流水供结算收口 */
    var _stakeTx = wallet.stake(bet.main);
    roundTxs = _stakeTx ? [_stakeTx.id] : [];
    roundSettled = false;''',
'''    startNewRound();
    /* 统一钱包：本手注金 = 下注阶段逐筹码真实扣款的 PENDING 流水 */
    roundTxs = placedTxs.slice(); placedTxs = [];
    roundSettled = false;''')

# 7) catch 退款 → await
rep('      credits = wallet.closeRound(roundTxs, bet.main + insBet);',
    '      credits = await wallet.closeRound(roundTxs, bet.main + insBet);')

# 8) 保险 finish → async + await bet
rep('''      function finish(buy){
        if (done) return; done = true;
        insMask.classList.remove("show");
        if (yes) yes.removeEventListener("click", onYes);
        if (no) no.removeEventListener("click", onNo);
        if (buy){
          var _it = wallet.bet(amt);
          if (_it) roundTxs.push(_it.id);
          credits = wallet.balance();
          insBet = amt;
          playSfx("chip");
          setHintKey("verdict.insTaken", { n: fmtAmt(amt) });
        } else {
          setHintKey("msg.insNo");
        }
        updateHUD();
        resolve();
      }''',
'''      async function finish(buy){
        if (done) return; done = true;
        insMask.classList.remove("show");
        if (yes) yes.removeEventListener("click", onYes);
        if (no) no.removeEventListener("click", onNo);
        if (buy){
          var _it = await wallet.bet(amt);          /* 保险注走账本（扣款 + PENDING 流水） */
          if (_it) roundTxs.push(_it.id);
          credits = wallet.balance();
          insBet = amt;
          playSfx("chip");
          setHintKey("verdict.insTaken", { n: fmtAmt(amt) });
        } else {
          setHintKey("msg.insNo");
        }
        updateHUD();
        resolve();
      }''')

# 9) 加倍 / 分牌 → await bet
rep('''    var _dt = wallet.bet(h.bet);
    if (_dt) roundTxs.push(_dt.id);''',
'''    var _dt = await wallet.bet(h.bet);
    if (_dt) roundTxs.push(_dt.id);''')
rep('''    var _sp = wallet.bet(h.bet);
    if (_sp) roundTxs.push(_sp.id);''',
'''    var _sp = await wallet.bet(h.bet);
    if (_sp) roundTxs.push(_sp.id);''')

# 10) settleRound：先原子收口（IDB 幂等保证重放安全），再落 roundSettled 标志
rep('''    /* 统一钱包收口：ret 已含本金返还。先落幂等标志再动钱（与百家乐同口径：同一同步块） */
    roundSettled = true; saveHand();
    credits = wallet.closeRound(roundTxs, ret);''',
'''    /* 统一钱包收口（IDB 原子账本版）：先做结算事务（账本内整局幂等），
       再落 roundSettled 标志。若在两者间崩溃：resume 会再跑 settleRound →
       closeRound 命中全部已 SETTLED 成 no-op → 再落标志，不漏派彩也不重派。 */
    credits = await wallet.closeRound(roundTxs, ret);
    roundSettled = true; saveHand();''')

# 11) resumeHand → async + await closeRound
rep('''  function resumeHand(){
    var raw = loadHand();''',
'''  async function resumeHand(){
    var raw = loadHand();''')
rep('      if (back > 0){ credits = wallet.closeRound(roundTxs, back); }',
    '      if (back > 0){ credits = await wallet.closeRound(roundTxs, back); }')

# 12) 初始化调用点：resumeHand 异步化后，破产判定放到其完成后
rep('''  resumeHand();
  if (credits < 1 && cardBalance < 1) checkBroke();''',
'''  resumeHand().then(function () {
    if (credits < 1 && cardBalance < 1) checkBroke();
  });''')

# 13) 救济 / 存取款 / 重置 → 账本原子接口
rep('''    if (yes) yes.addEventListener("click", function(){
      credits += cardBalance; cardBalance = 0;
      lsSave(LS.credits, credits); lsSave(LS.card, cardBalance);
      brokeFlag = false;''',
'''    if (yes) yes.addEventListener("click", async function(){
      var _tr = await wallet.transferCard("out");      /* 卡内余额全部取出（原子） */
      if (_tr.ok){ credits = _tr.credits; cardBalance = _tr.card; }
      brokeFlag = false;''')

rep('''  function cardDeposit(){
    var amt = parseCardAmt();
    if (amt <= 0 || credits < amt) return;
    credits -= amt; cardBalance += amt;
    lsSave(LS.credits, credits); lsSave(LS.card, cardBalance);
    updateHUD(); renderCard();''',
'''  async function cardDeposit(){
    var amt = parseCardAmt();
    if (amt <= 0 || credits < amt) return;
    var _tr = await wallet.transferCard("in", amt);    /* 积分→卡 原子互转 */
    if (!_tr.ok) return;
    credits = _tr.credits; cardBalance = _tr.card;
    updateHUD(); renderCard();''')

rep('''  function cardWithdraw(){
    var amt = parseCardAmt(true);
    if (amt <= 0 || cardBalance < amt) return;
    cardBalance -= amt; credits += amt;
    lsSave(LS.card, cardBalance); lsSave(LS.credits, credits);
    updateHUD(); renderCard();''',
'''  async function cardWithdraw(){
    var amt = parseCardAmt(true);
    if (amt <= 0 || cardBalance < amt) return;
    var _tr = await wallet.transferCard("out", amt);   /* 卡→积分 原子互转 */
    if (!_tr.ok) return;
    credits = _tr.credits; cardBalance = _tr.card;
    updateHUD(); renderCard();''')

rep('''    if (ok) ok.addEventListener("click", function(){
      credits = START_CREDITS;
      lsSave(LS.credits, credits);''',
'''    if (ok) ok.addEventListener("click", async function(){
      credits = await wallet.setTo(START_CREDITS, "START");''')

io.open(p, "w", encoding="utf-8", newline="").write(s)
print("blackjack.html 迁移完成")
