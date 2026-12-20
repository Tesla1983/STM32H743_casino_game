# -*- coding: utf-8 -*-
"""M4: baccarat.html 迁移到异步 IDB 钱包。"""
import io

p = "baccarat.html"
s = io.open(p, encoding="utf-8").read()

def rep(old, new, cnt=1):
    global s
    n = s.count(old)
    assert n == cnt, f"预期 {cnt} 处，实际 {n} 处：{old[:70]!r}"
    s = s.replace(old, new)

# 1) script 标签
rep('<script src="core/random.js"></script>\n<script src="core/wallet.js"></script>\n',
    '<script src="core/random.js"></script>\n<script src="core/idb_store.js"></script>\n<script src="core/wallet.js"></script>\n')

# 2) wallet 初始化：传入播种值 + ready 后同步视图
rep('''  var wallet = new CasinoCore.Wallet("baccarat");''',
'''  var wallet = new CasinoCore.Wallet("baccarat", { seed: credits, cardSeed: cardBalance });
  /* 账本就绪后以账本为准同步视图（覆盖崩溃时镜像落后一拍的残留窗口） */
  wallet.ready.then(function () {
    credits = wallet.balance(); cardBalance = wallet.cardBalance();
    if (typeof updateHUD === "function") updateHUD();
  });''')

# 3) applySettle 改 async + await 结算
rep('  function applySettle(h, opts){', '  async function applySettle(h, opts){')
rep('    credits = (h.tx ? wallet.settleById(h.tx, st.credit) : credits + st.credit);',
    '    credits = (h.tx ? await wallet.settleById(h.tx, st.credit) : credits + st.credit);')

# 4) resumeHand 改 async：退款 await；内部 applySettle await
rep('  function resumeHand(){', '  async function resumeHand(){')
rep('        credits = (h.tx ? wallet.refundById(h.tx) : credits + betSum(h.bet));',
    '        credits = (h.tx ? await wallet.refundById(h.tx) : credits + betSum(h.bet));')
rep('    applySettle(h, { silent:true });', '    await applySettle(h, { silent:true });')

# 5) doDeal：bet await；结尾 applySettle await
rep('    var _tx = wallet.bet(total);', '    var _tx = await wallet.bet(total);')
rep('''    await playHand(h);
    applySettle(h);
  }''', '''    await playHand(h);
    await applySettle(h);
  }''')

# 6) 初始化调用点：resumeHand 异步化后，破产判定放到其完成后
rep('''  resumeHand();
  if (credits < 1 && cardBalance < 1) showBankruptDialog();''',
'''  resumeHand().then(function () {
    if (credits < 1 && cardBalance < 1) showBankruptDialog();
  });''')

# 7) 存取款/救济/重置走账本原子接口
rep('''  $("cardDep").addEventListener("click", function(){
    if (dealing) return;
    var v = amtValue();
    var amt = (v < 0) ? credits : Math.min(v, credits);
    if (amt < 1) return;
    credits -= amt; cardBalance += amt;
    cardAmt.value = ""; delete cardAmt.dataset.all;
    persist(); updateHUD();
    playSfx("chip");
  });''',
'''  $("cardDep").addEventListener("click", async function(){
    if (dealing) return;
    var v = amtValue();
    var amt = (v < 0) ? credits : Math.min(v, credits);
    if (amt < 1) return;
    var _tr = await wallet.transferCard("in", amt);      /* 积分→卡 原子互转 */
    if (!_tr.ok) return;
    credits = _tr.credits; cardBalance = _tr.card;
    cardAmt.value = ""; delete cardAmt.dataset.all;
    persist(); updateHUD();
    playSfx("chip");
  });''')

rep('''  $("cardWd").addEventListener("click", function(){
    if (dealing) return;
    var v = amtValue();
    var amt = (v < 0) ? cardBalance : Math.min(v, cardBalance);
    if (amt < 1) return;
    cardBalance -= amt; credits += amt;
    cardAmt.value = ""; delete cardAmt.dataset.all;
    persist(); updateHUD();
    playSfx("chip");
  });''',
'''  $("cardWd").addEventListener("click", async function(){
    if (dealing) return;
    var v = amtValue();
    var amt = (v < 0) ? cardBalance : Math.min(v, cardBalance);
    if (amt < 1) return;
    var _tr = await wallet.transferCard("out", amt);     /* 卡→积分 原子互转 */
    if (!_tr.ok) return;
    credits = _tr.credits; cardBalance = _tr.card;
    cardAmt.value = ""; delete cardAmt.dataset.all;
    persist(); updateHUD();
    playSfx("chip");
  });''')

rep('''  $("rescueYes").addEventListener("click", function(){
    credits += cardBalance; cardBalance = 0;
    persist(); updateHUD();
    rescueMask.classList.remove("show");
  });''',
'''  $("rescueYes").addEventListener("click", async function(){
    var _tr = await wallet.transferCard("out");           /* 卡内余额全部取出到积分（原子） */
    if (_tr.ok){ credits = _tr.credits; cardBalance = _tr.card; }
    persist(); updateHUD();
    rescueMask.classList.remove("show");
  });''')

rep('''  $("resetConfirm").addEventListener("click", function(){
    resetMask.classList.remove("show");
    credits = START_CREDITS;''',
'''  $("resetConfirm").addEventListener("click", async function(){
    resetMask.classList.remove("show");
    credits = await wallet.setTo(START_CREDITS, "START");''')

io.open(p, "w", encoding="utf-8", newline="").write(s)
print("baccarat.html 迁移完成")
