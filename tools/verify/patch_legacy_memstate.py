# -*- coding: utf-8 -*-
"""wallet legacy 内存态一致性修正：_fresh/_legacyById/_legacyRecover/字符串归一化不再中途 _sync。"""
import io
p = "core/wallet.js"
s = io.open(p, encoding="utf-8").read()

pairs = [
("""  Wallet.prototype._fresh = function (tx) {
    if (!tx || !tx.id) return null;
    this._sync();
    return this._lookup(tx.id) || tx;
  };""",
 """  Wallet.prototype._fresh = function (tx) {
    if (!tx || !tx.id) return null;
    this._legacyEnsure();                  /* 内存态为准：不中途 _sync 丢弃未提交状态 */
    return this._lookup(tx.id) || tx;
  };"""),
("""  Wallet.prototype._legacyById = function (id) {
    this._sync();
    return this._lookup(id);
  };""",
 """  Wallet.prototype._legacyById = function (id) {
    this._legacyEnsure();
    return this._lookup(id);
  };"""),
("""    var skip = {};
    if (opt.skipIds) for (var s = 0; s < opt.skipIds.length; s++) skip[opt.skipIds[s]] = 1;
    var now = Date.now();
    var minAge = Math.max(0, +opt.minAgeMs || 0);
    this._sync();
    var n = 0;""",
 """    var skip = {};
    if (opt.skipIds) for (var s = 0; s < opt.skipIds.length; s++) skip[opt.skipIds[s]] = 1;
    var now = Date.now();
    var minAge = Math.max(0, +opt.minAgeMs || 0);
    this._legacyEnsure();
    var n = 0;"""),
("""  Wallet.prototype._legacySettle = function (tx, payout) {
    if (typeof tx === "string") { this._sync(); tx = this._lookup(tx); }""",
 """  Wallet.prototype._legacySettle = function (tx, payout) {
    if (typeof tx === "string") { this._legacyEnsure(); tx = this._lookup(tx); }"""),
("""  Wallet.prototype._legacyRefund = function (tx) {
    if (typeof tx === "string") { this._sync(); tx = this._lookup(tx); }""",
 """  Wallet.prototype._legacyRefund = function (tx) {
    if (typeof tx === "string") { this._legacyEnsure(); tx = this._lookup(tx); }"""),
]
for old, new in pairs:
    assert s.count(old) == 1, old[:60]
    s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("wallet 内存态一致性修正 OK")
