# -*- coding: utf-8 -*-
"""钱包视图/事件收口补丁：idb_store 单调 seq + balances()；wallet 镜像防回退 + BroadcastChannel 广播 + refresh/subscribe。"""
import io

# ---------------- idb_store.js ----------------
p = "core/idb_store.js"
s = io.open(p, encoding="utf-8").read()

# 1) nextSeq 辅助
old = """  function Store(db) {
    this.db = db;
  }
"""
new = """  function Store(db) {
    this.db = db;
  }

  /* 每个写事务把全局序号 accounts["seq"] +1：localStorage 镜像回写据此判新旧，
     防止「较慢的旧快照」覆盖掉「较新的镜像」（跨标签页并发的经典回退竞态）。 */
  function nextSeq(acc) {
    acc.get("seq").onsuccess = function (e) {
      acc.put(Math.max(0, Math.floor(e.target.result || 0)) + 1, "seq");
    };
  }
"""
assert s.count(old) == 1
s = s.replace(old, new)

# 2) 所有写事务在 acc 创建后调用 nextSeq(acc)
n = 0
for decl in [
    '      var acc = tx.objectStore("accounts"), txns = tx.objectStore("txns"), log = tx.objectStore("log");\n',
    '      var acc = tx.objectStore("accounts"), log = tx.objectStore("log");\n',
    '      var acc = tx.objectStore("accounts");\n',
]:
    cnt = s.count(decl)
    s = s.replace(decl, decl + "      nextSeq(acc);\n")
    n += cnt
print("idb_store 写事务注入 nextSeq:", n)

# 3) snapshot 增加 seq
old = """      var out = { credits: 0, card: 0, txns: [], log: [] };
      acc.get("credits").onsuccess = function (e) {"""
new = """      var out = { credits: 0, card: 0, seq: 0, txns: [], log: [] };
      acc.get("seq").onsuccess = function (e) {
        out.seq = Math.max(0, Math.floor(e.target.result || 0));
      };
      acc.get("credits").onsuccess = function (e) {"""
assert s.count(old) == 1
s = s.replace(old, new)

# 4) balances() 轻量只读（视图刷新用，不读全量流水）
old = """  /* 首次运行引导：IDB 还没有余额记录时，用镜像/页面初值播种（各账户独立判断） */"""
new = """  /* 轻量余额读取（视图刷新用）：只读 accounts，不搬全量流水 */
  Store.prototype.balances = function () {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts"], "readonly");
      var acc = tx.objectStore("accounts");
      var out = { credits: 0, card: 0, seq: 0 };
      acc.get("credits").onsuccess = function (e) {
        out.credits = Math.max(0, Math.floor(e.target.result || 0));
      };
      acc.get("card").onsuccess = function (e) {
        out.card = Math.max(0, Math.floor(e.target.result || 0));
      };
      acc.get("seq").onsuccess = function (e) {
        out.seq = Math.max(0, Math.floor(e.target.result || 0));
      };
      tx.oncomplete = function () { resolve(out); };
      tx.onerror = function () { reject(tx.error || new Error("balances error")); };
    });
  };

  /* 首次运行引导：IDB 还没有余额记录时，用镜像/页面初值播种（各账户独立判断） */"""
assert s.count(old) == 1
s = s.replace(old, new)

io.open(p, "w", encoding="utf-8", newline="").write(s)
print("idb_store.js OK")

# ---------------- wallet.js ----------------
p = "core/wallet.js"
s = io.open(p, encoding="utf-8").read()

# 1) 模块级：BC 广播 + 订阅表
old = """  var JKEY = "slot_wallet_journal";
  var JCAP = 200;
"""
new = """  var JKEY = "slot_wallet_journal";
  var JCAP = 200;
  var SEQ_KEY = "slot_wallet_seq";       /* 镜像对应账本序号：防旧快照回写覆盖新镜像 */

  /* 跨标签页通知：本页账本提交成功后广播，别的标签页收到后从权威账本 refresh()
     再刷新视图。storage 事件只是兜底（镜像写失败/冻结丢失时仍能靠广播补上）。 */
  var _bc = null, _subs = [];
  function ensureBC() {
    if (_bc) return _bc;
    if (typeof window === "undefined" || typeof window.document === "undefined") return null;
    if (typeof BroadcastChannel === "undefined") return null;
    try {
      _bc = new BroadcastChannel("casino_wallet");
      _bc.onmessage = function (ev) {
        var m = ev.data || {};
        if (m.type !== "wallet") return;
        _subs.slice().forEach(function (s) {
          s.w.refresh().then(function (b) { try { s.fn(b, m); } catch (e) {} });
        });
      };
    } catch (e) { _bc = null; }
    return _bc;
  }
  function notifyOthers(game, snap) {
    var bc = ensureBC();
    if (!bc) return;
    try {
      bc.postMessage({ type: "wallet", game: game,
                       credits: snap && snap.credits, card: snap && snap.card, seq: snap && snap.seq });
    } catch (e) {}
  }
"""
assert s.count(old) == 1
s = s.replace(old, new)

