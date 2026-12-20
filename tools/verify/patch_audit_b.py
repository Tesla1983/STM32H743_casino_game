# -*- coding: utf-8 -*-
"""审计批次B（P0-1 game 归属校验 + P1-1 crypto UUID + 唯一键冲突重试 + 统一错误码）。"""
import io

# ================= idb_store.js =================
p = "core/idb_store.js"
s = io.open(p, encoding="utf-8").read()

pairs = [
# P1-1：uid 改 crypto 优先
("""  function uid() {
    return "w" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }""",
 """  /* P1-1：交易 ID 与游戏随机性明确分离——优先 crypto 128bit；
     Date.now+Math.random 仅作最后回退（Node 桩环境）。 */
  function uid() {
    try {
      if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
      if (typeof crypto !== "undefined" && crypto.getRandomValues) {
        var b = crypto.getRandomValues(new Uint8Array(16));
        var h = "";
        for (var i = 0; i < 16; i++) h += ("0" + b[i].toString(16)).slice(-2);
        return "w" + h;
      }
    } catch (e) {}
    return "w" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  /* P1-1：txns keyPath=id 唯一键冲突重试（UUID 冲突理论极低，防御性兜底） */
  function putUniqueTxn(txns, obj, onDone) {
    var tries = 0;
    (function attempt() {
      txns.get(obj.id).onsuccess = function (e) {
        if (e.target.result && ++tries < 3) { obj.id = uid(); attempt(); return; }
        txns.put(obj);
        if (onDone) onDone();
      };
    })();
  }"""),
# bet：走 putUniqueTxn（log.add 在 onDone 里，id 最终确定后才写）
("""        var after = bal - amount, id = uid(), t = Date.now();
        acc.put(after, "credits");
        var obj = { id: id, game: game, type: "BET", amount: amount, before: bal, after: after, status: "PENDING", t: t };
        txns.put(obj);
        log.add({ id: id, game: game, type: "BET", amount: amount, before: bal, after: after, status: "PENDING", t: t });
        result = { ok: true, txn: obj, balance: after };""",
 """        var after = bal - amount, id = uid(), t = Date.now();
        acc.put(after, "credits");
        var obj = { id: id, game: game, type: "BET", amount: amount, before: bal, after: after, status: "PENDING", t: t };
        putUniqueTxn(txns, obj, function () {
          log.add({ id: obj.id, game: game, type: "BET", amount: amount, before: bal, after: after, status: "PENDING", t: t });
        });
        result = { ok: true, txn: obj, balance: after };"""),
# stake 同
("""        var obj = { id: id, game: game, type: "BET", amount: amount, before: bal, after: bal, status: "PENDING", t: t };
        txns.put(obj);
        log.add({ id: id, game: game, type: "BET", amount: amount, before: bal, after: bal, status: "PENDING", t: t });
        result = { ok: true, txn: obj, balance: bal };""",
 """        var obj = { id: id, game: game, type: "BET", amount: amount, before: bal, after: bal, status: "PENDING", t: t };
        putUniqueTxn(txns, obj, function () {
          log.add({ id: obj.id, game: game, type: "BET", amount: amount, before: bal, after: bal, status: "PENDING", t: t });
        });
        result = { ok: true, txn: obj, balance: bal };"""),
# P0-1：settle 加 expectedGame
("""  /* 结算：事务内重读 tx → 仅 PENDING 可结算（幂等）；payout=0 也置 SETTLED */
  Store.prototype.settle = function (id, payout) {""",
 """  /* 结算：事务内重读 tx → 仅 PENDING 可结算（幂等）；payout=0 也置 SETTLED。
     P0-1：expectedGame 归属校验在事务内强制——跨游戏 ID 一律 wrong_game 拒绝。 */
  Store.prototype.settle = function (id, payout, expectedGame) {"""),
("""          var t = e2.target.result;
          if (!t) { result = { ok: false, already: "missing", balance: bal }; return; }
          if (t.status !== "PENDING") { result = { ok: false, already: t.status, balance: bal }; return; }
          var after = bal + payout, now = Date.now();
          t.status = "SETTLED"; t.payout = payout; t.closedAt = now;""",
 """          var t = e2.target.result;
          if (!t) { result = { ok: false, already: "missing", balance: bal }; return; }
          if (expectedGame && t.game !== expectedGame) { result = { ok: false, already: "wrong_game", balance: bal }; return; }
          if (t.status !== "PENDING") { result = { ok: false, already: t.status, balance: bal }; return; }
          var after = bal + payout, now = Date.now();
          t.status = "SETTLED"; t.payout = payout; t.closedAt = now;"""),
# P0-1：refund 加 expectedGame
("""  /* 退款：事务内重读 tx → 仅 PENDING 可退（已 SETTLED 拒绝退款）；原额退回 */
  Store.prototype.refund = function (id) {""",
 """  /* 退款：事务内重读 tx → 仅 PENDING 可退（已 SETTLED 拒绝退款）；原额退回。
     P0-1：expectedGame 归属校验同 settle。 */
  Store.prototype.refund = function (id, expectedGame) {"""),
("""          var t = e2.target.result;
          if (!t) { result = { ok: false, already: "missing", balance: bal }; return; }
          if (t.status !== "PENDING") { result = { ok: false, already: t.status, balance: bal }; return; }
          var after = bal + t.amount, now = Date.now();""",
 """          var t = e2.target.result;
          if (!t) { result = { ok: false, already: "missing", balance: bal }; return; }
          if (expectedGame && t.game !== expectedGame) { result = { ok: false, already: "wrong_game", balance: bal }; return; }
          if (t.status !== "PENDING") { result = { ok: false, already: t.status, balance: bal }; return; }
          var after = bal + t.amount, now = Date.now();"""),
# P0-1：closeRound 全量预检（任一失败整事务不变）
("""  /* 整局收口：事务内逐个重读 ids，全非 PENDING → 幂等 no-op；
     否则 PENDING→SETTLED，余额加 totalReturn 并记一条 SETTLE。 */
  Store.prototype.closeRound = function (ids, totalReturn, game) {
    totalReturn = Math.max(0, Math.floor(totalReturn || 0));
    ids = ids || [];
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "txns", "log"], "readwrite");
      var acc = tx.objectStore("accounts"), txns = tx.objectStore("txns"), log = tx.objectStore("log");
      nextSeq(acc);
      var result = null;
      tx.oncomplete = function () { resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("tx failed")); };
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        function finish(anyPending) {
          if (ids.length && !anyPending) { result = { ok: false, already: true, balance: bal }; return; }
          var after = bal + totalReturn, now = Date.now();
          if (after !== bal) acc.put(after, "credits");
          log.add({ id: uid(), game: game, type: "SETTLE", amount: totalReturn, before: bal, after: after, status: "SETTLED", t: now });
          result = { ok: true, balance: after };
        }
        if (!ids.length) { finish(true); return; }
        var remaining = ids.length, anyPending = false;
        ids.forEach(function (id) {
          txns.get(id).onsuccess = function (e2) {
            var t = e2.target.result;
            if (t && t.status === "PENDING") {
              t.status = "SETTLED"; t.closedAt = Date.now();
              txns.put(t);
              anyPending = true;
            }
            if (--remaining === 0) finish(anyPending);
          };
        });
      };
    });
  };""",
 """  /* 整局收口：事务内先全量预检——所有 id 存在、归属同一 game、均可关闭；
     任一失败（missing / wrong_game / 已终态）整事务不变，绝不部分关闭。
     预检通过才统一 PENDING→SETTLED + 余额加 totalReturn + 记一条 SETTLE。 */
  Store.prototype.closeRound = function (ids, totalReturn, game) {
    totalReturn = Math.max(0, Math.floor(totalReturn || 0));
    ids = ids || [];
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "txns", "log"], "readwrite");
      var acc = tx.objectStore("accounts"), txns = tx.objectStore("txns"), log = tx.objectStore("log");
      nextSeq(acc);
      var result = null;
      tx.oncomplete = function () { resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("tx failed")); };
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        if (!ids.length) {
          var after0 = bal + totalReturn, now0 = Date.now();
          if (after0 !== bal) acc.put(after0, "credits");
          log.add({ id: uid(), game: game, type: "SETTLE", amount: totalReturn, before: bal, after: after0, status: "SETTLED", t: now0 });
          result = { ok: true, balance: after0 };
          return;
        }
        txns.getAll().onsuccess = function (e2) {
          var map = {};
          (e2.target.result || []).forEach(function (t) { map[t.id] = t; });
          var fail = null, targets = [];
          for (var i = 0; i < ids.length; i++) {
            var t = map[ids[i]];
            if (!t) { fail = fail || "missing"; continue; }
            if (game && t.game !== game) { fail = fail || "wrong_game"; continue; }
            if (t.status !== "PENDING") { fail = fail || t.status; continue; }
            targets.push(t);
          }
          if (fail) { result = { ok: false, already: fail, balance: bal }; return; }  /* 整事务不变 */
          var now = Date.now(), after = bal + totalReturn;
          targets.forEach(function (t) { t.status = "SETTLED"; t.closedAt = now; txns.put(t); });
          if (after !== bal) acc.put(after, "credits");
          log.add({ id: uid(), game: game, type: "SETTLE", amount: totalReturn, before: bal, after: after, status: "SETTLED", t: now });
          result = { ok: true, balance: after };
        };
      };
    });
  };"""),
# 方法签名注释同步
(""" *    settle(id, payout)              → {ok, already?, balance}（payout=0 也关闭）
 *    refund(id)                      → {ok, already?, balance}
 *    closeRound(ids, totalReturn, game) → {ok, already?, balance}（整局幂等）""",
 """ *    settle(id, payout, expectedGame) → {ok, already?: missing|wrong_game|<status>, balance}
 *    refund(id, expectedGame)        → {ok, already?: missing|wrong_game|<status>, balance}
 *    closeRound(ids, totalReturn, game) → {ok, already?, balance}（全量预检，任一失败整事务不变）"""),
]
for old, new in pairs:
    assert s.count(old) == 1, old[:70]
    s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("idb_store.js OK")

