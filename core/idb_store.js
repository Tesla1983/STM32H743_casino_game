/* =====================================================================
 *  casino core — IdbStore：IndexedDB 原子钱包账本（里程碑「钱包原子事务」）
 * ---------------------------------------------------------------------
 *  为什么用 IndexedDB：localStorage 的「余额 + 流水」是两个独立键，一次
 *  下注/结算要写多次，中间崩溃会留下半截状态；且多标签页并发是
 *  「读-改-写」无互斥（后写覆盖先写）。
 *  IndexedDB 的 readwrite 事务：
 *    - 可跨多个 objectStore 原子提交（要么全成、要么全回滚）；
 *    - 同一 store 上的 readwrite 事务在同源所有标签页之间**串行化**——
 *      余额校验、流水状态校验都在事务内重读完成，天然消除 TOCTOU 与
 *      重复结算。
 *
 *  结构（DB `casino_wallet` v2）：
 *    accounts  out-of-line key：`"credits"`/`"card"` → 整数余额；`"seq"` → 全局序号
 *    rounds    out-of-line key：`game` → {doc, t}（牌局存档：手局/牌靴/座位快照）
 *    settlements out-of-line key：`game|roundKey` → {total, t}（整局结算登记，
 *              同 roundKey 重复 closeRound 一律 no-op——交易 id 丢失也能防重复派彩）
 *    txns      keyPath `id`：每笔交易当前状态
 *              { id, game, type:"BET", amount, before, after, status, t,
 *                payout?, note?, round? }
 *              status：PENDING → SETTLED / REFUNDED
 *    log       autoIncrement：追加流水（与旧 slot_wallet_journal 条目同构）
 *
 *  每个公开方法 = 一个 readwrite 事务；返回 Promise：
 *    bet(amount, game)               → {ok, txn?, balance}
 *    stake(amount, game)             → {ok, txn?, balance}（不动余额，先扣后登记）
 *    settle(id, payout, expectedGame) → {ok, already?: missing|wrong_game|<status>, balance}
 *    refund(id, expectedGame)        → {ok, already?: missing|wrong_game|<status>, balance}
 *    closeRound(ids, totalReturn, game) → {ok, already?, balance}（全量预检，任一失败整事务不变）
 *    recover(game, minAgeMs, skipIds) → {count, balance}
 *    getTxn(id)                      → txn | null
 *    snapshot()                      → {credits, txns, log}（建镜像用）
    saveRound/loadRound/clearRound  → 牌局存档（手局/牌靴/座位快照）
 *    clearAll()                      → 清空（测试用）
 * ===================================================================== */
