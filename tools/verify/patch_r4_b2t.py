# -*- coding: utf-8 -*-
"""roundKey 幂等测试：IDB 15 号 + Node legacy 用例。"""
import io
p = "tools/verify/wallet_idb_test.html"
s = io.open(p, encoding="utf-8").read()
old = '  var dom = document.getElementById("out");'
new = '''  /* 15) P1-1 roundKey 结算登记：同 key 重复收口 no-op；空 id 无 key 拒绝非零 */
  await w.setTo(5000, "RKEY");
  var rA = await w.bet(100), rB = await w.bet(50);
  var b1 = await w.closeRound([rA.id, rB.id], 400, "rk1");
  var b2 = await w.closeRound([rA.id, rB.id], 400, "rk1");
  t("15a 同 roundKey 重复收口 no-op", b1 === 5250 && b2 === 5250, b1 + "/" + b2);
  var b3 = await w.closeRound([], 500);
  t("15b 空 ids 无 roundKey 非零结算被拒", b3 === 5250, b3);
  var b4 = await w.closeRound([], 0);
  t("15c 空 ids 零返还收口放行（无资金变化）", b4 === 5250, b4);
  var b5 = await w.closeRound([], 300, "rk2");
  var b6 = await w.closeRound([], 300, "rk2");
  t("15d 空 ids + roundKey 幂等登记", b5 === 5550 && b6 === 5550, b5 + "/" + b6);

  var dom = document.getElementById("out");'''
assert s.count(old) == 1
io.open(p, "w", encoding="utf-8", newline="").write(s.replace(old, new))
print("IDB 15 号用例已加")

p = "tools/verify/core.test.js"
s = io.open(p, encoding="utf-8").read()
old = '  /* ---------- sicbo 引擎 ---------- */'
new = '''  /* ---------- P1-1 legacy roundKey 幂等 ---------- */
  {
    makeLS();
    const C7 = loadCore();
    localStorage.setItem("slot_credits", "3000");
    const wL = new C7.Wallet("holdem");
    const b1 = await wL.closeRound([], 500, "k1");
    const b2 = await wL.closeRound([], 500, "k1");
    assert(b1 === 3500 && b2 === 3500, "同 roundKey 不重复派彩");
    const b3 = await wL.closeRound([], 999);
    assert(b3 === 3500, "空 id 无 key 非零结算拒绝");
    t("legacy closeRound roundKey 幂等", true);
  }

  /* ---------- sicbo 引擎 ---------- */'''
assert s.count(old) == 1
io.open(p, "w", encoding="utf-8", newline="").write(s.replace(old, new))
print("Node 用例已加")
