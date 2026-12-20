/* =====================================================================
 *  casino core — Wallet：统一钱包交易流水（幂等结算）
 * ---------------------------------------------------------------------
 *  背景：五个游戏共用 slot_credits / slot_card 这对全局钱袋，但此前
 *  「扣注 → 结算 / 退款」由各页面自己实现。页面刷新、崩溃、结算中途
 *  随机源断开、多标签页并发都可能让一笔注金停在中间态——重复结算或
 *  永久悬空。
 *
 *  设计：
 *    - localStorage 里的余额是唯一真相源；页面内存余额只是视图。
 *    - 每笔资金变动先记一条 PENDING 流水，再落盘；结算/退款把状态
 *      推到 SETTLED / REFUNDED。同一笔交易只能从 PENDING 走一次，
 *      重复 settle/refund 是安全 no-op。
 *    - **每次操作前先从存储重读流水**（_sync）：多标签页各自持有内存
 *      副本，重读保证看到别的页面刚写入的条目，也不会整表写回覆盖它们。
 *    - recover(opt)：只处理「本游戏」且「已过租约期」的 PENDING 流水——
 *      绝不在任意页面启动时全局退款别的游戏正在进行的牌局。
 *      opt.game 限定游戏；opt.minAgeMs 只退创建时间早于租约的（新条目
 *      视为可能正在别的标签页进行中）；opt.skipIds 交给页面手级恢复。
 *    - closeRound(ids, totalReturn)：整局收口天然幂等——若 ids 全部已
 *      是终态（没有任何 PENDING 可关），视为重复调用，余额与流水均不动。
 *
 *  流水键 slot_wallet_journal：定长环形（默认 200 条），条目：
 *    { id, game, type, amount, before, after, status, t }
 *    type:  BET（下注扣款）| SETTLE（结算）| REFUND（退款）
 *    status: PENDING → SETTLED / REFUNDED
 * ===================================================================== */