# ================= wallet.js =================
p = "core/wallet.js"
s = io.open(p, encoding="utf-8").read()

pairs = [
# settle 传 game
("""        return self._store.settle(id, payout).then(function (r) {""",
 """        return self._store.settle(id, payout, self.game).then(function (r) {"""),
# refund 传 game
("""        return self._store.refund(id).then(function (r) {""",
 """        return self._store.refund(id, self.game).then(function (r) {"""),
# legacy settle 归属校验
("""  Wallet.prototype._legacySettle = function (tx, payout) {
    if (typeof tx === "string") { this._legacyEnsure(); tx = this._lookup(tx); }
    var cur = this._fresh(tx);
    if (!cur || cur.status !== "PENDING") {""",
 """  Wallet.prototype._legacySettle = function (tx, payout) {
    if (typeof tx === "string") { this._legacyEnsure(); tx = this._lookup(tx); }
    var cur = this._fresh(tx);
    if (cur && this.game && cur.game && cur.game !== this.game) {   /* P0-1：跨游戏拒绝 */
      if (tx) tx.status = cur.status;
      return this.balance();
    }
    if (!cur || cur.status !== "PENDING") {"""),
# legacy refund 归属校验
("""  Wallet.prototype._legacyRefund = function (tx) {
    if (typeof tx === "string") { this._legacyEnsure(); tx = this._lookup(tx); }
    var cur = this._fresh(tx);
    if (!cur || cur.status !== "PENDING") {""",
 """  Wallet.prototype._legacyRefund = function (tx) {
    if (typeof tx === "string") { this._legacyEnsure(); tx = this._lookup(tx); }
    var cur = this._fresh(tx);
    if (cur && this.game && cur.game && cur.game !== this.game) {   /* P0-1：跨游戏拒绝 */
      if (tx) tx.status = cur.status;
      return this.balance();
    }
    if (!cur || cur.status !== "PENDING") {"""),
# legacy closeRound：先预检再改（任一跨 game / 全非 PENDING → 整局拒绝）
("""  Wallet.prototype._legacyCloseRound = function (ids, totalReturn) {
    ids = ids || [];
    var st = this._legacyEnsure();
    var anyPending = false;
    for (var i = 0; i < ids.length; i++) {
      var e = this._lookup(ids[i]);
      if (e && e.status === "PENDING") { e.status = "SETTLED"; anyPending = true; }
    }
    if (ids.length && !anyPending) return st.credits;""",
 """  Wallet.prototype._legacyCloseRound = function (ids, totalReturn) {
    ids = ids || [];
    var st = this._legacyEnsure();
    var pending = [], wrong = false;
    for (var i = 0; i < ids.length; i++) {
      var e = this._lookup(ids[i]);
      if (!e) continue;
      if (this.game && e.game && e.game !== this.game) { wrong = true; break; }  /* P0-1：任一跨 game 整局拒绝 */
      if (e.status === "PENDING") pending.push(e);
    }
    if (ids.length && (wrong || !pending.length)) return st.credits;
    pending.forEach(function (e) { e.status = "SETTLED"; e.closedAt = Date.now(); });"""),
]
for old, new in pairs:
    assert s.count(old) == 1, old[:70]
    s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("wallet.js OK")
