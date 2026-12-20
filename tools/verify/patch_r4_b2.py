# -*- coding: utf-8 -*-
"""第四轮批次2：P1-1 closeRound roundKey 幂等（IDB settlements + legacy）+ P1-2 baccarat 旧档 adjust。"""
import io

# ================= idb_store.js：DB v3 + settlements + roundKey =================
p = "core/idb_store.js"
s = io.open(p, encoding="utf-8").read()

pairs = [
("""  var DB_NAME = "casino_wallet";
  var DB_VER = 2;""",
 """  var DB_NAME = "casino_wallet";
  var DB_VER = 3;"""),
("""        if (!db.objectStoreNames.contains("rounds")) db.createObjectStore("rounds");""",
 """        if (!db.objectStoreNames.contains("rounds")) db.createObjectStore("rounds");
        if (!db.objectStoreNames.contains("settlements")) db.createObjectStore("settlements");"""),
(""" *    rounds    out-of-line key：`game` → {doc, t}（牌局存档：手局/牌靴/座位快照）""",
 """ *    rounds    out-of-line key：`game` → {doc, t}（牌局存档：手局/牌靴/座位快照）
 *    settlements out-of-line key：`game|roundKey` → {total, t}（整局结算登记，
 *              同 roundKey 重复 closeRound 一律 no-op——交易 id 丢失也能防重复派彩）"""),
# closeRound：roundKey 幂等
("""  Store.prototype.closeRound = function (ids, totalReturn, game) {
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
        }""",
 """  Store.prototype.closeRound = function (ids, totalReturn, game, roundKey) {
    totalReturn = Math.max(0, Math.floor(totalReturn || 0));
    ids = ids || [];
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "txns", "log", "settlements"], "readwrite");
      var acc = tx.objectStore("accounts"), txns = tx.objectStore("txns"), log = tx.objectStore("log");
      var settlements = tx.objectStore("settlements");
      nextSeq(acc);
      var result = null;
      tx.oncomplete = function () { resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("tx failed")); };
      var skey = roundKey ? (game + "|" + roundKey) : null;
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        if (!ids.length && !skey && totalReturn > 0) {
          /* P1-1：空交易 id + 无 roundKey 的非零结算 = 无法防重复派彩，拒绝 */
          result = { ok: false, already: "missing_round_key", balance: bal };
          return;
        }
        if (!ids.length) {
          if (skey) {
            settlements.get(skey).onsuccess = function (se) {
              if (se.target.result) {                     /* 同 roundKey 已结算：no-op */
                result = { ok: false, already: "settled", balance: bal };
                return;
              }
              var after0 = bal + totalReturn, now0 = Date.now();
              if (after0 !== bal) acc.put(after0, "credits");
              settlements.put({ total: totalReturn, t: now0 }, skey);
              log.add({ id: uid(), game: game, type: "SETTLE", amount: totalReturn, before: bal, after: after0, status: "SETTLED", t: now0 });
              result = { ok: true, balance: after0 };
            };
            return;
          }
          var after0 = bal + totalReturn, now0 = Date.now();
          if (after0 !== bal) acc.put(after0, "credits");
          log.add({ id: uid(), game: game, type: "SETTLE", amount: totalReturn, before: bal, after: after0, status: "SETTLED", t: now0 });
          result = { ok: true, balance: after0 };
          return;
        }
        if (skey) {
          settlements.get(skey).onsuccess = function (se) {
            if (se.target.result) { result = { ok: false, already: "settled", balance: bal }; return; }
            _doClose(bal);
          };
        } else {
          _doClose(bal);
        }
        function _doClose(bal0) {"""),
]
assert s.count(pairs[0][0]) == 1
s = s.replace(*pairs[0])
assert s.count(pairs[1][0]) == 1
s = s.replace(*pairs[1])
assert s.count(pairs[2][0]) == 1
s = s.replace(*pairs[2])

# 现在全量预检段的 bal 引用与收口逻辑要挂进 _doClose——把旧预检体改为 _doClose(bal0) 内
old = """        txns.getAll().onsuccess = function (e2) {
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
  };"""
new = """          txns.getAll().onsuccess = function (e2) {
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
            if (fail) { result = { ok: false, already: fail, balance: bal0 }; return; }  /* 整事务不变 */
            var now = Date.now(), after = bal0 + totalReturn;
            targets.forEach(function (t) { t.status = "SETTLED"; t.closedAt = now; txns.put(t); });
            if (after !== bal0) acc.put(after, "credits");
            if (skey) settlements.put({ total: totalReturn, t: now }, skey);
            log.add({ id: uid(), game: game, type: "SETTLE", amount: totalReturn, before: bal0, after: after, status: "SETTLED", t: now });
            result = { ok: true, balance: after };
          };
        }
      };
    });
  };"""
assert s.count(old) == 1
s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("idb_store.js OK")

# clearAll 一并清 settlements
old = """      var tx = self.db.transaction(["accounts", "txns", "log", "rounds"], "readwrite");
      tx.objectStore("accounts").clear();
      tx.objectStore("txns").clear();
      tx.objectStore("log").clear();
      tx.objectStore("rounds").clear();"""
new = """      var tx = self.db.transaction(["accounts", "txns", "log", "rounds", "settlements"], "readwrite");
      tx.objectStore("accounts").clear();
      tx.objectStore("txns").clear();
      tx.objectStore("log").clear();
      tx.objectStore("rounds").clear();
      tx.objectStore("settlements").clear();"""
assert s.count(old) == 1
s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("clearAll OK")

