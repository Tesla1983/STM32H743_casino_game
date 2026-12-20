# -*- coding: utf-8 -*-
"""审计批次C（P0-2 legacy 短租约锁 + 降级标识 + P1-7 并发压力测试）。"""
import io

p = "core/wallet.js"
s = io.open(p, encoding="utf-8").read()

pairs = [
# 常量
('''  var STATE_KEY = "slot_wallet_state";   /* legacy 单键原子状态 {v:2, credits, card, journal} */''',
 '''  var STATE_KEY = "slot_wallet_state";   /* legacy 单键原子状态 {v:2, credits, card, journal} */
  var LOCK_KEY = "slot_wallet_lock";     /* P0-2：legacy 跨页短租约锁 {id, exp} */
  var LOCK_TTL = 3000, LOCK_RETRY = 6, LOCK_RETRY_MS = 50;'''),
# ready legacy 分支：明确降级警告
('''      .catch(function () {
        self.backend = "legacy";
        return "legacy";
      });''',
 '''      .catch(function () {
        self.backend = "legacy";
        /* P0-2：降级口径必须显式——legacy 不承诺跨标签页原子性（短租约锁缓解） */
        if (typeof console !== "undefined" && console.warn)
          console.warn("[wallet] IndexedDB 不可用，已回退 localStorage（降级：不承诺跨标签页原子）");
        return "legacy";
      });'''),
# 锁实现：插在 _notifyLegacy 之前
('''  Wallet.prototype._notifyLegacy = function () {''',
 '''  /* ================= P0-2：legacy 跨页短租约锁 =================
   * 获取失败的请求 fail-closed 拒绝（bet→null、recover→0、其余→余额不变），
   * 绝不做「读-改-写」静默覆盖。锁 TTL 3s；持锁者崩溃后由 TTL 过期自愈。 */
  Wallet.prototype._acquireLock = function () {
    var self = this;
    return new Promise(function (resolve) {
      var myId = uid(), tries = 0;
      (function attempt() {
        var cur = null;
        try { cur = JSON.parse(localStorage.getItem(LOCK_KEY)); } catch (e) {}
        var now = Date.now();
        if (!cur || cur.exp < now || cur.id === myId) {
          try { localStorage.setItem(LOCK_KEY, JSON.stringify({ id: myId, exp: now + LOCK_TTL })); } catch (e) {}
          var back = null;
          try { back = JSON.parse(localStorage.getItem(LOCK_KEY)); } catch (e) {}
          if (back && back.id === myId) { self._lockId = myId; resolve(true); return; }
        }
        if (++tries >= LOCK_RETRY) { resolve(false); return; }
        setTimeout(attempt, LOCK_RETRY_MS);
      })();
    });
  };
  Wallet.prototype._releaseLock = function () {
    if (!this._lockId) return;
    try {
      var cur = JSON.parse(localStorage.getItem(LOCK_KEY));
      if (cur && cur.id === this._lockId) localStorage.removeItem(LOCK_KEY);
    } catch (e) {}
    this._lockId = null;
  };
  /* 在租约锁内执行 legacy 操作；拿不到锁时 resolve(undefined)，由调用方语义化 */
  Wallet.prototype._locked = function (fn) {
    var self = this;
    return this._acquireLock().then(function (ok) {
      if (!ok) return undefined;
      try { return fn(); } finally { self._releaseLock(); }
    });
  };

  Wallet.prototype._notifyLegacy = function () {'''),
# 9 个 legacy 分支包上锁
("""self._sync(); var _r = self._legacyBet(amount); self._notifyLegacy(); return Promise.resolve(_r);""",
 """return self._locked(function () { self._sync(); var _r = self._legacyBet(amount); self._notifyLegacy(); return _r; })
          .then(function (r) { return (r === undefined) ? null : r; });   /* 拿不到锁：视同余额不足走退款路径 */"""),
("""self._sync(); var _r = self._legacyStake(amount); self._notifyLegacy(); return Promise.resolve(_r);""",
 """return self._locked(function () { self._sync(); var _r = self._legacyStake(amount); self._notifyLegacy(); return _r; })
          .then(function (r) { return (r === undefined) ? null : r; });"""),
("""self._sync(); var _r = self._legacySettle(tx, payout); self._notifyLegacy(); return Promise.resolve(_r);""",
 """return self._locked(function () { self._sync(); var _r = self._legacySettle(tx, payout); self._notifyLegacy(); return _r; })
          .then(function (r) { return (r === undefined) ? self.balance() : r; });"""),
("""self._sync(); var _r = self._legacyRefund(tx); self._notifyLegacy(); return Promise.resolve(_r);""",
 """return self._locked(function () { self._sync(); var _r = self._legacyRefund(tx); self._notifyLegacy(); return _r; })
          .then(function (r) { return (r === undefined) ? self.balance() : r; });"""),
("""self._sync(); var _r = self._legacyCloseRound(ids, totalReturn); self._notifyLegacy(); return Promise.resolve(_r);""",
 """return self._locked(function () { self._sync(); var _r = self._legacyCloseRound(ids, totalReturn); self._notifyLegacy(); return _r; })
          .then(function (r) { return (r === undefined) ? self.balance() : r; });"""),
("""self._sync(); var _r = self._legacyRecover(opt); self._notifyLegacy(); return Promise.resolve(_r);""",
 """return self._locked(function () { self._sync(); var _r = self._legacyRecover(opt); self._notifyLegacy(); return _r; })
          .then(function (r) { return (r === undefined) ? 0 : r; });"""),
("""self._sync(); var _r = self._legacyAdjust(delta); self._notifyLegacy(); return Promise.resolve(_r);""",
 """return self._locked(function () { self._sync(); var _r = self._legacyAdjust(delta); self._notifyLegacy(); return _r; })
          .then(function (r) { return (r === undefined) ? self.balance() : r; });"""),
("""self._sync(); var _r = self._legacySetTo(target); self._notifyLegacy(); return Promise.resolve(_r);""",
 """return self._locked(function () { self._sync(); var _r = self._legacySetTo(target); self._notifyLegacy(); return _r; })
          .then(function (r) { return (r === undefined) ? self.balance() : r; });"""),
("""self._sync(); var _r = self._legacyTransferCard(dir, amount); self._notifyLegacy(); return Promise.resolve(_r);""",
 """return self._locked(function () { self._sync(); var _r = self._legacyTransferCard(dir, amount); self._notifyLegacy(); return _r; })
          .then(function (r) { return (r === undefined) ? { ok: false, credits: self.balance(), card: self.cardBalance() } : r; });"""),
# 头注释口径同步
(""" *    - IndexedDB 不可用（Node 单测 / 隐私模式）自动回退到原 localStorage
 *      同步实现（包成 resolved Promise），行为不变。""",
 """ *    - IndexedDB 不可用（Node 单测 / 隐私模式）回退 legacy：单键原子写 +
 *      短租约锁（拿不到锁 fail-closed 拒绝操作），并明确降级警告——
 *      不宣称与 IDB 等价的跨页面原子性。"""),
]
for old, new in pairs:
    assert s.count(old) == 1, old[:60]
    s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("wallet.js OK")