window.CasinoCore = window.CasinoCore || {};
(function () {
  "use strict";

  var DB_NAME = "casino_wallet";
  var DB_VER = 3;
  var LOG_CAP = 200;

  /* P1-1：交易 ID 与游戏随机性明确分离——优先 crypto 128bit；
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
  }

  function openDb() {
    return new Promise(function (resolve, reject) {
      if (typeof indexedDB === "undefined") { reject(new Error("indexedDB unavailable")); return; }
      var req;
      try { req = indexedDB.open(DB_NAME, DB_VER); }
      catch (e) { reject(e); return; }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains("accounts")) db.createObjectStore("accounts");
        if (!db.objectStoreNames.contains("txns")) db.createObjectStore("txns", { keyPath: "id" });
        if (!db.objectStoreNames.contains("log")) db.createObjectStore("log", { autoIncrement: true });
        if (!db.objectStoreNames.contains("rounds")) db.createObjectStore("rounds");
        if (!db.objectStoreNames.contains("settlements")) db.createObjectStore("settlements");
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error("idb open error")); };
      req.onblocked = function () { reject(new Error("idb open blocked")); };
    });
  }

  function Store(db) {
    this.db = db;
  }

  /* 每个写事务把全局序号 accounts["seq"] +1：localStorage 镜像回写据此判新旧，
     防止「较慢的旧快照」覆盖掉「较新的镜像」（跨标签页并发的经典回退竞态）。 */
  function nextSeq(acc, tx) {
    acc.get("seq").onsuccess = function (e) {
      var v = Math.max(0, Math.floor(e.target.result || 0)) + 1;
      acc.put(v, "seq");
      if (tx) tx._seq = v;           /* P2-6：写事务自带新序号，调用方免全量 snapshot */
    };
  }

  /* 下注扣款：事务内校验余额 → 扣款 + 记 PENDING BET（原子） */
  Store.prototype.bet = function (amount, game) {
    amount = Math.floor(amount);
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "txns", "log"], "readwrite");
      var acc = tx.objectStore("accounts"), txns = tx.objectStore("txns"), log = tx.objectStore("log");
      nextSeq(acc, tx);
      var result = null;
      tx.oncomplete = function () { if (result && tx._seq != null) result.seq = tx._seq; resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("tx failed")); };
      if (!(amount > 0)) { result = { ok: false, balance: 0 }; return; }
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        if (bal < amount) { result = { ok: false, balance: bal }; return; }
        var after = bal - amount, id = uid(), t = Date.now();
        acc.put(after, "credits");
        var obj = { id: id, game: game, type: "BET", amount: amount, before: bal, after: after, status: "PENDING", t: t };
        putUniqueTxn(txns, obj, function () {
          log.add({ id: obj.id, game: game, type: "BET", amount: amount, before: bal, after: after, status: "PENDING", t: t });
        });
        result = { ok: true, txn: obj, balance: after };
      };
    });
  };

  /* 起注登记：只记 PENDING BET，不动余额（21 点逐筹码已先扣） */
  Store.prototype.stake = function (amount, game) {
    amount = Math.floor(amount);
    var self = this;
    return new Promise(function (resolve, reject) {
      if (!(amount > 0)) { resolve({ ok: false, balance: 0 }); return; }
      var tx = self.db.transaction(["accounts", "txns", "log"], "readwrite");
      var acc = tx.objectStore("accounts"), txns = tx.objectStore("txns"), log = tx.objectStore("log");
      nextSeq(acc, tx);
      var result = null;
      tx.oncomplete = function () { if (result && tx._seq != null) result.seq = tx._seq; resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("tx failed")); };
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        var id = uid(), t = Date.now();
        var obj = { id: id, game: game, type: "BET", amount: amount, before: bal, after: bal, status: "PENDING", t: t };
        putUniqueTxn(txns, obj, function () {
          log.add({ id: obj.id, game: game, type: "BET", amount: amount, before: bal, after: bal, status: "PENDING", t: t });
        });
        result = { ok: true, txn: obj, balance: bal };
      };
    });
  };

  /* 结算：事务内重读 tx → 仅 PENDING 可结算（幂等）；payout=0 也置 SETTLED。
     P0-1：expectedGame 归属校验在事务内强制——跨游戏 ID 一律 wrong_game 拒绝。 */
  Store.prototype.settle = function (id, payout, expectedGame) {
    payout = Math.max(0, Math.floor(payout || 0));
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "txns", "log"], "readwrite");
      var acc = tx.objectStore("accounts"), txns = tx.objectStore("txns"), log = tx.objectStore("log");
      nextSeq(acc, tx);
      var result = null;
      tx.oncomplete = function () { if (result && tx._seq != null) result.seq = tx._seq; resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("tx failed")); };
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        txns.get(id).onsuccess = function (e2) {
          var t = e2.target.result;
          if (!t) { result = { ok: false, already: "missing", balance: bal }; return; }
          if (expectedGame && t.game !== expectedGame) { result = { ok: false, already: "wrong_game", balance: bal }; return; }
          if (t.status !== "PENDING") { result = { ok: false, already: t.status, balance: bal }; return; }
          var after = bal + payout, now = Date.now();
          t.status = "SETTLED"; t.payout = payout; t.closedAt = now;
          acc.put(after, "credits");
          txns.put(t);
          log.add({ id: id, game: t.game, type: "SETTLE", amount: payout, before: bal, after: after, status: "SETTLED", t: now });
          result = { ok: true, balance: after };
        };
      };
    });
  };

  /* 退款：事务内重读 tx → 仅 PENDING 可退（已 SETTLED 拒绝退款）；原额退回。
     P0-1：expectedGame 归属校验同 settle。 */
  Store.prototype.refund = function (id, expectedGame) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "txns", "log"], "readwrite");
      var acc = tx.objectStore("accounts"), txns = tx.objectStore("txns"), log = tx.objectStore("log");
      nextSeq(acc, tx);
      var result = null;
      tx.oncomplete = function () { if (result && tx._seq != null) result.seq = tx._seq; resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("tx failed")); };
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        txns.get(id).onsuccess = function (e2) {
          var t = e2.target.result;
          if (!t) { result = { ok: false, already: "missing", balance: bal }; return; }
          if (expectedGame && t.game !== expectedGame) { result = { ok: false, already: "wrong_game", balance: bal }; return; }
          if (t.status !== "PENDING") { result = { ok: false, already: t.status, balance: bal }; return; }
          var after = bal + t.amount, now = Date.now();
          t.status = "REFUNDED"; t.closedAt = now;
          acc.put(after, "credits");
          txns.put(t);
          log.add({ id: id, game: t.game, type: "REFUND", amount: t.amount, before: bal, after: after, status: "REFUNDED", t: now });
          result = { ok: true, balance: after };
        };
      };
    });
  };

  /* 整局收口：事务内先全量预检——所有 id 存在、归属同一 game、均可关闭；
     任一失败（missing / wrong_game / 已终态）整事务不变，绝不部分关闭。
     P1-1：roundKey 给定时写 settlements 登记——同 key 重复 closeRound 一律
     no-op（交易 id 丢失也能防重复派彩）；空 ids + 无 roundKey + 非零返还拒绝。 */
  Store.prototype.closeRound = function (ids, totalReturn, game, roundKey) {
    totalReturn = Math.max(0, Math.floor(totalReturn || 0));
    ids = ids || [];
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "txns", "log", "settlements"], "readwrite");
      var acc = tx.objectStore("accounts"), txns = tx.objectStore("txns"), log = tx.objectStore("log");
      var settlements = tx.objectStore("settlements");
      nextSeq(acc, tx);
      var result = null;
      tx.oncomplete = function () { if (result && tx._seq != null) result.seq = tx._seq; resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("tx failed")); };
      var skey = roundKey ? (game + "|" + roundKey) : null;
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        function checkSettled(then) {
          if (!skey) { then(); return; }
          settlements.get(skey).onsuccess = function (se) {
            if (se.target.result) { result = { ok: false, already: "settled", balance: bal }; return; }
            then();
          };
        }
        function doClose() {
          if (!ids.length) {
            var after0 = bal + totalReturn, now0 = Date.now();
            if (after0 !== bal) acc.put(after0, "credits");
            if (skey) settlements.put({ total: totalReturn, t: now0 }, skey);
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
            if (skey) settlements.put({ total: totalReturn, t: now }, skey);
            log.add({ id: uid(), game: game, type: "SETTLE", amount: totalReturn, before: bal, after: after, status: "SETTLED", t: now });
            result = { ok: true, balance: after };
          };
        }
        if (!ids.length && !skey && totalReturn > 0) {
          /* P1-1：空交易 id + 无 roundKey 的非零结算 = 无法防重复派彩，拒绝 */
          result = { ok: false, already: "missing_round_key", balance: bal };
          return;
        }
        checkSettled(doClose);
      };
    });
  };

  /* P2-5：会话心跳租约——读 localStorage slot_hb_<game>（{tab, t}）。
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
  Store.prototype.recover = function (game, minAgeMs, skipIds, ownTab, activeWindowMs) {
    var now = Date.now(), minAge = Math.max(0, +minAgeMs || 0);
    var skip = {};
    (skipIds || []).forEach(function (x) { skip[x] = 1; });
    var self = this;
    if (this._otherTabActive(game, ownTab, activeWindowMs)) {
      return Promise.resolve({ count: 0, balance: 0, blocked: "active_session" });
    }
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "txns", "log"], "readwrite");
      var acc = tx.objectStore("accounts"), txns = tx.objectStore("txns"), log = tx.objectStore("log");
      nextSeq(acc, tx);
      var result = null;
      tx.oncomplete = function () { if (result && tx._seq != null) result.seq = tx._seq; resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("tx failed")); };
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        txns.getAll().onsuccess = function (e2) {
          var all = e2.target.result || [];
          var n = 0;
          all.forEach(function (t) {
            if (t.status !== "PENDING") return;
            if (game && t.game !== game) return;                 /* 别的游戏：不碰 */
            if (minAge && now - (+t.t || 0) < minAge) return;   /* 太新：可能进行中 */
            if (skip[t.id]) return;
            var before = bal;
            bal += t.amount;
            t.status = "REFUNDED"; t.note = "crash recovery"; t.closedAt = now;
            txns.put(t);
            log.add({ id: t.id, game: t.game, type: "REFUND", amount: t.amount, before: before, after: bal, status: "REFUNDED", t: now });
            n++;
          });
          if (n) acc.put(bal, "credits");
          result = { count: n, balance: bal };
        };
      };
    });
  };

  /* 读单笔交易当前状态 */
  Store.prototype.getTxn = function (id) {
    var self = this;
    return new Promise(function (resolve, reject) {
      if (id == null) { resolve(null); return; }
      var tx = self.db.transaction(["txns"], "readonly");
      var req = tx.objectStore("txns").get(id);
      req.onsuccess = function () { resolve(req.result || null); };
      req.onerror = function () { reject(req.error || new Error("getTxn error")); };
    });
  };

  /* 最近 n 条流水（游标反向遍历——P2-6：镜像重建不再 getAll 全量日志） */
  Store.prototype.recentLog = function (n) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var out = [];
      var tx = self.db.transaction(["log"], "readonly");
      var req = tx.objectStore("log").openCursor(null, "prev");
      req.onsuccess = function (e) {
        var c = e.target.result;
        if (c && out.length < n) { out.push(c.value); c.continue(); }
      };
      tx.oncomplete = function () { resolve(out.reverse()); };
      tx.onerror = function () { reject(tx.error || new Error("recentLog error")); };
    });
  };

  /* 全量快照（测试用；钱包常规路径已不再调用） */
  Store.prototype.snapshot = function () {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "txns", "log"], "readonly");
      var acc = tx.objectStore("accounts"), txns = tx.objectStore("txns"), log = tx.objectStore("log");
      var out = { credits: 0, card: 0, seq: 0, txns: [], log: [] };
      acc.get("seq").onsuccess = function (e) {
        out.seq = Math.max(0, Math.floor(e.target.result || 0));
      };
      acc.get("credits").onsuccess = function (e) {
        out.credits = Math.max(0, Math.floor(e.target.result || 0));
      };
      acc.get("card").onsuccess = function (e) {
        out.card = Math.max(0, Math.floor(e.target.result || 0));
      };
      txns.getAll().onsuccess = function (e) { out.txns = e.target.result || []; };
      log.getAll().onsuccess = function (e) {
        var a = e.target.result || [];
        out.log = a.slice(-LOG_CAP);
      };
      tx.oncomplete = function () { resolve(out); };
      tx.onerror = function () { reject(tx.error || new Error("snapshot error")); };
    });
  };

  /* 轻量余额读取（视图刷新用）：只读 accounts，不搬全量流水 */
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

  /* 首次运行引导：IDB 还没有余额记录时，用镜像/页面初值播种（各账户独立判断） */
  Store.prototype.bootstrap = function (seedCredits, seedCard) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts"], "readwrite");
      var acc = tx.objectStore("accounts");
      nextSeq(acc, tx);
      tx.oncomplete = function () { resolve(true); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("bootstrap failed")); };
      acc.get("credits").onsuccess = function (e) {
        if (e.target.result === undefined && seedCredits != null && isFinite(seedCredits)) {
          acc.put(Math.max(0, Math.floor(seedCredits)), "credits");
        }
      };
      acc.get("card").onsuccess = function (e) {
        if (e.target.result === undefined && seedCard != null && isFinite(seedCard)) {
          acc.put(Math.max(0, Math.floor(seedCard)), "card");
        }
      };
    });
  };

  /* 直接调整余额（存取款/补给/奖池派发等旁路统一的原子入口）：
     事务内重读余额 → 加 delta（不足则拒绝）→ 写回 + 记一条已结算流水。 */
  Store.prototype.adjust = function (delta, type, game) {
    delta = Math.floor(delta);
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "log"], "readwrite");
      var acc = tx.objectStore("accounts"), log = tx.objectStore("log");
      nextSeq(acc, tx);
      var result = null;
      tx.oncomplete = function () { if (result && tx._seq != null) result.seq = tx._seq; resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("adjust failed")); };
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        var after = bal + delta;
        if (after < 0) { result = { ok: false, balance: bal }; return; }
        var now = Date.now();
        acc.put(after, "credits");
        log.add({ id: uid(), game: game, type: type || "ADJUST", amount: delta, before: bal, after: after, status: "SETTLED", t: now });
        result = { ok: true, balance: after };
      };
    });
  };

  /* 直接设定余额（重新开始 / 补给到起始资金）：事务内写目标值 + 流水 */
  Store.prototype.setTo = function (target, type, game) {
    target = Math.max(0, Math.floor(target));
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "log"], "readwrite");
      var acc = tx.objectStore("accounts"), log = tx.objectStore("log");
      nextSeq(acc, tx);
      var result = null;
      tx.oncomplete = function () { if (result && tx._seq != null) result.seq = tx._seq; resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("setTo failed")); };
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        var now = Date.now();
        acc.put(target, "credits");
        log.add({ id: uid(), game: game, type: type || "TOPUP", amount: target - bal, before: bal, after: target, status: "SETTLED", t: now });
        result = { ok: true, balance: target };
      };
    });
  };

  /* 卡↔积分 原子互转：dir="in" 积分→银行卡；dir="out" 银行卡→积分（amount 省略/Infinity = 全部取出） */
  Store.prototype.transferCard = function (dir, amount) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "log"], "readwrite");
      var acc = tx.objectStore("accounts"), log = tx.objectStore("log");
      nextSeq(acc, tx);
      var result = null;
      tx.oncomplete = function () { if (result && tx._seq != null) result.seq = tx._seq; resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("transfer failed")); };
      acc.get("credits").onsuccess = function (e) {
        var cr = Math.max(0, Math.floor(e.target.result || 0));
        acc.get("card").onsuccess = function (e2) {
          var cd = Math.max(0, Math.floor(e2.target.result || 0));
          var amt = (amount == null || !isFinite(amount)) ? (dir === "out" ? cd : cr) : Math.max(0, Math.floor(amount));
          if (dir === "in") {
            if (cr < amt || amt <= 0) { result = { ok: false, credits: cr, card: cd }; return; }
            cr -= amt; cd += amt;
          } else {
            if (cd < amt || amt <= 0) { result = { ok: false, credits: cr, card: cd }; return; }
            cd -= amt; cr += amt;
          }
          var now = Date.now();
          acc.put(cr, "credits");
          acc.put(cd, "card");
          log.add({ id: uid(), game: "bank", type: dir === "in" ? "DEPOSIT" : "WITHDRAW", amount: amt,
                    before: 0, after: 0, status: "SETTLED", t: now });
          result = { ok: true, credits: cr, card: cd, amount: amt };
        };
      };
    });
  };

  /* ================= 牌局存档（rounds store） =================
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
      var tx = self.db.transaction(["accounts", "txns", "log", "rounds", "settlements"], "readwrite");
      tx.objectStore("accounts").clear();
      tx.objectStore("txns").clear();
      tx.objectStore("log").clear();
      tx.objectStore("rounds").clear();
      tx.objectStore("settlements").clear();
      tx.oncomplete = function () { resolve(true); };
      tx.onerror = function () { reject(tx.error || new Error("clear error")); };
    });
  };

  Store.prototype.close = function () {
    try { this.db.close(); } catch (e) {}
  };

  /* 单页单实例（首次 open 后复用） */
  var _openPromise = null;
  CasinoCore.IdbStore = {
    open: function () {
      if (!_openPromise) {
        _openPromise = openDb().then(function (db) { return new Store(db); });
      }
      return _openPromise;
    },
    /* 测试用：丢弃缓存的连接并删库重建 */
    _resetForTest: function () {
      if (_openPromise) {
        _openPromise.then(function (s) { try { s.close(); } catch (e) {} });
      }
      _openPromise = null;
      return new Promise(function (resolve, reject) {
        if (typeof indexedDB === "undefined") { resolve(false); return; }
        var req = indexedDB.deleteDatabase(DB_NAME);
        req.onsuccess = function () { resolve(true); };
        req.onerror = function () { reject(req.error); };
        req.onblocked = function () { resolve(false); };
      });
    }
  };
})();
