# -*- coding: utf-8 -*-
"""里程碑收尾批次：idb_store 增 rounds 牌局存档 store；wallet legacy 单键原子写。"""
import io

# ================= idb_store.js：rounds store =================
p = "core/idb_store.js"
s = io.open(p, encoding="utf-8").read()

pairs = [
(""" *  结构（DB `casino_wallet` v1）：
 *    accounts  out-of-line key：`"credits"` → 整数余额""",
 """ *  结构（DB `casino_wallet` v2）：
 *    accounts  out-of-line key：`"credits"`/`"card"` → 整数余额；`"seq"` → 全局序号
 *    rounds    out-of-line key：`game` → {doc, t}（牌局存档：手局/牌靴/座位快照）"""),
("""  var DB_NAME = "casino_wallet";
  var DB_VER = 1;""",
 """  var DB_NAME = "casino_wallet";
  var DB_VER = 2;"""),
("""        if (!db.objectStoreNames.contains("accounts")) db.createObjectStore("accounts");
        if (!db.objectStoreNames.contains("txns")) db.createObjectStore("txns", { keyPath: "id" });
        if (!db.objectStoreNames.contains("log")) db.createObjectStore("log", { autoIncrement: true });""",
 """        if (!db.objectStoreNames.contains("accounts")) db.createObjectStore("accounts");
        if (!db.objectStoreNames.contains("txns")) db.createObjectStore("txns", { keyPath: "id" });
        if (!db.objectStoreNames.contains("log")) db.createObjectStore("log", { autoIncrement: true });
        if (!db.objectStoreNames.contains("rounds")) db.createObjectStore("rounds");"""),
("""  /* 清空账本（测试/重置用） */
  Store.prototype.clearAll = function () {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "txns", "log"], "readwrite");
      tx.objectStore("accounts").clear();
      tx.objectStore("txns").clear();
      tx.objectStore("log").clear();""",
 """  /* ================= 牌局存档（rounds store） =================
   * 页面写路径「镜像同步写（恢复主源）+ IDB 后台写（权威备份）」；
   * 启动恢复前用 doc.t 时间戳在两边取更新者——镜像丢失/损坏时可从 IDB 找回。 */

  /* 保存牌局存档：put {doc, t}（t 由页面带上，取新者比较用） */
  Store.prototype.saveRound = function (game, doc) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["rounds"], "readwrite");
      tx.objectStore("rounds").put({ doc: doc, t: (doc && doc.t) || Date.now() }, game);
      tx.oncomplete = function () { resolve(true); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("saveRound failed")); };
    });
  };

  /* 读牌局存档 → {doc, t} | null */
  Store.prototype.loadRound = function (game) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["rounds"], "readonly");
      var req = tx.objectStore("rounds").get(game);
      req.onsuccess = function () { resolve(req.result || null); };
      req.onerror = function () { reject(req.error || new Error("loadRound error")); };
    });
  };

  /* 清除牌局存档（手局结束） */
  Store.prototype.clearRound = function (game) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["rounds"], "readwrite");
      tx.objectStore("rounds").delete(game);
      tx.oncomplete = function () { resolve(true); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("clearRound failed")); };
    });
  };

  /* 清空账本（测试/重置用） */
  Store.prototype.clearAll = function () {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "txns", "log", "rounds"], "readwrite");
      tx.objectStore("accounts").clear();
      tx.objectStore("txns").clear();
      tx.objectStore("log").clear();
      tx.objectStore("rounds").clear();"""),
("""    snapshot()                      → {credits, txns, log}（建镜像用）""",
 """    snapshot()                      → {credits, txns, log}（建镜像用）
    saveRound/loadRound/clearRound  → 牌局存档（手局/牌靴/座位快照）"""),
]
for old, new in pairs:
    assert s.count(old) == 1, old[:50]
    s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("idb_store.js OK")

# ================= wallet.js：legacy 单键原子写 =================
p = "core/wallet.js"
s = io.open(p, encoding="utf-8").read()

