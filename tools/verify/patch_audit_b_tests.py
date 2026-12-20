# -*- coding: utf-8 -*-
"""P0-1 跨游戏攻击回归测试：浏览器 IDB 用例 + Node legacy 用例。"""
import io

p = "tools/verify/wallet_idb_test.html"
s = io.open(p, encoding="utf-8").read()
old = '  var dom = document.getElementById("out");'
new = '''  /* 13) P0-1 跨游戏攻击回归：settle/refund/closeRound 一律拒绝，账本不变 */
  var wDice = new CC.Wallet("dice");
  await wDice.ready;
  var balBefore = wDice.balance();
  var txD = await wDice.bet(100);
  var balAfterBet = wDice.balance();
  var wHold = new CC.Wallet("holdem");
  await wHold.ready;
  var r1 = await wHold.settleById(txD.id, 99999);
  t("13a 跨游戏 settle 被拒且余额不变", wDice.balance() === balAfterBet, "dice=" + wDice.balance());
  var r2 = await wHold.refundById(txD.id);
  t("13b 跨游戏 refund 被拒", wDice.balance() === balAfterBet, "dice=" + wDice.balance());
  var entry13 = await wDice.byId(txD.id);
  t("13c 交易仍 PENDING（未被动过）", entry13 && entry13.status === "PENDING", entry13 && entry13.status);
  var r3 = await wHold.closeRound([txD.id], 50000);
  t("13d 跨游戏 closeRound 整局拒绝", wDice.balance() === balAfterBet, "dice=" + wDice.balance());
  /* 混合 ids：一个本游戏一个跨游戏 → 整事务拒绝（不部分关闭） */
  var txD2 = await wDice.bet(50);
  var stMix = await CC.IdbStore.open().then(function (x) { return x.closeRound([txD2.id, txD.id], 999, "dice"); });
  var e2m = await wDice.byId(txD2.id);
  t("13e 混入跨游戏 id 的 closeRound 整事务不变",
    stMix && stMix.already === "wrong_game" && e2m.status === "PENDING", JSON.stringify(stMix));
  /* 本游戏正常 closeRound 仍工作 */
  var okC = await wDice.closeRound([txD.id, txD2.id], 150);
  t("13f 本游戏 closeRound 正常收口", wDice.balance() === balBefore, wDice.balance() + "/" + balBefore);
  /* P1-1：ID 形态（UUID 或 128bit hex） */
  var idShape = /^(w[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.test(txD.id);
  t("13g 交易 ID 为 crypto 128bit 形态", idShape, txD.id);

  var dom = document.getElementById("out");'''
assert s.count(old) == 1
s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("IDB 测试已扩展")

p = "tools/verify/core.test.js"
s = io.open(p, encoding="utf-8").read()
old = '  /* ---------- sicbo 引擎 ---------- */'
new = '''  /* ---------- P0-1 legacy 跨游戏拒绝回归 ---------- */
  {
    makeLS();
    const C6 = loadCore();
    localStorage.setItem("slot_credits", "8000");
    const wA = new C6.Wallet("baccarat");
    const tx = await wA.bet(400);
    const wB = new C6.Wallet("holdem");
    await wB.settleById(tx.id, 9999);
    assert(wA.balance() === 7600, "跨游戏 settle 后 baccarat 余额不变");
    const e1 = await wB.byId(tx.id);
    assert(e1 && e1.status === "PENDING", "交易未被跨游戏结算");
    await wB.refundById(tx.id);
    assert(wA.balance() === 7600, "跨游戏 refund 后余额不变");
    await wB.closeRound([tx.id], 5000);
    assert(wA.balance() === 7600, "跨游戏 closeRound 后余额不变");
    /* 本游戏正常收口不受影响 */
    await wA.closeRound([tx.id], 0);
    const e2 = await wA.byId(tx.id);
    assert(e2.status === "SETTLED" && wA.balance() === 7600, "本游戏 closeRound 正常");
    t("legacy 跨游戏攻击拒绝（settle/refund/closeRound）", true);
  }

  /* ---------- sicbo 引擎 ---------- */'''
assert s.count(old) == 1
s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("Node 测试已扩展")
