/* =====================================================================
 *  casino core — Wallet：统一钱包交易流水（幂等结算）
 * ---------------------------------------------------------------------
 *  背景：五个游戏共用 slot_credits / slot_card 这对全局钱袋，但此前
 *  「扣注 → 结算 / 退款」由各页面自己实现。页面刷新、崩溃、结算中途
 *  随机源断开等都可能让一笔注金停在中间态——重复结算或永久悬空。
 *
 *  设计：
 *    - localStorage 里的余额是唯一真相源；页面内存余额只是视图。
 *    - 每笔资金变动先记一条 PENDING 流水，再落盘；结算/退款把状态
 *      推到 SETTLED / REFUNDED。同一笔交易只能从 PENDING 走一次，
 *      重复 settle/refund 是安全 no-op。
 *    - recover()：页面初始化时调用，把上次会话遗留的 PENDING 流水
 *      全部退款——崩溃/刷新时已扣未结算的注金自动回到余额。
 *
 *  流水键 slot_wallet_journal：定长环形（默认 200 条），条目：
 *    { id, game, type, amount, before, after, status, t }
 *    type:  BET（下注扣款）| TOPUP（补给）| DEPOSIT（存入）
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
  function persist(journal, txn) {
    journal.push(txn);
    saveJournal(journal);
    return txn;
  }

  function Wallet(game, opts) {
    opts = opts || {};
    this.game = game || "unknown";
    this.creditsKey = opts.creditsKey || "slot_credits";
    this.cardKey = opts.cardKey || "slot_card";
    this.journal = loadJournal();
  }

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
    return persist(this.journal, {
      id: uid(), game: this.game, type: "BET",
      amount: amount, before: before, after: after,
      status: "PENDING", t: Date.now()
    });
  };

  /* 结算：把赔付加回余额并把该笔置为 SETTLED（幂等：已终态则不动） */
  Wallet.prototype.settle = function (tx, payout) {
    if (!tx || tx.status !== "PENDING") return this.balance();
    payout = Math.max(0, Math.floor(payout || 0));
    var before = this.balance();
    var after = before + payout;
    save(this.creditsKey, after);
    tx.status = "SETTLED";
    tx.payout = payout;
    persist(this.journal, {
      id: tx.id, game: this.game, type: "SETTLE",
      amount: payout, before: before, after: after,
      status: "SETTLED", t: Date.now()
    });
    return after;
  };

  /* 退款：把 PENDING 注金原额退回并置 REFUNDED（幂等；已 SETTLED 拒绝退款） */
  Wallet.prototype.refund = function (tx) {
    if (!tx || tx.status !== "PENDING") return this.balance();
    var before = this.balance();
    var after = before + tx.amount;
    save(this.creditsKey, after);
    tx.status = "REFUNDED";
    persist(this.journal, {
      id: tx.id, game: this.game, type: "REFUND",
      amount: tx.amount, before: before, after: after,
      status: "REFUNDED", t: Date.now()
    });
    return after;
  };

  /* 会话恢复：把上次会话遗留的 PENDING 流水全部退款（崩溃/刷新兜底）。
     opt.skipIds：跳过的交易 id 数组——交给页面自己的手级恢复逻辑处理
     （如百家乐 resumeHand 的"就地补结算或退注"），避免双重退款。
     返回退款笔数。 */
  Wallet.prototype.recover = function (opt) {
    var skip = {};
    if (opt && opt.skipIds) for (var s = 0; s < opt.skipIds.length; s++) skip[opt.skipIds[s]] = 1;
    var n = 0;
    for (var i = 0; i < this.journal.length; i++) {
      var tx = this.journal[i];
      if (tx.status === "PENDING" && !skip[tx.id]) {
        this.refund(tx);
        tx.note = "crash recovery";
        n++;
      }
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
    return persist(this.journal, {
      id: uid(), game: this.game, type: "BET",
      amount: amount, before: bal, after: bal,
      status: "PENDING", t: Date.now()
    });
  };

  /* 收口一轮：把 ids 全部标记 SETTLED（不逐笔退款——totalReturn 已含本金
     返还），余额加 totalReturn 并记一条 SETTLE。调用方负责用快照里的
     「已结算」标志保证只调一次（与百家乐 applySettle 同一口径）。 */
  Wallet.prototype.closeRound = function (ids, totalReturn) {
    totalReturn = Math.max(0, Math.floor(totalReturn || 0));
    (ids || []).forEach(function (id) {
      var e = this.byId(id);
      if (e && e.status === "PENDING") e.status = "SETTLED";
    }, this);
    saveJournal(this.journal);
    var before = this.balance();
    var after = before + totalReturn;
    if (after !== before) save(this.creditsKey, after);
    persist(this.journal, {
      id: uid(), game: this.game, type: "SETTLE",
      amount: totalReturn, before: before, after: after,
      status: "SETTLED", t: Date.now()
    });
    return after;
  };

  /* 按 id 找流水条目（后写优先）。跨刷新恢复用：交易对象不持有，
     只有持久化在手局存档里的 id。 */
  Wallet.prototype.byId = function (id) {
    for (var i = this.journal.length - 1; i >= 0; i--) {
      if (this.journal[i].id === id) return this.journal[i];
    }
    return null;
  };

  /* 按 id 结算：无此 id 或已终态 → 余额原样返回（幂等） */
  Wallet.prototype.settleById = function (id, payout) {
    var e = this.byId(id);
    if (!e) return this.balance();
    return this.settle(e, payout);
  };

  /* 按 id 退款：同上幂等 */
  Wallet.prototype.refundById = function (id) {
    var e = this.byId(id);
    if (!e) return this.balance();
    return this.refund(e);
  };

  CasinoCore.Wallet = Wallet;
})();