pairs = [
# 常量
("""  var JKEY = "slot_wallet_journal";
  var JCAP = 200;
  var SEQ_KEY = "slot_wallet_seq";""",
 """  var JKEY = "slot_wallet_journal";
  var JCAP = 200;
  var SEQ_KEY = "slot_wallet_seq";
  var STATE_KEY = "slot_wallet_state";   /* legacy 单键原子状态 {v:2, credits, card, journal} */"""),
# 构造：journal 懒加载（保留原行为：先读一次）
("""    this.journal = loadJournal();          /* legacy 后端的内存副本 */""",
 """    this.journal = loadJournal();          /* legacy 后端的内存副本（与 _st.journal 同引用） */
    this._st = null;                       /* legacy 内存状态 {credits, card, journal}，懒加载 */"""),
# balance/cardBalance 支持 legacy 内存态
("""  /* 当前余额（同步读镜像；页面内存余额由调用方维护为视图） */
  Wallet.prototype.balance = function () {
    return Math.max(0, Math.floor(loadNum(this.creditsKey, 0)));
  };""",
 """  /* 当前余额（同步读镜像；页面内存余额由调用方维护为视图） */
  Wallet.prototype.balance = function () {
    if (this.backend === "legacy" && this._st) return Math.max(0, Math.floor(this._st.credits));
    return Math.max(0, Math.floor(loadNum(this.creditsKey, 0)));
  };"""),
("""  /* 银行卡余额（同步读镜像） */
  Wallet.prototype.cardBalance = function () {
    return Math.max(0, Math.floor(loadNum(this.cardKey, 0)));
  };""",
 """  /* 银行卡余额（同步读镜像） */
  Wallet.prototype.cardBalance = function () {
    if (this.backend === "legacy" && this._st) return Math.max(0, Math.floor(this._st.card));
    return Math.max(0, Math.floor(loadNum(this.cardKey, 0)));
  };"""),
# _sync 丢弃内存态
("""  Wallet.prototype._sync = function () { this.journal = loadJournal(); };""",
 """  Wallet.prototype._sync = function () {
    this._st = null;                       /* 丢弃内存态：下次操作从存储重读（兼容外部直改） */
    this.journal = loadJournal();
  };

  /* legacy 内存状态懒加载：优先单键原子状态；缺失/损坏回退旧三键（升级兼容） */
  Wallet.prototype._legacyEnsure = function () {
    if (this._st) return this._st;
    var raw = null;
    try { raw = JSON.parse(localStorage.getItem(STATE_KEY)); } catch (e) {}
    if (raw && raw.v === 2 && isFinite(raw.credits)) {
      this.journal = Array.isArray(raw.journal) ? raw.journal : [];
      this._st = { credits: Math.max(0, Math.floor(raw.credits)), card: Math.max(0, Math.floor(raw.card || 0)), journal: this.journal };
    } else {
      this.journal = loadJournal();
      this._st = { credits: Math.max(0, Math.floor(loadNum(this.creditsKey, 0))),
                   card: Math.max(0, Math.floor(loadNum(this.cardKey, 0))), journal: this.journal };
    }
    return this._st;
  };

  /* legacy 原子落盘：余额 + 卡 + 流水组装成单键一次 setItem
     （消除「余额已写、流水没写」的半截状态），随后兼容回写旧三键镜像
     （页面初始化 / 其它实现直接读 slot_credits 等键仍工作）。 */
  Wallet.prototype._commitLegacy = function () {
    var st = this._legacyEnsure();
    try { localStorage.setItem(STATE_KEY, JSON.stringify({ v: 2, credits: st.credits, card: st.card, journal: st.journal.slice(-JCAP) })); } catch (e) {}
    save(this.creditsKey, st.credits);
    save(this.cardKey, st.card);
    saveJournal(st.journal);
  };"""),
# _persist / _fresh 改为基于内存态
("""  Wallet.prototype._persist = function (txn) {
    this._sync();
    this.journal.push(txn);
    saveJournal(this.journal);
    return txn;
  };""",
 """  Wallet.prototype._persist = function (txn) {
    this._legacyEnsure().journal.push(txn);
    return txn;
  };"""),
# 各 legacy 方法改为内存态 + 单次 commit
("""  Wallet.prototype._legacyBet = function (amount) {
    var before = this.balance();
    if (before < amount) return null;
    var after = before - amount;
    save(this.creditsKey, after);
    return this._persist({
      id: uid(), game: this.game, type: "BET",
      amount: amount, before: before, after: after,
      status: "PENDING", t: Date.now()
    });
  };""",
 """  Wallet.prototype._legacyBet = function (amount) {
    var st = this._legacyEnsure();
    if (st.credits < amount) return null;
    var before = st.credits, after = before - amount;
    st.credits = after;
    var txn = {
      id: uid(), game: this.game, type: "BET",
      amount: amount, before: before, after: after,
      status: "PENDING", t: Date.now()
    };
    st.journal.push(txn);
    this._commitLegacy();
    return txn;
  };"""),
("""  Wallet.prototype._legacyStake = function (amount) {
    var bal = this.balance();
    return this._persist({
      id: uid(), game: this.game, type: "BET",
      amount: amount, before: bal, after: bal,
      status: "PENDING", t: Date.now()
    });
  };""",
 """  Wallet.prototype._legacyStake = function (amount) {
    var st = this._legacyEnsure();
    var txn = {
      id: uid(), game: this.game, type: "BET",
      amount: amount, before: st.credits, after: st.credits,
      status: "PENDING", t: Date.now()
    };
    st.journal.push(txn);
    this._commitLegacy();
    return txn;
  };"""),
("""    payout = Math.max(0, Math.floor(payout || 0));
    var before = this.balance();
    var after = before + payout;
    save(this.creditsKey, after);
    cur.status = "SETTLED";
    cur.payout = payout;
    if (tx && tx !== cur) tx.status = "SETTLED";
    this.journal.push({
      id: cur.id, game: this.game, type: "SETTLE",
      amount: payout, before: before, after: after,
      status: "SETTLED", t: Date.now()
    });
    saveJournal(this.journal);
    return after;
  };""",
 """    payout = Math.max(0, Math.floor(payout || 0));
    var st = this._legacyEnsure();
    var before = st.credits;
    var after = before + payout;
    st.credits = after;
    cur.status = "SETTLED";
    cur.payout = payout;
    if (tx && tx !== cur) tx.status = "SETTLED";
    st.journal.push({
      id: cur.id, game: this.game, type: "SETTLE",
      amount: payout, before: before, after: after,
      status: "SETTLED", t: Date.now()
    });
    this._commitLegacy();
    return after;
  };"""),
("""    var before = this.balance();
    var after = before + cur.amount;
    save(this.creditsKey, after);
    cur.status = "REFUNDED";
    if (tx && tx !== cur) tx.status = "REFUNDED";
    this.journal.push({
      id: cur.id, game: this.game, type: "REFUND",
      amount: cur.amount, before: before, after: after,
      status: "REFUNDED", t: Date.now()
    });
    saveJournal(this.journal);
    return after;
  };""",
 """    var st = this._legacyEnsure();
    var before = st.credits;
    var after = before + cur.amount;
    st.credits = after;
    cur.status = "REFUNDED";
    if (tx && tx !== cur) tx.status = "REFUNDED";
    st.journal.push({
      id: cur.id, game: this.game, type: "REFUND",
      amount: cur.amount, before: before, after: after,
      status: "REFUNDED", t: Date.now()
    });
    this._commitLegacy();
    return after;
  };"""),
# recover 尾部：n>0 时 commit（refund 内部已 commit，这里去掉重复 saveJournal）
("""      var cur = this._lookup(tx.id);
      if (cur) cur.note = "crash recovery";
      n++;
    }
    if (n) saveJournal(this.journal);
    return n;
  };""",
 """      var cur = this._lookup(tx.id);
      if (cur) cur.note = "crash recovery";
      n++;
    }
    if (n) this._commitLegacy();
    return n;
  };"""),
# closeRound
("""  Wallet.prototype._legacyCloseRound = function (ids, totalReturn) {
    ids = ids || [];
    this._sync();
    var anyPending = false;
    for (var i = 0; i < ids.length; i++) {
      var e = this._lookup(ids[i]);
      if (e && e.status === "PENDING") { e.status = "SETTLED"; anyPending = true; }
    }
    if (ids.length && !anyPending) return this.balance();
    saveJournal(this.journal);
    var before = this.balance();
    var after = before + totalReturn;
    if (after !== before) save(this.creditsKey, after);
    this.journal.push({
      id: uid(), game: this.game, type: "SETTLE",
      amount: totalReturn, before: before, after: after,
      status: "SETTLED", t: Date.now()
    });
    saveJournal(this.journal);
    return after;
  };""",
 """  Wallet.prototype._legacyCloseRound = function (ids, totalReturn) {
    ids = ids || [];
    var st = this._legacyEnsure();
    var anyPending = false;
    for (var i = 0; i < ids.length; i++) {
      var e = this._lookup(ids[i]);
      if (e && e.status === "PENDING") { e.status = "SETTLED"; anyPending = true; }
    }
    if (ids.length && !anyPending) return st.credits;
    var before = st.credits;
    var after = before + totalReturn;
    if (after !== before) st.credits = after;
    st.journal.push({
      id: uid(), game: this.game, type: "SETTLE",
      amount: totalReturn, before: before, after: after,
      status: "SETTLED", t: Date.now()
    });
    this._commitLegacy();
    return after;
  };"""),
# adjust / setTo / transferCard
("""  Wallet.prototype._legacyAdjust = function (delta) {
    var cur = this.balance();
    var after = cur + delta;
    if (after < 0) return cur;
    save(this.creditsKey, after);
    return after;
  };""",
 """  Wallet.prototype._legacyAdjust = function (delta) {
    var st = this._legacyEnsure();
    var after = st.credits + delta;
    if (after < 0) return st.credits;
    st.credits = after;
    this._commitLegacy();
    return after;
  };"""),
("""  Wallet.prototype._legacySetTo = function (target) {
    save(this.creditsKey, target);
    return target;
  };""",
 """  Wallet.prototype._legacySetTo = function (target) {
    var st = this._legacyEnsure();
    st.credits = Math.max(0, Math.floor(target));
    this._commitLegacy();
    return st.credits;
  };"""),
("""  Wallet.prototype._legacyTransferCard = function (dir, amount) {
    var cr = this.balance(), cd = this.cardBalance();
    var amt = (amount == null || !isFinite(amount)) ? (dir === "out" ? cd : cr) : Math.max(0, Math.floor(amount));
    if (dir === "in") { if (cr < amt || amt <= 0) return { ok: false, credits: cr, card: cd }; cr -= amt; cd += amt; }
    else { if (cd < amt || amt <= 0) return { ok: false, credits: cr, card: cd }; cd -= amt; cr += amt; }
    save(this.creditsKey, cr);
    save(this.cardKey, cd);
    return { ok: true, credits: cr, card: cd, amount: amt };
  };""",
 """  Wallet.prototype._legacyTransferCard = function (dir, amount) {
    var st = this._legacyEnsure();
    var cr = st.credits, cd = st.card;
    var amt = (amount == null || !isFinite(amount)) ? (dir === "out" ? cd : cr) : Math.max(0, Math.floor(amount));
    if (dir === "in") { if (cr < amt || amt <= 0) return { ok: false, credits: cr, card: cd }; cr -= amt; cd += amt; }
    else { if (cd < amt || amt <= 0) return { ok: false, credits: cr, card: cd }; cd -= amt; cr += amt; }
    st.credits = cr; st.card = cd;
    this._commitLegacy();
    return { ok: true, credits: cr, card: cd, amount: amt };
  };"""),
]
for old, new in pairs:
    assert s.count(old) == 1, old[:60]
    s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("wallet.js OK")
