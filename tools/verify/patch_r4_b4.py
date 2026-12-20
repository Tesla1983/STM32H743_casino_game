# -*- coding: utf-8 -*-
"""第四轮批次4：P2-5 recover 心跳租约——另一标签页活跃时拒绝退款（fail-closed）。"""
import io

# ================= idb_store.js =================
p = "core/idb_store.js"
s = io.open(p, encoding="utf-8").read()

pairs = [
("""  /* 会话恢复：只退「本游戏 + 已过租约」的 PENDING（单个事务内完成） */
  Store.prototype.recover = function (game, minAgeMs, skipIds) {""",
 """  /* P2-5：会话心跳租约——读 localStorage slot_hb_<game>（{tab, t}）。
     hb 新鲜（距今 < activeWindowMs）且 tab 不是自己 → 另一标签页活跃 → 拦截退款。
     tab 是自己（本页重启接管）或 hb 过期 → 放行，交给 minAgeMs 判断。 */
  Store.prototype._otherTabActive = function (game, ownTab, activeWindowMs) {
    if (!activeWindowMs) return false;
    try {
      var hb = JSON.parse(localStorage.getItem("slot_hb_" + game));
      if (!hb || !hb.t) return false;
      if (ownTab && hb.tab === ownTab) return false;   /* 自己留下的心跳：重启接管 */
      return (Date.now() - hb.t) < activeWindowMs;
    } catch (e) { return false; }
  };

  /* 会话恢复：只退「本游戏 + 已过租约」的 PENDING（单个事务内完成） */
  Store.prototype.recover = function (game, minAgeMs, skipIds, ownTab, activeWindowMs) {"""),
("""    var now = Date.now(), minAge = Math.max(0, +minAgeMs || 0);
    var skip = {};
    (skipIds || []).forEach(function (x) { skip[x] = 1; });
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "txns", "log"], "readwrite");""",
 """    var now = Date.now(), minAge = Math.max(0, +minAgeMs || 0);
    var skip = {};
    (skipIds || []).forEach(function (x) { skip[x] = 1; });
    var self = this;
    if (this._otherTabActive(game, ownTab, activeWindowMs)) {
      return Promise.resolve({ count: 0, balance: 0, blocked: "active_session" });
    }
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "txns", "log"], "readwrite");"""),
]
for old, new in pairs:
    assert s.count(old) == 1, old[:60]
    s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("idb_store OK")

# ================= wallet.js =================
p = "core/wallet.js"
s = io.open(p, encoding="utf-8").read()

pairs = [
# 构造：tabId
("""    this._st = null;                       /* legacy 内存状态 {credits, card, journal}，懒加载 */""",
 """    this._st = null;                       /* legacy 内存状态 {credits, card, journal}，懒加载 */
    this._tabId = uid();                   /* P2-5：会话心跳的持有者标识 */"""),
# recover 透传 + 心跳更新
("""  Wallet.prototype.recover = function (opt) {
    var self = this;
    opt = opt || {};
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.recover(opt.game, opt.minAgeMs, opt.skipIds).then(function (r) {""",
 """  /* P2-5：每次资金操作后刷新本游戏心跳（另一标签页 recover 据此拦截） */
  Wallet.prototype._touchHb = function () {
    try { localStorage.setItem("slot_hb_" + this.game, JSON.stringify({ tab: this._tabId, t: Date.now() })); } catch (e) {}
  };

  Wallet.prototype.recover = function (opt) {
    var self = this;
    opt = opt || {};
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.recover(opt.game, opt.minAgeMs, opt.skipIds, self._tabId,
                                   opt.activeWindowMs).then(function (r) {"""),
# _afterIdb：顺手刷心跳
("""    if (res && res.seq != null) {
      var m = { credits: (res.balance != null) ? res.balance : res.credits, seq: res.seq };
      if (res.card != null) m.card = res.card;
      self._mirrorFrom(m);""",
 """    if (res && res.seq != null) {
      var m = { credits: (res.balance != null) ? res.balance : res.credits, seq: res.seq };
      if (res.card != null) m.card = res.card;
      self._mirrorFrom(m);
      self._touchHb();"""),
# legacy recover：同样检查心跳
("""    var skip = {};
    if (opt.skipIds) for (var s = 0; s < opt.skipIds.length; s++) skip[opt.skipIds[s]] = 1;
    var now = Date.now();
    var minAge = Math.max(0, +opt.minAgeMs || 0);
    this._legacyEnsure();
    var n = 0;""",
 """    var skip = {};
    if (opt.skipIds) for (var s = 0; s < opt.skipIds.length; s++) skip[opt.skipIds[s]] = 1;
    var now = Date.now();
    var minAge = Math.max(0, +opt.minAgeMs || 0);
    /* P2-5：legacy 同样尊重心跳租约 */
    try {
      var hb = JSON.parse(localStorage.getItem("slot_hb_" + this.game));
      var aw = Math.max(0, +opt.activeWindowMs || 12000);
      if (hb && hb.t && !(this._tabId && hb.tab === this._tabId) && (now - hb.t) < aw) return 0;
    } catch (e) {}
    this._legacyEnsure();
    var n = 0;"""),
]
for old, new in pairs:
    assert s.count(old) == 1, old[:60]
    s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("wallet OK")

# 测试：17 号跨标签页心跳拦截（IDB）
p = "tools/verify/wallet_idb_test.html"
s = io.open(p, encoding="utf-8").read()
old = '  var dom = document.getElementById("out");'
new = '''  /* 17) P2-5 心跳租约：另一标签页活跃时 recover 拒绝退款；心跳过期/本人接管则放行 */
  await w.setTo(8000, "HB");
  var hbTx = await w.bet(20);                       /* w 的操作刷新 hb（tab=w） */
  var wOther = new CC.Wallet("dice");
  await wOther.ready;
  var rBlocked = await wOther.recover({ game: "dice", activeWindowMs: 12000 });
  var hbEntry = await w.byId(hbTx.id);
  t("17a 另一活跃标签页在场 → recover 拦截", rBlocked.count === 0 && rBlocked.blocked === "active_session" && hbEntry.status === "PENDING",
    JSON.stringify(rBlocked));
  localStorage.setItem("slot_hb_dice", JSON.stringify({ tab: w._tabId, t: Date.now() - 60000 }));
  var rGone = await new CC.Wallet("dice").recover({ game: "dice" });
  var hbAfter = await w.byId(hbTx.id);
  t("17b 心跳过期 → 遗留 PENDING 正常退款", rGone.count >= 1 && hbAfter.status === "REFUNDED",
    "rec=" + rGone.count);

  var dom = document.getElementById("out");'''
assert s.count(old) == 1
io.open(p, "w", encoding="utf-8", newline="").write(s.replace(old, new))
print("17 号用例已加")