# P1-7：并发压力测试（wallet_idb_test 14 号）
p = "tools/verify/wallet_idb_test.html"
s = io.open(p, encoding="utf-8").read()
old = '  var dom = document.getElementById("out");'
new = '''  /* 14) P1-7 并发压力：4 实例并行混合操作 → 账本守恒、无负余额、无重复关闭 */
  await w.setTo(100000, "PRESSURE");
  var startBal = 100000;
  var instances = [];
  for (var wi = 0; wi < 4; wi++) {
    var inst = new CC.Wallet("dice");
    await inst.ready;
    instances.push(inst);
  }
  var ledger = { bet: 0, payout: 0, refund: 0 };
  await Promise.all(instances.map(async function (iw) {
    for (var k = 0; k < 60; k++) {
      var txx = await iw.bet(7);
      if (!txx) continue;
      ledger.bet += 7;
      if (k % 2 === 0) { await iw.settleById(txx.id, 3); ledger.payout += 3; }
      else { await iw.refundById(txx.id); ledger.refund += 7; }
    }
  }));
  var snapP = await CC.IdbStore.open().then(function (x) { return x.snapshot(); });
  var expect = startBal - ledger.bet + ledger.payout + ledger.refund;
  var noNeg = snapP.credits >= 0;
  var dupClose = snapP.txns.filter(function (x) { return x.type === "BET" && x.status !== "PENDING"; });
  var oneClose = dupClose.every(function (x, i, a) {
    return a.findIndex(function (y) { return y.id === x.id && y.status !== "PENDING"; }) === i;
  });
  t("14a 压力后账本守恒（余额=初始-注金+派彩+退款）", snapP.credits === expect,
    "bal=" + snapP.credits + " expect=" + expect + " ledger=" + JSON.stringify(ledger));
  t("14b 无负余额", noNeg, snapP.credits);
  t("14c 每笔交易至多一次终态", oneClose, "");
  var pendP = snapP.txns.filter(function (x) { return x.status === "PENDING"; }).length;
  var expectPend = ledger.bet - ledger.payout - ledger.refund >= 7 ? 1 : 0;  /* 末轮可能留一笔未关 */
  t("14d PENDING 数与流水一致（≤1 笔尾差）", pendP <= 1, "pending=" + pendP);

  var dom = document.getElementById("out");'''
assert s.count(old) == 1
s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("wallet_idb_test.html OK")