# ================= wallet.js：closeRound 传 roundKey + legacy settlements =================
p = "core/wallet.js"
s = io.open(p, encoding="utf-8").read()

pairs = [
("""  Wallet.prototype.closeRound = function (ids, totalReturn) {
    var self = this;
    ids = ids || [];
    totalReturn = Math.max(0, Math.floor(totalReturn || 0));
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.closeRound(ids, totalReturn, self.game).then(function (r) {""",
 """  Wallet.prototype.closeRound = function (ids, totalReturn, roundKey) {
    var self = this;
    ids = ids || [];
    totalReturn = Math.max(0, Math.floor(totalReturn || 0));
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.closeRound(ids, totalReturn, self.game, roundKey).then(function (r) {"""),
("""var _r = self._legacyCloseRound(ids, totalReturn);""",
 """var _r = self._legacyCloseRound(ids, totalReturn, roundKey);"""),
# legacy settlements
("""      if (raw && raw.v === 2 && isFinite(raw.credits)) {
      this.journal = Array.isArray(raw.journal) ? raw.journal : [];
      this._st = { credits: Math.max(0, Math.floor(raw.credits)), card: Math.max(0, Math.floor(raw.card || 0)), journal: this.journal };""",
 None),  # 占位，不用
]
for old, new in pairs:
    if new is None:
        continue
    assert s.count(old) == 1, old[:60]
    s = s.replace(old, new)

# _legacyCloseRound：roundKey 幂等 + 空 ids 无 key 拒绝
old = """  Wallet.prototype._legacyCloseRound = function (ids, totalReturn) {
    ids = ids || [];
    var st = this._legacyEnsure();
    var pending = [], wrong = false;
    for (var i = 0; i < ids.length; i++) {
      var e = this._lookup(ids[i]);
      if (!e) continue;
      if (this.game && e.game && e.game !== this.game) { wrong = true; break; }  /* P0-1：任一跨 game 整局拒绝 */
      if (e.status === "PENDING") pending.push(e);
    }
    if (ids.length && (wrong || !pending.length)) return st.credits;"""
new = """  Wallet.prototype._legacyCloseRound = function (ids, totalReturn, roundKey) {
    ids = ids || [];
    var st = this._legacyEnsure();
    st.settlements = st.settlements || {};
    var skey = roundKey ? (this.game + "|" + roundKey) : null;
    if (skey && st.settlements[skey] != null) return st.credits;   /* P1-1：同 roundKey no-op */
    if (!ids.length && !skey && totalReturn > 0) return st.credits; /* 空 id 无 key：拒绝非零结算 */
    var pending = [], wrong = false;
    for (var i = 0; i < ids.length; i++) {
      var e = this._lookup(ids[i]);
      if (!e) continue;
      if (this.game && e.game && e.game !== this.game) { wrong = true; break; }  /* P0-1：任一跨 game 整局拒绝 */
      if (e.status === "PENDING") pending.push(e);
    }
    if (ids.length && (wrong || !pending.length)) return st.credits;"""
assert s.count(old) == 1
s = s.replace(old, new)
old = """    if (after !== before) st.credits = after;
    st.journal.push({
      id: uid(), game: this.game, type: "SETTLE",
      amount: totalReturn, before: before, after: after,
      status: "SETTLED", t: Date.now()
    });
    this._commitLegacy();
    return after;
  };"""
new = """    if (after !== before) st.credits = after;
    st.journal.push({
      id: uid(), game: this.game, type: "SETTLE",
      amount: totalReturn, before: before, after: after,
      status: "SETTLED", t: Date.now()
    });
    if (skey) st.settlements[skey] = { total: totalReturn, t: Date.now() };
    this._commitLegacy();
    return after;
  };"""
assert s.count(old) == 1
s = s.replace(old, new)
# _legacyEnsure 组装加 settlements + commit 序列化
old = """      this.journal = Array.isArray(raw.journal) ? raw.journal : [];
      this._st = { credits: Math.max(0, Math.floor(raw.credits)), card: Math.max(0, Math.floor(raw.card || 0)), journal: this.journal };"""
new = """      this.journal = Array.isArray(raw.journal) ? raw.journal : [];
      this._st = { credits: Math.max(0, Math.floor(raw.credits)), card: Math.max(0, Math.floor(raw.card || 0)), journal: this.journal,
                   settlements: (raw.settlements && typeof raw.settlements === "object") ? raw.settlements : {} };"""
assert s.count(old) == 1
s = s.replace(old, new)
old = """      this.journal = loadJournal();
      this._st = { credits: Math.max(0, Math.floor(loadNum(this.creditsKey, 0))),
                   card: Math.max(0, Math.floor(loadNum(this.cardKey, 0))), journal: this.journal };"""
new = """      this.journal = loadJournal();
      this._st = { credits: Math.max(0, Math.floor(loadNum(this.creditsKey, 0))),
                   card: Math.max(0, Math.floor(loadNum(this.cardKey, 0))), journal: this.journal,
                   settlements: {} };"""
assert s.count(old) == 1
s = s.replace(old, new)
old = """    try { localStorage.setItem(STATE_KEY, JSON.stringify({ v: 2, credits: st.credits, card: st.card, journal: st.journal.slice(-JCAP) })); } catch (e) {}"""
new = """    try { localStorage.setItem(STATE_KEY, JSON.stringify({ v: 2, credits: st.credits, card: st.card, journal: st.journal.slice(-JCAP), settlements: st.settlements || {} })); } catch (e) {}"""
assert s.count(old) == 1
s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("wallet.js OK")
