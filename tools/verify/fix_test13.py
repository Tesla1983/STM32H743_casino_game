# -*- coding: utf-8 -*-
"""清理 wallet_idb_test.html 重复插入的 13 号段，写入正确版本（13e 用跨游戏 id）。"""
import io, re
p = "tools/verify/wallet_idb_test.html"
s = io.open(p, encoding="utf-8").read()

# 删除所有已存在的 13 号段（从 "/* 13) P0-1" 到 "var dom = document" 之前）
pattern = re.compile(r"  /\* 13\) P0-1.*?(?=  var dom = document\.getElementById)", re.S)
count = len(pattern.findall(s))
s = pattern.sub("", s)
print("删除已有 13 段:", count)

block = '''  /* 13) P0-1 跨游戏攻击回归：settle/refund/closeRound 一律拒绝，账本不变 */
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
  /* 混合 ids：本游戏 + 跨游戏 → 整事务拒绝（不部分关闭） */
  var txD2 = await wDice.bet(50);
  var txH2 = await wHold.bet(10);                       /* holdem 的交易混进 dice 的 closeRound */
  var stMix = await CC.IdbStore.open().then(function (x) { return x.closeRound([txD2.id, txH2.id], 999, "dice"); });
  var e2m = await wDice.byId(txD2.id);
  t("13e 混入跨游戏 id 的 closeRound 整事务不变",
    stMix && stMix.already === "wrong_game" && e2m.status === "PENDING", JSON.stringify(stMix));
  /* 本游戏正常 closeRound 仍工作 */
  var okC = await wDice.closeRound([txD.id, txD2.id], 150);
  t("13f 本游戏 closeRound 正常收口", wDice.balance() === balBefore, wDice.balance() + "/" + balBefore);
  /* P1-1：ID 形态（UUID 或 128bit hex） */
  var idShape = /^(w[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.test(txD.id);
  t("13g 交易 ID 为 crypto 128bit 形态", idShape, txD.id);

'''
marker = "  var dom = document.getElementById(\"out\");"
assert s.count(marker) == 1
s = s.replace(marker, block + marker)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("写入正确 13 段 OK")