# 2) _mirrorFrom：seq 守卫 + log 可选
old = """  Wallet.prototype._mirrorFrom = function (snap) {
    save(this.creditsKey, snap.credits);
    if (snap.card !== undefined) save(this.cardKey, snap.card);
    try { localStorage.setItem(JKEY, JSON.stringify((snap.log || []).slice(-JCAP))); } catch (e) {}
  };"""
new = """  Wallet.prototype._mirrorFrom = function (snap) {
    if (snap.seq != null) {
      var curSeq = loadNum(SEQ_KEY, 0);
      if (snap.seq < curSeq) return;          /* 旧快照：不得回退镜像 */
      save(SEQ_KEY, snap.seq);
    }
    save(this.creditsKey, Math.max(0, Math.floor(snap.credits || 0)));
    if (snap.card !== undefined) save(this.cardKey, Math.max(0, Math.floor(snap.card || 0)));
    if (Array.isArray(snap.log)) {
      try { localStorage.setItem(JKEY, JSON.stringify(snap.log.slice(-JCAP))); } catch (e) {}
    }
  };"""
assert s.count(old) == 1
s = s.replace(old, new)

# 3) _afterIdb：镜像更新后广播
old = """  /* IDB 事务成功后刷新镜像，再解析出操作结果 */
  Wallet.prototype._afterIdb = function (res) {
    var self = this;
    return this._store.snapshot().then(function (snap) {
      self._mirrorFrom(snap);
      return res;
    });
  };"""
new = """  /* IDB 事务成功后刷新镜像并广播给别的标签页，再解析出操作结果 */
  Wallet.prototype._afterIdb = function (res) {
    var self = this;
    return this._store.snapshot().then(function (snap) {
      self._mirrorFrom(snap);
      notifyOthers(self.game, snap);
      return res;
    });
  };

  Wallet.prototype._notifyLegacy = function () {
    notifyOthers(this.game, { credits: this.balance(), card: this.cardBalance() });
  };

  /* 从权威账本刷新镜像与余额视图（视图刷新统一入口；不会回退镜像） */
  Wallet.prototype.refresh = function () {
    var self = this;
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store) {
        return self._store.balances().then(function (b) {
          self._mirrorFrom(b);
          return { credits: self.balance(), card: self.cardBalance() };
        });
      }
      return { credits: self.balance(), card: self.cardBalance() };
    }).catch(function () {
      return { credits: self.balance(), card: self.cardBalance() };
    });
  };

  /* 订阅「别的标签页改了账本」：fn(balances, msg)；本页自身提交不会回调本页 */
  Wallet.prototype.subscribe = function (fn) {
    if (typeof fn !== "function") return;
    if (!ensureBC()) return;
    for (var i = 0; i < _subs.length; i++) {
      if (_subs[i].w === this && _subs[i].fn === fn) return;
    }
    _subs.push({ w: this, fn: fn });
  };"""
assert s.count(old) == 1
s = s.replace(old, new)

# 4) legacy 分支：每次操作后广播
for name, args in [
    ("_legacyBet", "amount"), ("_legacyStake", "amount"), ("_legacySettle", "tx, payout"),
    ("_legacyRefund", "tx"), ("_legacyCloseRound", "ids, totalReturn"), ("_legacyRecover", "opt"),
    ("_legacyAdjust", "delta"), ("_legacySetTo", "target"), ("_legacyTransferCard", "dir, amount"),
]:
    old = "return Promise.resolve(self.%s(%s));" % (name, args)
    new = "var _r = self.%s(%s); self._notifyLegacy(); return Promise.resolve(_r);" % (name, args)
    assert s.count(old) == 1, (name, s.count(old))
    s = s.replace(old, new)

io.open(p, "w", encoding="utf-8", newline="").write(s)
print("wallet.js OK")
