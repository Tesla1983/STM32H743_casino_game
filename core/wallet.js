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
     返回退款笔数。 */
  Wallet.prototype.recover = function () {
    var n = 0;
    for (var i = 0; i < this.journal.length; i++) {
      var tx = this.journal[i];
      if (tx.status === "PENDING") {
        this.refund(tx);
        tx.note = "crash recovery";
        n++;
      }
    }
    if (n) saveJournal(this.journal);
    return n;
  };

  CasinoCore.Wallet = Wallet;
})();