window.CasinoCore = window.CasinoCore || {};
(function () {
  "use strict";

  var JKEY = "slot_wallet_journal";
  var JCAP = 200;

  function uid() {
    return "w" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }
  function loadNum(k, d) {
    try {
      var v = parseFloat(localStorage.getItem(k));
      if (isFinite(v)) return v;
    } catch (e) {}
    return d;
  }
  function save(k, v) {
    try { localStorage.setItem(k, String(v)); } catch (e) {}
  }
  function loadJournal() {
    try {
      var a = JSON.parse(localStorage.getItem(JKEY));
      if (Array.isArray(a)) return a;
    } catch (e) {}
    return [];
  }
  function saveJournal(a) {
    try { localStorage.setItem(JKEY, JSON.stringify(a.slice(-JCAP))); } catch (e) {}
  }

  function Wallet(game, opts) {
    opts = opts || {};
    this.game = game || "unknown";
    this.creditsKey = opts.creditsKey || "slot_credits";
    this.cardKey = opts.cardKey || "slot_card";
    this.journal = loadJournal();
  }

  /* 从存储重读流水：多标签页并发的第一道防线（每次操作前调用） */
  Wallet.prototype._sync = function () {
    this.journal = loadJournal();
  };

  /* 追加一条流水并落盘（基于最新存储副本） */
  Wallet.prototype._persist = function (txn) {
    this._sync();
    this.journal.push(txn);
    saveJournal(this.journal);
    return txn;
  };

  /* 当前余额（以存储为准；页面内存余额由调用方自己维护为视图） */
  Wallet.prototype.balance = function () {
    return Math.max(0, Math.floor(loadNum(this.creditsKey, 0)));
  };

  /* 下注扣款：余额够才成功；返回流水对象（含 before/after），余额不变时返回 null */
  Wallet.prototype.bet = function (amount) {
    amount = Math.floor(amount);
    if (!(amount > 0)) return null;
    var before = this.balance();
    if (before < amount) return null;
    var after = before - amount;
    save(this.creditsKey, after);
    return this._persist({
      id: uid(), game: this.game, type: "BET",
      amount: amount, before: before, after: after,
      status: "PENDING", t: Date.now()
    });
  };

  /* 内部查找：不重读存储（供已持有最新副本的调用方在变更循环里用） */
  Wallet.prototype._lookup = function (id) {
    if (id == null) return null;
    for (var i = this.journal.length - 1; i >= 0; i--) {
      if (this.journal[i].id === id) return this.journal[i];
    }
    return null;
  };

  /* 取「最新存储里的同 id 条目」；调用方持有的 tx 对象可能是旧副本 */
  Wallet.prototype._fresh = function (tx) {
    if (!tx || !tx.id) return null;
    this._sync();
    return this._lookup(tx.id) || tx;
  };

  /* 结算：把赔付加回余额并把该笔置为 SETTLED（幂等：已终态则不动）。
     payout=0 也会把 PENDING 推到 SETTLED——全输同样必须有终态。 */
  Wallet.prototype.settle = function (tx, payout) {
    var cur = this._fresh(tx);
    if (!cur || cur.status !== "PENDING") {
      if (cur && tx) tx.status = cur.status;
      return this.balance();
    }
    payout = Math.max(0, Math.floor(payout || 0));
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
  };

  /* 退款：把 PENDING 注金原额退回并置 REFUNDED（幂等；已 SETTLED 拒绝退款） */
  Wallet.prototype.refund = function (tx) {
    var cur = this._fresh(tx);
    if (!cur || cur.status !== "PENDING") {
      if (cur && tx) tx.status = cur.status;
      return this.balance();
    }
    var before = this.balance();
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
  };

  /* 会话恢复：只退「本游戏 + 已过租约」的 PENDING 流水（崩溃/刷新兜底）。
     opt.game    只处理归属该游戏的条目（**必须传**，防跨游戏误退款）；
     opt.minAgeMs 条目年龄小于该值视为「可能正在别的标签页进行中」，跳过；
     opt.skipIds 跳过的交易 id（交给页面手级恢复逻辑处理）。
     返回退款笔数。 */
  Wallet.prototype.recover = function (opt) {
    opt = opt || {};
    var skip = {};
    if (opt.skipIds) for (var s = 0; s < opt.skipIds.length; s++) skip[opt.skipIds[s]] = 1;
    var now = Date.now();
    var minAge = Math.max(0, +opt.minAgeMs || 0);
    this._sync();
    var n = 0;
    for (var i = 0; i < this.journal.length; i++) {
      var tx = this.journal[i];
      if (tx.status !== "PENDING" || skip[tx.id]) continue;
      if (opt.game && tx.game !== opt.game) continue;          /* 别的游戏：不碰 */
      if (minAge && now - (+tx.t || 0) < minAge) continue;     /* 太新：可能进行中 */
      this.refund(tx);
      var cur = this.byId(tx.id);
      if (cur) cur.note = "crash recovery";
      n++;
    }
    if (n) saveJournal(this.journal);
    return n;
  };

  /* 起注登记：注金已由页面先行扣走（如 21 点逐筹码下注）时，
     只记一条 PENDING BET 流水，不动余额。 */
  Wallet.prototype.stake = function (amount) {
    amount = Math.floor(amount);
    if (!(amount > 0)) return null;
    var bal = this.balance();
    return this._persist({
      id: uid(), game: this.game, type: "BET",
      amount: amount, before: bal, after: bal,
      status: "PENDING", t: Date.now()
    });
  };

  /* 收口一轮：把 ids 中仍 PENDING 的条目置 SETTLED，余额加 totalReturn 并记
     一条 SETTLE。**整局幂等**：若 ids 非空且没有任何 PENDING 可收口，
     视为重复调用——不加钱、不记流水，直接返回当前余额。
     ids 为空（旧快照兼容）时按老路径入账。 */
  Wallet.prototype.closeRound = function (ids, totalReturn) {
    ids = ids || [];
    this._sync();
    var anyPending = false;
    for (var i = 0; i < ids.length; i++) {
      var e = this._lookup(ids[i]);
      if (e && e.status === "PENDING") { e.status = "SETTLED"; anyPending = true; }
    }
    if (ids.length && !anyPending) {
      /* 重复结算：幂等拒绝。不再入账，也不写新流水。 */
      return this.balance();
    }
    saveJournal(this.journal);
    totalReturn = Math.max(0, Math.floor(totalReturn || 0));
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
  };

  /* 按 id 找流水条目（后写优先，先重读存储）。跨刷新恢复用：交易对象不持有，
     只有持久化在手局存档里的 id。 */
  Wallet.prototype.byId = function (id) {
    if (id == null) return null;
    this._sync();
    return this._lookup(id);
  };

  /* 按 id 结算：无此 id 或已终态 → 余额原样返回（幂等） */
  Wallet.prototype.settleById = function (id, payout) {
    this._sync();
    var e = this._lookup(id);
    if (!e) return this.balance();
    return this.settle(e, payout);
  };

  /* 按 id 退款：同上幂等 */
  Wallet.prototype.refundById = function (id) {
    this._sync();
    var e = this._lookup(id);
    if (!e) return this.balance();
    return this.refund(e);
  };

  CasinoCore.Wallet = Wallet;
})();
