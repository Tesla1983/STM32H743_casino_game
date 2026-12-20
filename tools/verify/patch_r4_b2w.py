# -*- coding: utf-8 -*-
"""wallet.js roundKey 改造（closeRound 签名 + legacy settlements 幂等）。"""
import io
p = "core/wallet.js"
s = io.open(p, encoding="utf-8").read()

pairs = [
('''  Wallet.prototype.closeRound = function (ids, totalReturn) {
    var self = this;
    ids = ids || [];
    totalReturn = Math.max(0, Math.floor(totalReturn || 0));
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.closeRound(ids, totalReturn, self.game).then(function (r) {''',
 '''  Wallet.prototype.closeRound = function (ids, totalReturn, roundKey) {
    var self = this;
    ids = ids || [];
    totalReturn = Math.max(0, Math.floor(totalReturn || 0));
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.closeRound(ids, totalReturn, self.game, roundKey).then(function (r) {'''),
('var _r = self._legacyCloseRound(ids, totalReturn); self._notifyLegacy(); return _r;',
 'var _r = self._legacyCloseRound(ids, totalReturn, roundKey); self._notifyLegacy(); return _r;'),
('''  Wallet.prototype._legacyCloseRound = function (ids, totalReturn) {
    ids = ids || [];
    var st = this._legacyEnsure();
    var pending = [], wrong = false;''',
 '''  Wallet.prototype._legacyCloseRound = function (ids, totalReturn, roundKey) {
    ids = ids || [];
    var st = this._legacyEnsure();
    st.settlements = st.settlements || {};
    var skey = roundKey ? (this.game + "|" + roundKey) : null;
    if (skey && st.settlements[skey] != null) return st.credits;    /* P1-1：同 roundKey no-op */
    if (!ids.length && !skey && totalReturn > 0) return st.credits; /* 空 id 无 key：拒绝非零结算 */
    var pending = [], wrong = false;'''),
('''    if (after !== before) st.credits = after;
    st.journal.push({
      id: uid(), game: this.game, type: "SETTLE",
      amount: totalReturn, before: before, after: after,
      status: "SETTLED", t: Date.now()
    });
    this._commitLegacy();
    return after;
  };''',
 '''    if (after !== before) st.credits = after;
    st.journal.push({
      id: uid(), game: this.game, type: "SETTLE",
      amount: totalReturn, before: before, after: after,
      status: "SETTLED", t: Date.now()
    });
    if (skey) st.settlements[skey] = { total: totalReturn, t: Date.now() };
    this._commitLegacy();
    return after;
  };'''),
('''      this._st = { credits: Math.max(0, Math.floor(raw.credits)), card: Math.max(0, Math.floor(raw.card || 0)), journal: this.journal };''',
 '''      this._st = { credits: Math.max(0, Math.floor(raw.credits)), card: Math.max(0, Math.floor(raw.card || 0)), journal: this.journal,
                   settlements: (raw.settlements && typeof raw.settlements === "object") ? raw.settlements : {} };'''),
('''      this._st = { credits: Math.max(0, Math.floor(loadNum(this.creditsKey, 0))),
                   card: Math.max(0, Math.floor(loadNum(this.cardKey, 0))), journal: this.journal };''',
 '''      this._st = { credits: Math.max(0, Math.floor(loadNum(this.creditsKey, 0))),
                   card: Math.max(0, Math.floor(loadNum(this.cardKey, 0))), journal: this.journal,
                   settlements: {} };'''),
('''    try { localStorage.setItem(STATE_KEY, JSON.stringify({ v: 2, credits: st.credits, card: st.card, journal: st.journal.slice(-JCAP) })); } catch (e) {}''',
 '''    try { localStorage.setItem(STATE_KEY, JSON.stringify({ v: 2, credits: st.credits, card: st.card, journal: st.journal.slice(-JCAP), settlements: st.settlements || {} })); } catch (e) {}'''),
]
for old, new in pairs:
    assert s.count(old) == 1, old[:70]
    s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("wallet.js OK")
