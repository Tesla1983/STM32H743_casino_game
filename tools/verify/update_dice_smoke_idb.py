# -*- coding: utf-8 -*-
"""更新 dice_browser_smoke.mjs：适配 IDB 权威账本（注入走账本接口，断言查 IDB txns）。"""
import io

p = "tools/verify/dice_browser_smoke.mjs"
s = io.open(p, encoding="utf-8").read()

old = '''  // 2) 注入余额并重载（新 profile 无存档，doRoll 会走 topup 分支而不是下注）
  await evalJs(`localStorage.setItem("slot_credits", "10000"); location.reload(); 1`);
  await sleep(2200);
  const before = await evalJs(`parseInt(localStorage.getItem("slot_credits") || "0", 10)`);
  t("初始余额注入", before === 10000, `before=${before}`);'''
new = '''  // 2) 注入余额并重载（新 profile 无存档，doRoll 会走 topup 分支而不是下注）。
  //    IDB 为权威账本：注入走 IdbStore.setTo 而不是直接写 localStorage 镜像。
  await evalJs(`(async function(){ var s = await CasinoCore.IdbStore.open(); await s.setTo(10000, "TEST", "dice"); return 1; })()`);
  await evalJs(`location.reload(); 1`);
  await sleep(2200);
  const before = await evalJs(`parseInt(localStorage.getItem("slot_credits") || "0", 10)`);
  t("初始余额注入（IDB 账本）", before === 10000, `before=${before}`);'''
assert old in s
s = s.replace(old, new)

old = '''  const journal = await evalJs(`JSON.parse(localStorage.getItem("slot_wallet_journal") || "[]")`);
  const hasBet = journal.some(x => x.type === "BET" && x.status === "REFUNDED");
  const hasRefund = journal.some(x => x.type === "REFUND" && x.status === "REFUNDED");
  const noPending = !journal.some(x => x.status === "PENDING");
  t("流水含 BET→REFUNDED", hasBet, JSON.stringify(journal.slice(-4)));
  t("流水含 REFUND 记录", hasRefund);
  t("无遗留 PENDING", noPending);'''
new = '''  /* 断言查 IDB 权威账本（txns 当前状态 + log 流水） */
  const snap = await evalJs(`(async function(){ var s = await CasinoCore.IdbStore.open(); return await s.snapshot(); })()`);
  const txns = snap.txns || [], log = snap.log || [];
  const hasBet = txns.some(x => x.type === "BET" && x.status === "REFUNDED");
  const hasRefund = log.some(x => x.type === "REFUND" && x.status === "REFUNDED");
  const noPending = !txns.some(x => x.status === "PENDING");
  t("账本含 BET→REFUNDED 交易", hasBet, JSON.stringify(txns.slice(-2)));
  t("流水含 REFUND 记录", hasRefund);
  t("账本无遗留 PENDING", noPending);
  const mirror = await evalJs(`localStorage.getItem("slot_wallet_journal") || "[]"`);
  t("localStorage 镜像已同步", JSON.parse(mirror).some(x => x.type === "REFUND"));'''
assert old in s
s = s.replace(old, new)

io.open(p, "w", encoding="utf-8", newline="").write(s)
print("dice_browser_smoke 已适配 IDB")
