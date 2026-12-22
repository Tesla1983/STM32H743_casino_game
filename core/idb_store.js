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
  var DB_VER = 11;   /* R31：+ sealAuth（设备密钥与信任锚） */
  var LOG_CAP = 200;
  /* P1（R28）：封存段协议——IDB 段容量（每段最多 SEAL_SEG_CAP 条记录） */
  var SEAL_SEG_CAP = 300;
  var SEAL_SEG_STORE = { txn: "txnSeals", settle: "settlementSeals" };
  /* P2（R26）：冷表容量上限——logArchive/txnsArchive 滚动保留最近 N 条；
     settlementsArchive 超限后最老记录压成 128-bit 封存指纹（幂等证据永续、体积可控）。 */
  var LOG_ARCHIVE_CAP = 2000;
  var TXN_ARCHIVE_CAP = 2000;
  var SETTLE_ARCHIVE_CAP = 1000;

  /* P2（R26）：结算键 128-bit 确定性指纹（与 wallet.js 保持一致）——用于冷表压缩封存 */
  function settleHash(s) {
    s = String(s);
    var h1 = 1779033703, h2 = 3144134277, h3 = 1013904242, h4 = 2773480762;
    for (var i = 0, k; i < s.length; i++) {
      k = s.charCodeAt(i);
      h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
      h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
      h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
      h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
    }
    h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
    h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
    h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
    h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
    h1 ^= (h2 ^ h3 ^ h4); h2 ^= h1; h3 ^= h1; h4 ^= h1;
    function hx(n) { return ("00000000" + (n >>> 0).toString(16)).slice(-8); }
    return hx(h1) + hx(h2) + hx(h3) + hx(h4);
  }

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
      var done = false;
      req.onupgradeneeded = function (ev) {
        var db = req.result;
        var oldVer = (ev && ev.oldVersion) || 0;
        if (!db.objectStoreNames.contains("accounts")) db.createObjectStore("accounts");
        if (!db.objectStoreNames.contains("txns")) db.createObjectStore("txns", { keyPath: "id" });
        if (!db.objectStoreNames.contains("log")) db.createObjectStore("log", { autoIncrement: true });
        if (!db.objectStoreNames.contains("rounds")) db.createObjectStore("rounds");
        if (!db.objectStoreNames.contains("settlements")) db.createObjectStore("settlements");
        if (!db.objectStoreNames.contains("winEvents")) {
          var we = db.createObjectStore("winEvents", { keyPath: "id" });
          /* P2（R19）：v3→v4 一次性历史回填——旧库已结算的 slot 注单补入待统计队列；
             统计账本以交易 id 幂等去重，已统计过的重放不会重复累计。 */
          try {
            if (oldVer > 0 && oldVer < 4 && db.objectStoreNames.contains("txns") && req.transaction) {
              req.transaction.objectStore("txns").openCursor().onsuccess = function (ce) {
                var cur = ce.target.result;
                if (!cur) return;
                var t = cur.value;
                if (t && t.game === "slot" && t.status === "SETTLED" &&
                    typeof t.payout === "number" && t.payout > 0) {
                  we.put({ id: t.id, game: "slot", amount: t.payout, t: t.closedAt || t.t || 0 });
                }
                cur.continue();
              };
            }
          } catch (eMig) {}
        }
        /* P2（R22）：容量分层冷表——历史已结算流水/终态交易迁出热表，PENDING 永不归档 */
        if (!db.objectStoreNames.contains("logArchive")) db.createObjectStore("logArchive", { autoIncrement: true });
        if (!db.objectStoreNames.contains("txnsArchive")) db.createObjectStore("txnsArchive", { keyPath: "id" });
        /* P2（R24）：统计幂等事件回执的永久精确存储（localStorage 热 marks 只是缓存） */
        if (!db.objectStoreNames.contains("winMarks")) db.createObjectStore("winMarks");
        /* P2（R25/R26）：settlements 归档冷表 + 封存指纹表（超冷表上限后压缩保留幂等） */
        if (!db.objectStoreNames.contains("settlementsArchive")) db.createObjectStore("settlementsArchive");
        if (!db.objectStoreNames.contains("settlementSeals")) db.createObjectStore("settlementSeals");
        /* P2（R26）：终态交易冷表超限后的幂等封存（哈希 → 极简元数据，专区独立避免与结算键混淆） */
        if (!db.objectStoreNames.contains("txnSeals")) db.createObjectStore("txnSeals");
        /* P1（R28）：封存段协议 v1——段头表（kind:seq → 段元数据）与台账表（kind → manifest 检查点） */
        if (!db.objectStoreNames.contains("sealSegments")) db.createObjectStore("sealSegments");
        if (!db.objectStoreNames.contains("sealManifest")) db.createObjectStore("sealManifest");
        /* R31：段包真实性认证——"device" = 本机 Ed25519 设备密钥；"trust:<pub>" = 已固定对端公钥 */
        if (!db.objectStoreNames.contains("sealAuth")) db.createObjectStore("sealAuth");
        /* P2（R27）：settlementsArchive 按时间索引——最近 N 条按 t 排序而非主键字典序 */
        try {
          var _vt = req.transaction;
          if (_vt) {
            var _sa = _vt.objectStore("settlementsArchive");
            if (_sa && !_sa.indexNames.contains("t")) _sa.createIndex("t", "t");
          }
        } catch (eSIdx) {}
      };
      req.onsuccess = function () {
        var db = req.result;
        if (done) { try { db.close(); } catch (e) {} return; }   /* 已被 blocked 拒绝：不保留泄漏连接 */
        done = true;
        /* P1（R20）：连接收到版本升级通知时主动关闭并提示刷新——
           避免旧页面长期占用导致新版本升级阻塞、或旧页面继续用旧结构写入。 */
        try {
          db.onversionchange = function () {
            try { db.close(); } catch (e) {}
            try {
              if (typeof window !== "undefined" && window.dispatchEvent && typeof CustomEvent === "function")
                window.dispatchEvent(new CustomEvent("casino-idb-versionchange"));
            } catch (e2) {}
          };
        } catch (e3) {}
        resolve(db);
      };
      req.onerror = function () { if (done) return; done = true; reject(req.error || new Error("idb open error")); };
      req.onblocked = function () {
        if (done) return; done = true;
        var err = new Error("idb open blocked");
        err.code = "IDB_BLOCKED"; err.__idbBlocked = true;
        reject(err);
      };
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
      var tx = self.db.transaction(["accounts", "txns", "log", "winEvents", "txnsArchive", "txnSeals", "sealManifest", "sealSegments"], "readwrite");
      var acc = tx.objectStore("accounts"), txns = tx.objectStore("txns"), log = tx.objectStore("log");
      var winEvents = tx.objectStore("winEvents"), txArch = tx.objectStore("txnsArchive");
      var txnSeals = tx.objectStore("txnSeals"), manSt = tx.objectStore("sealManifest");
      manSt.__segSt = tx.objectStore("sealSegments");
      nextSeq(acc, tx);
      var result = null;
      tx.oncomplete = function () { if (result && tx._seq != null) result.seq = tx._seq; resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("tx failed")); };
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        txns.get(id).onsuccess = function (e2) {
          var t = e2.target.result;
          if (!t) {
            /* P2（R22/R26）：热表未命中时查冷表 → 封存指纹——已归档/已封存终态交易仍返回幂等终态，不退化为 missing */
            txnGet(txns, txArch, txnSeals, id, expectedGame, manSt, function (a, arch) {
              if (!a) { result = { ok: false, already: "missing", balance: bal }; return; }
              if (a.unavailable) { result = { ok: false, already: "unavailable", error: "seal_index_unavailable", balance: bal }; return; }
              if (expectedGame && a.game && a.game !== expectedGame) { result = { ok: false, already: "wrong_game", balance: bal }; return; }
              result = { ok: false, already: String(a.status || "").toLowerCase(), balance: bal, archived: true, possible: (a.possible === true) || undefined };
            });
            return;
          }
          if (expectedGame && t.game !== expectedGame) { result = { ok: false, already: "wrong_game", balance: bal }; return; }
          if (t.status !== "PENDING") { result = { ok: false, already: String(t.status || "").toLowerCase(), balance: bal }; return; }
          var after = bal + payout, now = Date.now();
          t.status = "SETTLED"; t.payout = payout; t.closedAt = now;
          acc.put(after, "credits");
          txns.put(t);
          log.add({ id: id, game: t.game, type: "SETTLE", amount: payout, before: bal, after: after, status: "SETTLED", t: now });
          /* P2（R18/R19）：待统计事件只服务老虎机统计——仅 slot 正派彩入队，其它游戏不产生永久积压 */
          if (payout > 0 && t.game === "slot") winEvents.put({ id: id, game: t.game, amount: payout, t: now });
          result = { ok: true, balance: after, txnId: id };   /* P1（R14）：携 txnId 供降级镜像清 pending */
        };
      };
    });
  };

  /* 退款：事务内重读 tx → 仅 PENDING 可退（已 SETTLED 拒绝退款）；原额退回。
     P0-1：expectedGame 归属校验同 settle。 */
  Store.prototype.refund = function (id, expectedGame) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "txns", "log", "txnsArchive", "txnSeals", "sealManifest", "sealSegments"], "readwrite");
      var acc = tx.objectStore("accounts"), txns = tx.objectStore("txns"), log = tx.objectStore("log");
      var txArch = tx.objectStore("txnsArchive");
      var txnSeals = tx.objectStore("txnSeals"), manSt = tx.objectStore("sealManifest");
      manSt.__segSt = tx.objectStore("sealSegments");
      nextSeq(acc, tx);
      var result = null;
      tx.oncomplete = function () { if (result && tx._seq != null) result.seq = tx._seq; resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("tx failed")); };
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        txns.get(id).onsuccess = function (e2) {
          var t = e2.target.result;
          if (!t) {
            txnGet(txns, txArch, txnSeals, id, expectedGame, manSt, function (a, arch) {
              if (!a) { result = { ok: false, already: "missing", balance: bal }; return; }
              if (a.unavailable) { result = { ok: false, already: "unavailable", error: "seal_index_unavailable", balance: bal }; return; }
              if (expectedGame && a.game && a.game !== expectedGame) { result = { ok: false, already: "wrong_game", balance: bal }; return; }
              result = { ok: false, already: String(a.status || "").toLowerCase(), balance: bal, archived: true, possible: (a.possible === true) || undefined };
            });
            return;
          }
          if (expectedGame && t.game !== expectedGame) { result = { ok: false, already: "wrong_game", balance: bal }; return; }
          if (t.status !== "PENDING") { result = { ok: false, already: String(t.status || "").toLowerCase(), balance: bal }; return; }
          var after = bal + t.amount, now = Date.now();
          t.status = "REFUNDED"; t.closedAt = now;
          acc.put(after, "credits");
          txns.put(t);
          log.add({ id: id, game: t.game, type: "REFUND", amount: t.amount, before: bal, after: after, status: "REFUNDED", t: now });
          result = { ok: true, balance: after, txnId: id };   /* P1（R14）：携 txnId 供降级镜像清 pending */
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
      var tx = self.db.transaction(["accounts", "txns", "log", "settlements", "settlementsArchive", "settlementSeals", "txnsArchive", "txnSeals", "sealManifest", "sealSegments"], "readwrite");
      var acc = tx.objectStore("accounts"), txns = tx.objectStore("txns"), log = tx.objectStore("log");
      var settlements = tx.objectStore("settlements"), setArch = tx.objectStore("settlementsArchive");
      var setSeals = tx.objectStore("settlementSeals");
      var txArch = tx.objectStore("txnsArchive");
      var txnSeals = tx.objectStore("txnSeals"), manSt = tx.objectStore("sealManifest");
      manSt.__segSt = tx.objectStore("sealSegments");
      nextSeq(acc, tx);
      var result = null;
      tx.oncomplete = function () { if (result && tx._seq != null) result.seq = tx._seq; resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("tx failed")); };
      var skey = roundKey ? (game + "|" + roundKey) : null;
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        function checkSettled(then) {
          if (!skey) { then(); return; }
          settleGet(settlements, setArch, setSeals, skey, manSt, function (sv) {
            if (sv && sv.unavailable) {
              result = { ok: false, already: "unavailable", error: "seal_index_unavailable", balance: bal };
              return;
            }
            if (sv) { result = { ok: false, already: "settled", balance: bal, settlement: sv }; return; }
            then();
          });
        }
        function doClose() {
          if (!ids.length) {
            var after0 = bal + totalReturn, now0 = Date.now();
            if (after0 !== bal) acc.put(after0, "credits");
            if (skey) settlements.put({ total: totalReturn, t: now0 }, skey);
            log.add({ id: uid(), game: game, type: "SETTLE", amount: totalReturn, before: bal, after: after0, status: "SETTLED", t: now0 });
            result = { ok: true, balance: after0,
                       skey: skey, settlement: skey ? { total: totalReturn, t: now0 } : undefined };
            return;
          }
          txns.getAll().onsuccess = function (e2) {
            var map = {};
            (e2.target.result || []).forEach(function (t) { map[t.id] = t; });
            var fail = null, targets = [], missing = [];
            for (var i = 0; i < ids.length; i++) {
              var t = map[ids[i]];
              if (!t) { missing.push(ids[i]); continue; }
              if (game && t.game !== game) { fail = fail || "wrong_game"; continue; }
              if (t.status !== "PENDING") { fail = fail || t.status; continue; }
              targets.push(t);
            }
            if (fail) { result = { ok: false, already: fail, balance: bal }; return; }  /* 整事务不变 */
            function finishClose() {
              var now = Date.now(), after = bal + totalReturn;
              targets.forEach(function (t) { t.status = "SETTLED"; t.closedAt = now; txns.put(t); });
              if (after !== bal) acc.put(after, "credits");
              if (skey) settlements.put({ total: totalReturn, t: now }, skey);
              log.add({ id: uid(), game: game, type: "SETTLE", amount: totalReturn, before: bal, after: after, status: "SETTLED", t: now });
              result = { ok: true, balance: after,
                         skey: skey, settlement: skey ? { total: totalReturn, t: now } : undefined,
                         closedIds: targets.map(function (t) { return t.id; }) };   /* P1（R14）：真正完成状态转换的交易 */
            }
            if (missing.length) {
              /* P2（R22/R26）：热表缺失的 id 查冷表归档 → 封存指纹——终态仍按已结算拒绝，不退化为 missing */
              var left = missing.length, archFail = null;
              missing.forEach(function (mid) {
                txnGet(txns, txArch, txnSeals, mid, null, manSt, function (a, arch) {
                  if (a && a.unavailable) archFail = archFail || "unavailable";
                  else if (a && a.status && a.status !== "PENDING") archFail = archFail || String(a.status).toLowerCase();
                  else archFail = archFail || "missing";
                  if (--left === 0) {
                    if (archFail) result = { ok: false, already: archFail, balance: bal, archived: true, possible: (a && a.possible === true) || undefined,
                                             error: archFail === "unavailable" ? "seal_index_unavailable" : undefined };
                    else finishClose();
                  }
                });
              });
              return;
            }
            finishClose();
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
        /* P1-1（R6）：崩溃恢复也必须回滚老虎机投注注入的奖池份额——否则
           「下注 → 崩溃 → recover 退余额」会让奖池白吃这一注（与 R5 幽灵投注同类）。
           奖池回滚与余额退款必须同事务，**不得**在事务外调 slotRefund（会重开崩溃窗口）。 */
        acc.get("jackpot").onsuccess = function (je) {
          var jp = (je.target.result === undefined) ? null : Math.max(0, Math.floor(je.target.result));
          acc.get("jpepoch").onsuccess = function (pe) {
          var ep = Math.max(0, Math.floor(pe.target.result || 0));
          txns.getAll().onsuccess = function (e2) {
            var all = e2.target.result || [];
            var n = 0, jpBack = 0, touchedJp = false, refundIds = [];
            all.forEach(function (t) {
              if (t.status !== "PENDING") return;
              if (game && t.game !== game) return;                 /* 别的游戏：不碰 */
              if (minAge && now - (+t.t || 0) < minAge) return;   /* 太新：可能进行中 */
              if (skip[t.id]) return;
              var before = bal;
              bal += t.amount;
              t.status = "REFUNDED"; t.note = "crash recovery"; t.closedAt = now;
              txns.put(t);
              refundIds.push(t.id);
              /* P1-C（R7）：仅同世代注金才回滚池份额——旧世代池已随重新开始终结 */
              /* P1-C（R8）：缺失世代字段的旧交易**不等同**当前世代——无法验证归属
                 就不扣当前池（正常退余额，池份额记待核对），防旧注误扣新世代贡献。 */
              if (t.jpAdded > 0 && t.jpepoch === ep) { jpBack += Math.floor(t.jpAdded); touchedJp = true; }
              log.add({ id: t.id, game: t.game, type: "REFUND", amount: t.amount, before: before, after: bal, status: "REFUNDED", t: now });
              n++;
            });
            if (n) acc.put(bal, "credits");
            var jpAfter = jp;
            if (touchedJp && jp != null) {
              jpAfter = Math.max(0, jp - jpBack);
              acc.put(jpAfter, "jackpot");
              log.add({ game: game, type: "JACKPOT_ROLLBACK", amount: -jpBack, before: jp, after: jpAfter, status: "REFUNDED", t: now });
            }
            result = { count: n, balance: bal, jackpot: jpAfter, jpRollback: jpBack, refundedIds: refundIds };
          };
          };
        };
      };
    });
  };

  /* ================= P1（R28/R29）：封存段协议 v1 —— IDB 适配辅助 ================= */
  function sealSS() {
    return (typeof window !== "undefined" && window.CasinoCore && window.CasinoCore.SealSegments) || null;
  }
  function sealSegKey(kind, seq) { return kind + ":" + Math.floor(+seq); }
  /* ================= R31：段包真实性认证（Ed25519）—— IDB 适配 =================
   * 设备密钥与信任锚存于 sealAuth 表：device → {seed,pub,createdAt}；trust:<pub> → {pub,at,label}。
   * 密钥缺失按需生成（无 CSPRNG 拒绝）；记录损坏 fail-closed（不静默换钥匙）。 */
  function sealAuthMod() {
    return (typeof window !== "undefined" && window.CasinoCore && window.CasinoCore.SealAuth) || null;
  }
  function sealValidAuthRec(SA, rec) {
    return !!(rec && typeof rec === "object" && rec.v === 1 && rec.alg === "ed25519" &&
      typeof rec.seed === "string" && rec.seed.length === 64 && typeof rec.pub === "string" &&
      SA.pubOf(rec.seed) === rec.pub);
  }
  /* P1（R29）：外置段索引的唯一权威在 IDB 的 sealManifest；查询在同一事务内读台账并逐段三态判定：
   *   hit（可能已外置 → archived fail-closed）/ miss（确定未外置）/ unavailable（台账缺失或损坏，禁止当作未找到）。
   * localStorage 镜像已废弃（R28 镜像写失败会导致外置后查询退化为 missing → 重复派彩）。 */
  /* P1（R30）：外置查询交叉校验——sealManifest 是台账，sealSegments 是独立段头表：
   *   台账缺失但段头表非空（尤其存在 offloaded 段头）→ unavailable（索引丢失，不是「从未外置」）；
   *   段头数 != 台账段数 → unavailable；外置段头与台账 state/digest/bloom/bloomDigest/chain 不一致 → unavailable。 */
  function sealOffLookup(manSt, kind, hash, cb) {
    var SS = sealSS();
    if (!SS || !manSt) { cb({ state: "unavailable", error: "index_unavailable", checked: 0 }); return; }
    var segSt = manSt.__segSt || null;
    var rng = null;
    try { rng = (typeof IDBKeyRange !== "undefined") ? IDBKeyRange.bound(kind + ":", kind + ":\uffff") : null; } catch (eR) { rng = null; }
    function headerCount(fn) {
      if (!segSt || !rng) { fn(-1); return; }
      var rq = segSt.count(rng);
      rq.onsuccess = function (ce) { fn(ce.target.result || 0); };
      rq.onerror = function () { fn(-1); };
    }
    manSt.get(kind).onsuccess = function (e) {
      var man = e.target.result;
      headerCount(function (hdrN) {
        if (man === undefined || man === null) {
          if (hdrN !== 0) { cb({ state: "unavailable", error: "manifest_missing", checked: 0 }); return; }
          cb({ state: "miss", checked: 0 }); return;
        }
        if (typeof man !== "object" || !Array.isArray(man.segments)) {
          cb({ state: "unavailable", error: "bad_manifest", checked: 0 }); return;
        }
        if (hdrN < 0) { cb({ state: "unavailable", error: "seg_index_unavailable", checked: 0 }); return; }
        if (hdrN !== man.segments.length) { cb({ state: "unavailable", error: "seg_manifest_mismatch", checked: 0 }); return; }
        var res = SS.offloadedHit(man, hash);
        var offs = [];
        for (var i = 0; i < man.segments.length; i++) {
          var s = man.segments[i];
          if (s && s.state === "offloaded") offs.push(s);
        }
        if (!offs.length || res.state === "unavailable") { cb(res); return; }
        var left = offs.length, bad = null;
        for (var j = 0; j < offs.length; j++) {
          (function (sg) {
            segSt.get(sealSegKey(kind, sg.seq)).onsuccess = function (he) {
              var h = he.target.result;
              if (!h || h.state !== "offloaded" || h.digest !== sg.digest || h.bloom !== sg.bloom ||
                  h.bloomDigest !== sg.bloomDigest || h.chain !== sg.chain) {
                bad = bad || ("seg_head_mismatch@" + sg.seq);
              }
              if (--left === 0) {
                if (bad) cb({ state: "unavailable", error: bad, checked: res.checked });
                else cb(res);
              }
            };
          })(offs[j]);
        }
      });
    };
  }

  /* P2（R25/R26）：结算幂等记录读取——热表 → 归档冷表 → 封存指纹（归档压缩后仍识别已结算）
     P1（R28）：三级均未命中时查外置段台账 → 可能已外置返回 archived 哨兵（fail-closed）
     P1（R29）：台账不可读/损坏返回 unavailable 哨兵（绝不退化为 not_found） */
  function settleGet(hot, arch, seals, key, manSt, cb) {
    hot.get(key).onsuccess = function (e) {
      var v = e.target.result;
      if (v !== undefined && v !== null) { cb(v, false); return; }
      arch.get(key).onsuccess = function (ae) {
        var av = ae.target.result;
        if (av !== undefined && av !== null) { cb(av, true); return; }
        if (!seals) { cb(null, false); return; }
        seals.get(settleHash(key)).onsuccess = function (se) {
          var sv = se.target.result;
          if (sv !== undefined && sv !== null) {
            cb({ sealed: true, t: sv.t || 0, total: (sv.total != null ? sv.total : undefined),
                 type: sv.type || undefined, done: (sv.done === true) || undefined }, true);
          } else {
            sealOffLookup(manSt, "settle", settleHash(key), function (st) {
              if (st.state === "hit") cb({ archived: true, possible: true, sealed: true, t: 0, total: undefined }, true);
              else if (st.state === "unavailable") cb({ unavailable: true, sealed: false, t: 0 }, true);
              else cb(null, false);
            });
          }
        };
      };
    };
  }

  /* P2（R26）：终态交易幂等读取——热表 → 归档冷表 → 封存指纹；返回 {txn, seal}，
     seal 为封存指纹时 txn 形如 {id, status, sealed:true}（足以判定重复结算/退款）。
     P1（R28）：外置段可能含该哈希 → 返回 status:"ARCHIVED" 哨兵（终态、不可再动资金）。
     P1（R29）：台账不可读/损坏 → status:"UNAVAILABLE" 哨兵（禁止当作 missing 重新派彩）。 */
  function txnGet(hot, arch, seals, id, expectedGame, manSt, cb) {
    hot.get(id).onsuccess = function (e) {
      var t = e.target.result;
      if (t !== undefined && t !== null) { cb(t, false); return; }
      arch.get(id).onsuccess = function (ae) {
        var a = ae.target.result;
        if (a !== undefined && a !== null) { cb(a, true); return; }
        if (!seals) { cb(null, false); return; }
        seals.get(settleHash(id)).onsuccess = function (se) {
          var sv = se.target.result;
          if (sv !== undefined && sv !== null) {
            cb({ id: id, status: sv.status || "SETTLED", game: sv.game || null,
                 amount: (sv.amount != null ? sv.amount : 0), sealed: true }, true);
          } else {
            sealOffLookup(manSt, "txn", settleHash(id), function (st) {
              if (st.state === "hit") cb({ id: id, status: "ARCHIVED", game: null, amount: 0, sealed: true, archived: true, possible: true }, true);
              else if (st.state === "unavailable") cb({ id: id, status: "UNAVAILABLE", game: null, amount: 0, sealed: false, unavailable: true }, true);
              else cb(null, false);
            });
          }
        };
      };
    };
  }

  /* 读单笔交易当前状态（热表 → 冷表归档 → 封存指纹回退，保证归档/封存后仍可查询终态） */
  Store.prototype.getTxn = function (id) {
    var self = this;
    return new Promise(function (resolve, reject) {
      if (id == null) { resolve(null); return; }
      var tx = self.db.transaction(["txns", "txnsArchive", "txnSeals", "sealManifest", "sealSegments"], "readonly");
      var manSt = tx.objectStore("sealManifest");
      manSt.__segSt = tx.objectStore("sealSegments");
      txnGet(tx.objectStore("txns"), tx.objectStore("txnsArchive"), tx.objectStore("txnSeals"), id, null,
             manSt, function (t) {
        resolve(t || null);
      });
      tx.onerror = function () { reject(tx.error || new Error("getTxn error")); };
    });
  };

  /* P2（R22/R25/R26）：历史归档维护——
     · log 仅保留最近 logKeep 条，其余迁入 logArchive，冷表滚动保留最近 logArchiveCap 条；
     · 终态交易（SETTLED/REFUNDED）早于 txnBefore 的迁入 txnsArchive，冷表滚动保留最近 txnArchiveCap 条；
     · settlements 早于 settleBefore 的迁入 settlementsArchive；活动中的免费转认领不归档；
       冷表超过 settleArchiveCap 后最老记录压成封存指纹（只保留幂等所需字段），绝不直接丢弃幂等证据；
     · PENDING 永不归档。 */
  Store.prototype.archiveHistory = function (opts) {
    opts = opts || {};
    var logKeep = Math.max(0, Math.floor(opts.logKeep != null ? opts.logKeep : LOG_CAP));
    var logArchCap = Math.max(1, Math.floor(opts.logArchiveCap != null ? opts.logArchiveCap : LOG_ARCHIVE_CAP));
    var txnArchCap = Math.max(1, Math.floor(opts.txnArchiveCap != null ? opts.txnArchiveCap : TXN_ARCHIVE_CAP));
    var settleArchCap = Math.max(1, Math.floor(opts.settleArchiveCap != null ? opts.settleArchiveCap : SETTLE_ARCHIVE_CAP));
    var cutoff = (opts.txnBefore != null) ? +opts.txnBefore
               : (Date.now() - (opts.txnRetainMs != null ? +opts.txnRetainMs : 7 * 24 * 3600 * 1000));
    var settleCutoff = (opts.settleBefore != null) ? +opts.settleBefore
                     : (opts.settleRetainMs != null ? (Date.now() - +opts.settleRetainMs) : cutoff);
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["log", "logArchive", "txns", "txnsArchive", "txnSeals", "settlements", "settlementsArchive", "settlementSeals"], "readwrite");
      var log = tx.objectStore("log"), logArch = tx.objectStore("logArchive");
      var txns = tx.objectStore("txns"), txArch = tx.objectStore("txnsArchive");
      var settles = tx.objectStore("settlements"), settleArch = tx.objectStore("settlementsArchive");
      var seals = tx.objectStore("settlementSeals");
      var txSeals = tx.objectStore("txnSeals");
      var logArchived = 0, txnsArchived = 0, settlementsArchived = 0;
      var logEvicted = 0, txnsEvicted = 0, settlementsSealed = 0, txnsSealed = 0;
      tx.oncomplete = function () {
        resolve({ ok: true, logArchived: logArchived, txnsArchived: txnsArchived, settlementsArchived: settlementsArchived,
                  logEvicted: logEvicted, txnsEvicted: txnsEvicted, settlementsSealed: settlementsSealed, txnsSealed: txnsSealed });
      };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("archiveHistory failed")); };
      function trimLogArch(done) {
        logArch.count().onsuccess = function (ce) {
          var total = ce.target.result || 0;
          var excess = Math.max(0, total - logArchCap);
          if (!excess) { done(); return; }
          var del = 0;
          logArch.openCursor().onsuccess = function (ev) {
            var cur = ev.target.result;
            if (!cur || del >= excess) { done(); return; }
            cur.delete(); del++; logEvicted++;
            cur.continue();
          };
        };
      }
      function trimTxnArch(done) {
        txArch.count().onsuccess = function (ce) {
          var total = ce.target.result || 0;
          var excess = Math.max(0, total - txnArchCap);
          if (!excess) { done(); return; }
          var arr = [];
          txArch.openCursor().onsuccess = function (ev) {
            var cur = ev.target.result;
            if (!cur) {
              arr.sort(function (a, b) { return a.t - b.t; });
              var n = Math.min(excess, arr.length);
              /* P2（R26）：冷表超限不直接丢弃终态交易——压成幂等封存指纹（哈希 → status/game/amount），
                 重复结算/退款仍能识别已终结，体积可控。 */
              for (var i = 0; i < n; i++) {
                var it = arr[i], v = it.v || {};
                txSeals.put({ status: String(v.status || "").toUpperCase(),
                              game: v.game || null,
                              amount: (+v.amount || 0),
                              t: (+v.closedAt || +v.t || 0) }, settleHash(it.k));
                txArch.delete(it.k);
                txnsSealed++;
              }
              done(); return;
            }
            var val = cur.value || {};
            arr.push({ k: cur.primaryKey, t: (+val.closedAt || +val.t || 0), v: val });
            cur.continue();
          };
        };
      }
      function sealSettlements(done) {
        settleArch.count().onsuccess = function (ce) {
          var total = ce.target.result || 0;
          var excess = Math.max(0, total - settleArchCap);
          if (!excess) { done(); return; }
          var arr = [];
          settleArch.openCursor().onsuccess = function (ev) {
            var cur = ev.target.result;
            if (!cur) {
              arr.sort(function (a, b) { return a.t - b.t; });
              var n = Math.min(excess, arr.length);
              for (var i = 0; i < n; i++) {
                var it = arr[i], v = it.v || {};
                seals.put({ t: +v.t || 0,
                            total: (v.total != null ? v.total : null),
                            type: v.type || null,
                            done: (v.done === true) || undefined }, settleHash(it.k));
                settleArch.delete(it.k);
                settlementsSealed++;
              }
              done(); return;
            }
            var val = cur.value || {};
            arr.push({ k: cur.primaryKey, t: +val.t || 0, v: val });
            cur.continue();
          };
        };
      }
      function archiveSettlements() {
        settles.openCursor().onsuccess = function (ev) {
          var cur = ev.target.result;
          if (!cur) { trimLogArch(function () { trimTxnArch(function () { sealSettlements(function () {}); }); }); return; }
          var v = cur.value;
          /* 活动中的免费转认领（未 done）不归档，避免租约证据被移出热表 */
          var pinnedClaim = v && v.type === "bonus_claim" && v.done !== true;
          if (v && typeof v === "object" && !pinnedClaim && (+v.t || 0) < settleCutoff) {
            settleArch.put(v, cur.primaryKey);
            settles.delete(cur.primaryKey);
            settlementsArchived++;
          }
          cur.continue();
        };
      }
      function archiveTxns() {
        txns.openCursor().onsuccess = function (ev) {
          var cur = ev.target.result;
          if (!cur) { archiveSettlements(); return; }
          var t = cur.value;
          if (t && t.status && t.status !== "PENDING" && ((t.closedAt || t.t || 0) < cutoff)) {
            txArch.put(t);
            txns.delete(cur.primaryKey);
            txnsArchived++;
          }
          cur.continue();
        };
      }
      log.count().onsuccess = function (ce) {
        var total = ce.target.result || 0;
        var toDrop = Math.max(0, total - logKeep);
        if (!toDrop) { archiveTxns(); return; }
        var seen = 0;
        log.openCursor().onsuccess = function (ev) {
          var cur = ev.target.result;
          if (!cur || seen >= toDrop) { archiveTxns(); return; }
          logArch.put(cur.value);
          log.delete(cur.primaryKey);
          seen++; logArchived++;
          cur.continue();
        };
      };
    });
  };

  /* P2（R26）：冷表容量观测（游标计数，不整表加载） */
  Store.prototype.archiveStats = function () {
    var self = this;
    return new Promise(function (resolve) {
      var out = { logArchive: 0, txnsArchive: 0, settlementsArchive: 0, settlementSeals: 0, txnSeals: 0 };
      var tx = self.db.transaction(["logArchive", "txnsArchive", "settlementsArchive", "settlementSeals", "txnSeals"], "readonly");
      var names = ["logArchive", "txnsArchive", "settlementsArchive", "settlementSeals", "txnSeals"];
      var left = names.length;
      names.forEach(function (n) {
        tx.objectStore(n).count().onsuccess = function (e) {
          out[n] = e.target.result || 0;
          if (--left === 0) resolve(out);
        };
      });
      tx.onerror = function () { resolve(out); };
    });
  };

  /* ================= P1（R28）：封存段协议 v1 —— IDB 实现 =================
   * txnSeals / settlementSeals 存记录（哈希 → 元数据 + s: 段序号）；
   * sealSegments 存段头（kind:seq → 段元数据/摘要/布隆/链）；
   * sealManifest 存台账（kind → manifest：gen/nextSeq/headChain/segments 检查点）。
   * 段划分/冻结/链检查点全由 syncSealSegments 确定性重建（崩溃/中断可自愈）。 */
  Store.prototype.syncSealSegments = function (kind, opts) {
    var self = this, SS = sealSS();
    kind = SS ? SS.normKind(kind) : null;
    if (!SS || !kind) return Promise.reject(new Error("seal protocol unavailable"));
    opts = opts || {};
    return new Promise(function (resolve, reject) {
      var sealName = SEAL_SEG_STORE[kind];
      var tx = self.db.transaction([sealName, "sealSegments", "sealManifest"], "readwrite");
      var sealSt = tx.objectStore(sealName), segSt = tx.objectStore("sealSegments"), manSt = tx.objectStore("sealManifest");
      manSt.__segSt = segSt;
      var out = null;
      tx.oncomplete = function () { resolve(out); };
      tx.onerror = tx.onabort = function () {
        if (out && out.ok === false) resolve(out);
        else reject(tx.error || new Error("syncSealSegments failed"));
      };
      manSt.get(kind).onsuccess = function (me) {
        var man = me.target.result;
        var noMan = (!man || typeof man !== "object" || man.proto !== SS.PROTO || man.kind !== kind);
        var hadBad = (man !== undefined && man !== null);
        if (noMan) {
          man = SS.newManifest(kind, opts.cap != null ? +opts.cap : SEAL_SEG_CAP);
          /* P1（R29）：原台账存在但不可解析 → 标记 degraded（外置段证据丢失，查询保持 unavailable） */
          if (hadBad) { man.degraded = true; man.degradedAt = Date.now(); }
        }
        function go() {
          if (!Array.isArray(man.segments)) man.segments = [];
          if (!man.cap) man.cap = (opts.cap != null ? +opts.cap : SEAL_SEG_CAP);
          if (!man.headChain) man.headChain = SS.genesis(kind);
          if (man.nextSeq == null) man.nextSeq = 1;
          man.gen = Math.max(0, Math.floor(+man.gen || 0));
          var rows = {};
          sealSt.openCursor().onsuccess = function (ce) {
            var cur = ce.target.result;
            if (cur) { rows[cur.primaryKey] = cur.value; cur.continue(); return; }
            out = finalizeSync(man, rows);
          };
        }
        if (noMan) {
          /* P1（R30）：台账缺失但段头表仍有该类段头（尤其 offloaded）→ 外置证据已不可信，标 degraded */
          var rng = null;
          try { rng = IDBKeyRange.bound(kind + ":", kind + ":\uffff"); } catch (eR) { rng = null; }
          if (!rng) { go(); return; }
          segSt.count(rng).onsuccess = function (ce) {
            if ((ce.target.result || 0) > 0) { man.degraded = true; man.degradedAt = man.degradedAt || Date.now(); }
            go();
          };
        } else go();
      };
      function finalizeSync(man, rows) {
        var dirty = false, now = Date.now(), healedOff = false;
        var entryBySeq = {};
        for (var i = 0; i < man.segments.length; i++) entryBySeq[+man.segments[i].seq] = man.segments[i];
        var bySeq = {}, pending = [];
        var hs = Object.keys(rows).sort();
        for (var r = 0; r < hs.length; r++) {
          var h = hs[r], v = rows[h];
          var sq = (v && typeof v === "object" && typeof v.s === "number") ? +v.s : null;
          if (sq != null && entryBySeq[sq]) {
            if (!bySeq[sq]) bySeq[sq] = {};
            bySeq[sq][h] = v;
          } else pending.push(h);
        }
        /* 1) 本地有行的段校正元数据；offloaded 但行仍在 → 恢复 frozen（崩溃窗口自愈） */
        for (var sq2 in bySeq) {
          if (!Object.prototype.hasOwnProperty.call(bySeq, sq2)) continue;
          var e0 = entryBySeq[sq2];
          if (!e0) continue;
          if (e0.state === "offloaded") {
            e0.state = "frozen"; delete e0.offloadedAt; delete e0.bundleId; e0.restoredAt = now; dirty = true;
            healedOff = true;
          }
          var st0 = SS.describeRecords(bySeq[sq2]);
          var same0 = (e0.count === st0.count && e0.digest === st0.digest && e0.bloom === st0.bloom &&
                       e0.firstT === st0.firstT && e0.lastT === st0.lastT);
          if (e0.state === "open") {
            if (!same0) {
              e0.count = st0.count; e0.digest = st0.digest; e0.bloom = st0.bloom;
              e0.firstT = st0.firstT; e0.lastT = st0.lastT; dirty = true;
            }
          } else if (!same0) {
            /* P1（R29）：已冻结段元数据不可被本地损坏行覆盖——保留原摘要/链，标 tampered（导出/校验失败，待导入修复） */
            if (e0.tampered !== true) { e0.tampered = true; dirty = true; }
          } else if (e0.tampered === true) {
            delete e0.tampered; dirty = true;
          }
        }
        /* 2) 未分配行先填 open 尾段，再顺延开新段（每段严格 <= cap） */
        var rowWrites = {};
        var openSeg = null;
        for (var j = 0; j < man.segments.length; j++) {
          if (man.segments[j].state === "open") { openSeg = man.segments[j]; break; }
        }
        var pi = 0;
        if (openSeg) {
          var curMap = bySeq[+openSeg.seq] || (bySeq[+openSeg.seq] = {});
          while (pi < pending.length && Object.keys(curMap).length < man.cap) {
            var ph = pending[pi++];
            if (!curMap[ph]) { curMap[ph] = rows[ph]; rowWrites[ph] = +openSeg.seq; }
          }
          var stO = SS.describeRecords(curMap);
          if (openSeg.count !== stO.count || openSeg.digest !== stO.digest || openSeg.bloom !== stO.bloom ||
              openSeg.firstT !== stO.firstT || openSeg.lastT !== stO.lastT) {
            openSeg.count = stO.count; openSeg.digest = stO.digest; openSeg.bloom = stO.bloom;
            openSeg.firstT = stO.firstT; openSeg.lastT = stO.lastT; dirty = true;
          }
          if (openSeg.count >= man.cap) {
            SS.freezeSegment(man, openSeg.seq, curMap, { createdAt: openSeg.createdAt, frozenAt: now });
            dirty = true;
          } else if (openSeg.count === 0) {
            var rmSeq = +openSeg.seq;
            man.segments = man.segments.filter(function (x) { return +x.seq !== rmSeq; });
            delete entryBySeq[rmSeq];
            if (+man.nextSeq > rmSeq) man.nextSeq = rmSeq;
            dirty = true;
          }
        }
        while (pi < pending.length) {
          var seq = Math.max(+man.nextSeq || 1, SS.maxSeq(man) + 1);
          var rm = {};
          while (pi < pending.length && Object.keys(rm).length < man.cap) {
            var ph2 = pending[pi++];
            rm[ph2] = rows[ph2];
            rowWrites[ph2] = seq;
          }
          var res = SS.openSegment(man, seq, rm, { createdAt: now });
          entryBySeq[seq] = res.segment;
          dirty = true;
          if (res.segment.count >= man.cap) {
            SS.freezeSegment(man, seq, rm, { createdAt: now, frozenAt: now });
            entryBySeq[seq] = SS.findSeg(man, seq);
          }
        }
        /* 3) open 只能是最后一段；按序重建链检查点（确定性自愈） */
        man.segments.sort(function (a, b) { return +a.seq - +b.seq; });
        for (var k = 0; k < man.segments.length - 1; k++) {
          var sg = man.segments[k];
          if (sg.state === "open") {
            SS.freezeSegment(man, sg.seq, bySeq[+sg.seq] || {}, { createdAt: sg.createdAt, frozenAt: now });
            dirty = true;
          }
        }
        man.segments.sort(function (a, b) { return +a.seq - +b.seq; });
        var prev = SS.genesis(kind);
        for (var c = 0; c < man.segments.length; c++) {
          var e2 = man.segments[c];
          if (e2.state === "open") {
            if (e2.chain || e2.prevChain) { e2.chain = null; e2.prevChain = null; dirty = true; }
            continue;
          }
          if (e2.state !== "frozen" && e2.state !== "offloaded") continue;
          var wantPrev = prev;
          var wantChain = SS.chainOf(wantPrev, kind, e2.seq, e2.digest);
          if (e2.prevChain !== wantPrev || e2.chain !== wantChain) {
            e2.prevChain = wantPrev; e2.chain = wantChain; dirty = true;
          }
          prev = wantChain;
        }
        if (man.headChain !== prev) { man.headChain = prev; dirty = true; }
        var mx = 0;
        for (var m = 0; m < man.segments.length; m++) if (+man.segments[m].seq > mx) mx = +man.segments[m].seq;
        if (+man.nextSeq <= mx) { man.nextSeq = mx + 1; dirty = true; }
        /* P1（R30）：崩溃窗口自愈（行仍在 → 恢复 frozen）后重算外置承诺；缺失承诺补齐，已有承诺不一致保持 degraded */
        if (healedOff) man.offCommit = SS.computeOffCommit(man);
        var needStamp = (man.offCommit == null);
        for (var ns = 0; ns < man.segments.length && !needStamp; ns++) {
          var nsg = man.segments[ns];
          if (nsg && (nsg.state === "frozen" || nsg.state === "offloaded") && nsg.bloomDigest == null) needStamp = true;
        }
        if (needStamp) { SS.stampCommits(man); dirty = true; }
        var assigned = Object.keys(rowWrites).length > 0;
        if (dirty || assigned) {
          man.gen = (man.gen || 0) + 1;
          man.updatedAt = now;
          for (var hw in rowWrites) {
            if (!Object.prototype.hasOwnProperty.call(rowWrites, hw)) continue;
            var obj = SS.cleanValue(rows[hw]);
            obj.s = rowWrites[hw];
            sealSt.put(obj, hw);
          }
          for (var q = 0; q < man.segments.length; q++) {
            segSt.put(man.segments[q], sealSegKey(kind, man.segments[q].seq));
          }
          manSt.put(man, kind);
        }
        return man;
      }
    });
  };

  /* 同步台账并返回（wallet.sealManifest 后端入口） */
  Store.prototype.sealManifest = function (kind, opts) {
    return this.syncSealSegments(kind, opts);
  };

  /* 显式封段：冻结 open 尾段使其进入检查点链（导出/外置前自动调用） */
  Store.prototype._sealFreezeTail = function (kind, opts) {
    var self = this, SS = sealSS();
    kind = SS ? SS.normKind(kind) : null;
    if (!SS || !kind) return Promise.resolve({ ok: false, error: "protocol_unavailable" });
    return self.syncSealSegments(kind, opts).then(function (man) {
      if (!man) return { ok: false, error: "sync_failed" };
      var last = man.segments.length ? man.segments[man.segments.length - 1] : null;
      if (!last || last.state !== "open") return { ok: true, frozen: 0, manifest: man };
      return new Promise(function (resolve, reject) {
        var sealName = SEAL_SEG_STORE[kind];
        var tx = self.db.transaction([sealName, "sealSegments", "sealManifest"], "readwrite");
        var sealSt = tx.objectStore(sealName), segSt = tx.objectStore("sealSegments"), manSt = tx.objectStore("sealManifest");
        manSt.__segSt = segSt;
        var out = null;
        tx.oncomplete = function () { resolve(out); };
        tx.onerror = tx.onabort = function () { reject(tx.error || new Error("freeze tail failed")); };
        manSt.get(kind).onsuccess = function (me) {
          var m2 = me.target.result;
          if (!m2) { out = { ok: false, error: "no_manifest" }; return; }
          var l2 = m2.segments.length ? m2.segments[m2.segments.length - 1] : null;
          if (!l2 || l2.state !== "open") { out = { ok: true, frozen: 0, manifest: m2 }; return; }
          var seq = +l2.seq;
          var recs = {};
          sealSt.openCursor().onsuccess = function (ce) {
            var cur = ce.target.result;
            if (cur) {
              var v = cur.value;
              if (v && typeof v.s === "number" && +v.s === seq) recs[cur.primaryKey] = SS.cleanValue(v);
              cur.continue(); return;
            }
            if (!Object.keys(recs).length) {
              m2.segments = m2.segments.filter(function (x) { return +x.seq !== seq; });
              if (+m2.nextSeq > seq) m2.nextSeq = seq;
              m2.gen = (m2.gen || 0) + 1; m2.updatedAt = Date.now();
              manSt.put(m2, kind);
              out = { ok: true, frozen: 0, manifest: m2 };
              return;
            }
            var fr = SS.freezeSegment(m2, seq, recs, { createdAt: l2.createdAt });
            segSt.put(fr.segment, sealSegKey(kind, seq));
            manSt.put(m2, kind);
            out = { ok: true, frozen: 1, manifest: m2 };
          };
        };
      });
    });
  };

  /* ---------- R31：设备身份 / 信任锚 / 真实性判定 ---------- */
  /* 读取或按需生成设备密钥（同一 readwrite 事务内 get→put，IDB 串行化保证并发不产生两把钥匙） */
  Store.prototype.sealIdentity = function () {
    var self = this, SA = sealAuthMod();
    if (!SA) return Promise.resolve({ ok: false, error: "auth_unavailable" });
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["sealAuth"], "readwrite");
      var st = tx.objectStore("sealAuth");
      var out = null;
      tx.oncomplete = function () { resolve(out); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("sealIdentity failed")); };
      st.get("device").onsuccess = function (e) {
        var rec = e.target.result;
        if (sealValidAuthRec(SA, rec)) {
          out = { ok: true, key: { seed: rec.seed, pub: rec.pub, keyId: SA.keyIdOf(rec.pub), createdAt: rec.createdAt || 0 } };
          return;
        }
        if (rec != null) { out = { ok: false, error: "bad_key_record" }; return; }   /* 损坏 → fail-closed */
        var seed = SA.randomSeedHex();
        if (!seed) { out = { ok: false, error: "no_csprng" }; return; }
        var pub = SA.pubOf(seed);
        if (!pub) { out = { ok: false, error: "bad_seed" }; return; }
        var rec2 = { v: 1, alg: "ed25519", seed: seed, pub: pub, createdAt: Date.now() };
        st.put(rec2, "device");
        out = { ok: true, key: { seed: seed, pub: pub, keyId: SA.keyIdOf(pub), createdAt: rec2.createdAt } };
      };
    }).catch(function () { return { ok: false, error: "store_error" }; });
  };
  Store.prototype.sealTrustKey = function (pub, label) {
    var self = this, SA = sealAuthMod();
    if (!SA || typeof pub !== "string" || pub.length !== 64 || !SA.isHex(pub)) return Promise.resolve({ ok: false, error: "bad_pub" });
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["sealAuth"], "readwrite");
      var st = tx.objectStore("sealAuth");
      var out = null;
      tx.oncomplete = function () { resolve(out); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("sealTrustKey failed")); };
      st.put({ pub: pub, keyId: SA.keyIdOf(pub), at: Date.now(), label: label ? String(label).slice(0, 64) : "" }, "trust:" + pub);
      /* 可信条目数精确统计：只数 trust: 前缀（device 记录存在与否不影响计数） */
      var cnt = 0;
      var rngT = null;
      try { rngT = IDBKeyRange.bound("trust:", "trust:\uffff"); } catch (eR) { rngT = null; }
      var cur = rngT ? st.openCursor(rngT) : st.openCursor();
      cur.onsuccess = function (ce) {
        var c = ce.target.result;
        if (c) { cnt++; c.continue(); return; }
        out = { ok: true, trusted: cnt, keyId: SA.keyIdOf(pub) };
      };
    }).catch(function () { return { ok: false, error: "store_error" }; });
  };
  Store.prototype.sealTrustedKeys = function () {
    var self = this, SA = sealAuthMod();
    if (!SA) return Promise.resolve([]);
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["sealAuth"], "readonly");
      var keys = [];
      tx.oncomplete = function () { resolve(keys); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("sealTrustedKeys failed")); };
      var rq = tx.objectStore("sealAuth").openCursor(IDBKeyRange.bound("trust:", "trust:\uffff"));
      rq.onsuccess = function (ce) {
        var cur = ce.target.result;
        if (!cur) return;
        var k = String(cur.key || "");
        if (k.indexOf("trust:") === 0) keys.push(k.slice(6));
        cur.continue();
      };
    }).catch(function () { return []; });
  };
  /* 导入/外置的真实性判定：未签名 / 验签失败 / 未固定公钥一律拒绝（fail-closed；opts 可显式放宽） */
  Store.prototype._sealAuthDecision = function (bundle, opts) {
    var self = this, SA = sealAuthMod();
    if (!SA) return Promise.resolve({ ok: false, error: "auth_unavailable" });
    var a = bundle && bundle.auth;
    if (a == null) {
      if (opts && opts.allowUnsigned === true) return Promise.resolve({ ok: true, auth: "unsigned" });
      return Promise.resolve({ ok: false, error: "unsigned_bundle" });
    }
    var v = SA.verifyAuth(bundle);
    if (!v.ok) return Promise.resolve({ ok: false, error: "invalid_auth", errors: v.errors });
    /* R33-3：过期分级——信任锚验证通过（自己的钥）不因过期硬拒（历史档案恢复），
       仅带 expired 标记；外来钥保持 expired_auth fail-closed（新鲜度是硬门槛）。 */
    return self.sealIdentity().then(function (id) {
      var trusted = !!(id && id.ok && id.key && id.key.pub === a.pub);
      var trustCheck = trusted ? Promise.resolve(true) : self.sealTrustedKeys().then(function (list) {
        return !!(list && list.indexOf(a.pub) >= 0);
      });
      return Promise.resolve(trustCheck).then(function (isTrusted) {
        if (SA.authExpired(bundle) && !isTrusted) {
          return { ok: false, error: "expired_auth", pub: a.pub, keyId: a.keyId, exp: a.exp };
        }
        if (isTrusted) return { ok: true, auth: "verified", pub: a.pub, keyId: a.keyId, expired: SA.authExpired(bundle) === true };
        if (opts && opts.allowUntrusted === true) return { ok: true, auth: "untrusted", pub: a.pub, keyId: a.keyId };
        return { ok: false, error: "untrusted_key", pub: a.pub, keyId: a.keyId };
      });
    });
  };
  /* 导出签名（设备密钥按需生成） */
  Store.prototype._sealSignForExport = function (bundle) {
    var self = this, SA = sealAuthMod();
    if (!SA) return Promise.resolve({ ok: false, error: "auth_unavailable" });
    return self.sealIdentity().then(function (id) {
      if (!id || !id.ok || !id.key) return { ok: false, error: (id && id.error) || "identity_failed" };
      var sg = SA.signBundle(bundle, id.key.seed, { t: Date.now() });
      if (!sg || !sg.ok) return { ok: false, error: "sign_failed", errors: sg && sg.errors };
      return { ok: true, bundle: sg.bundle };
    });
  };

  /* 导出连续已冻结段为可移植段包（默认先冻结 open 尾段） */
  Store.prototype.exportSealBundle = function (kind, opts) {
    var self = this, SS = sealSS();
    kind = SS ? SS.normKind(kind) : null;
    if (!SS || !kind) return Promise.resolve({ ok: false, error: "bad_kind" });
    opts = opts || {};
    var prep = (opts.freezeOpen === false) ? self.syncSealSegments(kind, opts)
      : self._sealFreezeTail(kind, opts).then(function (r) {
          if (!r || r.ok === false) throw new Error((r && r.error) || "freeze_failed");
          return r.manifest;
        });
    return prep.then(function () {
      return new Promise(function (resolve, reject) {
        var sealName = SEAL_SEG_STORE[kind];
        var tx = self.db.transaction([sealName, "sealManifest", "sealSegments"], "readonly");
        var sealSt = tx.objectStore(sealName), manSt = tx.objectStore("sealManifest");
        manSt.__segSt = tx.objectStore("sealSegments");
        var out = null;
        tx.oncomplete = function () { resolve(out); };
        tx.onerror = tx.onabort = function () { reject(tx.error || new Error("export failed")); };
        manSt.get(kind).onsuccess = function (me) {
          var man = me.target.result;
          if (!man) { out = { ok: false, error: "no_manifest" }; return; }
          var want = null;
          if (Array.isArray(opts.seqs)) {
            want = {};
            opts.seqs.forEach(function (x) { want[+x] = 1; });
          }
          var sel = [];
          for (var i = 0; i < man.segments.length; i++) {
            var e = man.segments[i];
            if (e.state !== "frozen") continue;
            if (want && !want[+e.seq]) continue;
            if (opts.fromSeq != null && +e.seq < +opts.fromSeq) continue;
            if (opts.toSeq != null && +e.seq > +opts.toSeq) continue;
            sel.push(e);
          }
          if (!sel.length) { out = { ok: false, error: "no_frozen_segments" }; return; }
          sel.sort(function (a, b) { return +a.seq - +b.seq; });
          var recsBySeq = {};
          sel.forEach(function (e) { recsBySeq[+e.seq] = {}; });
          sealSt.openCursor().onsuccess = function (ce) {
            var cur = ce.target.result;
            if (cur) {
              var v = cur.value;
              var sq = (v && typeof v.s === "number") ? +v.s : null;
              if (sq != null && recsBySeq[sq]) recsBySeq[sq][cur.primaryKey] = v;
              cur.continue(); return;
            }
            var items = [];
            for (var j = 0; j < sel.length; j++) {
              var e2 = sel[j];
              items.push({ seq: +e2.seq, records: SS.cleanRecords(recsBySeq[+e2.seq]),
                           createdAt: e2.createdAt, frozenAt: e2.frozenAt });
            }
            var b = SS.makeBundle(man, items);
            if (!b) { out = { ok: false, error: "bundle_inconsistent" }; return; }
            var vr = SS.verifyBundle(b);
            out = vr.ok ? { ok: true, bundle: b } : { ok: false, error: "bundle_verify_failed", errors: vr.errors };
          };
        };
      });
    }).then(function (out) {
      /* R31：导出即签名（opts.sign === false 可显式关闭，仅工具/兼容用） */
      if (!out || !out.ok || opts.sign === false) return out;
      return self._sealSignForExport(out.bundle);
    }).catch(function (e) { return { ok: false, error: (e && e.message) || "export_failed" }; });
  };

  /* 外置：段包校验通过且与台账摘要/链一致后，删除本地记录行，台账保留摘要/布隆/链检查点 */
  Store.prototype.offloadSealSegments = function (kind, bundle, opts) {
    var self = this, SS = sealSS();
    kind = SS ? SS.normKind(kind) : null;
    if (!SS || !kind) return Promise.resolve({ ok: false, error: "bad_kind" });
    var vr = SS.verifyBundle(bundle);
    if (!vr.ok || vr.kind !== kind) return Promise.resolve({ ok: false, error: "invalid_bundle", errors: vr.errors });
    return self._sealAuthDecision(bundle, opts).then(function (ac) {
    if (!ac.ok) return { ok: false, error: ac.error, errors: ac.errors, pub: ac.pub, keyId: ac.keyId };
    return new Promise(function (resolve, reject) {
      var sealName = SEAL_SEG_STORE[kind];
      var tx = self.db.transaction([sealName, "sealSegments", "sealManifest"], "readwrite");
      var sealSt = tx.objectStore(sealName), segSt = tx.objectStore("sealSegments"), manSt = tx.objectStore("sealManifest");
      manSt.__segSt = segSt;
      var out = null;
      tx.oncomplete = function () { resolve(out); };
      tx.onerror = tx.onabort = function () {
        if (out && out.ok === false) resolve(out);
        else reject(tx.error || new Error("offload failed"));
      };
      manSt.get(kind).onsuccess = function (me) {
        var man = me.target.result;
        if (!man) { out = { ok: false, error: "no_manifest" }; return; }
        var toOff = [], already = 0;
        for (var i = 0; i < bundle.segments.length; i++) {
          var s = bundle.segments[i];
          var e = SS.findSeg(man, s.seq);
          if (!e) { out = { ok: false, error: "unknown_segment", seq: s.seq }; return; }
          if (e.digest !== s.digest || e.chain !== s.chain) { out = { ok: false, error: "segment_conflict", seq: s.seq }; return; }
          if (e.state === "offloaded") { already++; continue; }
          if (e.state !== "frozen") { out = { ok: false, error: "not_frozen", seq: s.seq }; return; }
          toOff.push({ entry: e, src: s });
        }
        if (!toOff.length) { out = { ok: true, offloaded: 0, already: already, seqs: [], bundleId: bundle.bundleId, auth: ac.auth, authPub: ac.pub }; return; }
        var now = Date.now();
        var seqs = [];
        toOff.forEach(function (x) {
          var e2 = x.entry;
          SS.markOffloaded(man, e2.seq, { at: now, bundleId: bundle.bundleId });
          seqs.push(+e2.seq);
          segSt.put(e2, sealSegKey(kind, e2.seq));
          var hs = x.src.records ? Object.keys(x.src.records) : [];
          for (var j = 0; j < hs.length; j++) sealSt.delete(hs[j]);
        });
        man.gen = (man.gen || 0) + 1; man.updatedAt = now;
        manSt.put(man, kind);
        out = { ok: true, offloaded: toOff.length, already: already, seqs: seqs, bundleId: bundle.bundleId, auth: ac.auth, authPub: ac.pub };
      };
    });
    });
  };

  /* 导入段包：按序号连续合并（幂等；同序号不同摘要 → 冲突拒绝；可恢复已外置段） */
  Store.prototype.importSealBundle = function (bundle, opts) {
    var self = this, SS = sealSS();
    if (!SS) return Promise.resolve({ ok: false, error: "protocol_unavailable" });
    var vr = SS.verifyBundle(bundle);
    if (!vr.ok) return Promise.resolve({ ok: false, error: "invalid_bundle", errors: vr.errors });
    /* R31：真实性闸门（未签名/验签失败/未固定公钥一律拒绝；fail-closed） */
    return self._sealAuthDecision(bundle, opts).then(function (ac) {
    if (!ac.ok) return { ok: false, error: ac.error, errors: ac.errors, pub: ac.pub, keyId: ac.keyId };
    var kind = vr.kind;
    return new Promise(function (resolve, reject) {
      var sealName = SEAL_SEG_STORE[kind];
      var tx = self.db.transaction([sealName, "sealSegments", "sealManifest"], "readwrite");
      var sealSt = tx.objectStore(sealName), segSt = tx.objectStore("sealSegments"), manSt = tx.objectStore("sealManifest");
      manSt.__segSt = segSt;
      var out = null;
      tx.oncomplete = function () { resolve(out); };
      tx.onerror = tx.onabort = function () {
        if (out && out.ok === false) resolve(out);
        else reject(tx.error || new Error("import failed"));
      };
      manSt.get(kind).onsuccess = function (me) {
        var man = me.target.result;
        var noMan = (!man || typeof man !== "object" || man.proto !== SS.PROTO || man.kind !== kind);
        function runImport() {
        if (!Array.isArray(man.segments)) man.segments = [];
        if (!man.headChain) man.headChain = SS.genesis(kind);
        if (man.nextSeq == null) man.nextSeq = 1;
        man.gen = Math.max(0, Math.floor(+man.gen || 0));
        var plan = [];
        for (var i = 0; i < bundle.segments.length; i++) {
          var s = bundle.segments[i], seq = +s.seq;
          var prevEntry = (seq === 1) ? null : SS.findSeg(man, seq - 1);
          var expectedPrev = (seq === 1) ? SS.genesis(kind) : ((prevEntry && prevEntry.chain) ? prevEntry.chain : null);
          if (!expectedPrev) { out = { ok: false, error: "gap", seq: seq }; return; }
          if (s.prevChain !== expectedPrev) { out = { ok: false, error: "chain_mismatch", seq: seq }; return; }
          var e = SS.findSeg(man, seq);
          if (e) {
            if (e.digest !== s.digest || e.chain !== s.chain) { out = { ok: false, error: "segment_conflict", seq: seq }; return; }
            if (e.state === "offloaded") plan.push({ seq: seq, src: s, entry: e, mode: "restore" });
            else plan.push({ seq: seq, src: s, entry: e, mode: "maybe" });
          } else {
            var mx = SS.maxSeq(man);
            if (seq !== Math.max(+man.nextSeq || 1, mx + 1)) { out = { ok: false, error: "gap", seq: seq }; return; }
            if (SS.chainOf(expectedPrev, kind, seq, s.digest) !== s.chain) { out = { ok: false, error: "chain_mismatch", seq: seq }; return; }
            plan.push({ seq: seq, src: s, entry: null, mode: "append" });
          }
        }
        var cur2 = {};
        plan.forEach(function (p) { if (p.mode === "maybe") cur2[p.seq] = { rows: {}, keys: [] }; });
        sealSt.openCursor().onsuccess = function (ce) {
          var cur = ce.target.result;
          if (cur) {
            var v = cur.value;
            var sq = (v && typeof v.s === "number") ? v.s : null;
            if (sq != null && cur2[sq]) { cur2[sq].rows[cur.primaryKey] = v; cur2[sq].keys.push(cur.primaryKey); }
            cur.continue(); return;
          }
          var now = Date.now(), imported = 0, skipped = 0, repaired = 0, dirty = false;
          for (var p = 0; p < plan.length; p++) {
            var it = plan[p];
            var recs = SS.cleanRecords(it.src.records);
            var hs = Object.keys(recs);
            var mode = it.mode;
            if (mode === "maybe") {
              /* P2（R29）：跳过前必须逐字段重算本地段（数量+摘要+布隆+时间范围）——数量相同但内容被破坏的段要修复，不能当完整 */
              var have = cur2[it.seq] || { rows: {}, keys: [] };
              var stL = SS.describeRecords(have.rows);
              var legacyBloomOk = (typeof it.src.bloom === "string" && it.src.bloom.length === 256 &&
                                   SS.buildBloomLegacy(recs) === it.src.bloom);
              var same = have.keys.length === it.src.count && stL.count === it.src.count &&
                         stL.digest === it.src.digest &&
                         (stL.bloom === it.src.bloom || legacyBloomOk) &&
                         stL.firstT === it.src.firstT && stL.lastT === it.src.lastT;
              if (same) { skipped++; continue; }
              for (var d = 0; d < have.keys.length; d++) sealSt.delete(have.keys[d]);
              mode = "repair";
            }
            for (var y = 0; y < hs.length; y++) {
              var o2 = SS.cleanValue(recs[hs[y]]); o2.s = it.seq; sealSt.put(o2, hs[y]);
            }
            if (mode === "restore" || mode === "repair") {
              var e2 = it.entry;
              e2.state = "frozen"; delete e2.offloadedAt; delete e2.bundleId; delete e2.tampered;
              if (mode === "restore") e2.restoredAt = now; else e2.repairedAt = now;
              e2.count = it.src.count; e2.cap = it.src.cap || e2.cap;
              e2.digest = it.src.digest; e2.bloom = it.src.bloom;
              e2.bloomDigest = SS.bloomDigestOf(kind, it.seq, it.src.bloom);
              e2.firstT = it.src.firstT; e2.lastT = it.src.lastT;
              e2.prevChain = it.src.prevChain; e2.chain = it.src.chain;
              e2.frozenAt = it.src.frozenAt || e2.frozenAt || now;
              segSt.put(e2, sealSegKey(kind, it.seq));
              if (mode === "restore") imported++; else repaired++;
            } else {
              var fr = SS.freezeSegment(man, it.seq, recs, { frozenAt: it.src.frozenAt });
              fr.segment.cap = it.src.cap || fr.segment.cap;
              segSt.put(fr.segment, sealSegKey(kind, it.seq));
              imported++;
            }
            dirty = true;
          }
          if (dirty) {
            /* 导入是经校验的显式恢复：按恢复后的段集合重算外置状态承诺，再补齐缺失承诺 */
            man.offCommit = SS.computeOffCommit(man);
            SS.stampCommits(man);
            man.gen = (man.gen || 0) + 1; man.updatedAt = now;
            manSt.put(man, kind);
          }
          out = { ok: true, imported: imported, skipped: skipped, repaired: repaired, kind: kind, fromSeq: vr.fromSeq, toSeq: vr.toSeq, auth: ac.auth, authPub: ac.pub };
        };
      };
        if (noMan) {
          man = SS.newManifest(kind, SEAL_SEG_CAP);
          /* P1（R30）：台账缺失但段头表仍有段头 → 标 degraded（不把既有外置证据当作从未外置） */
          var rng = null;
          try { rng = IDBKeyRange.bound(kind + ":", kind + ":\uffff"); } catch (eR) { rng = null; }
          if (!rng) { runImport(); return; }
          segSt.count(rng).onsuccess = function (ce) {
            if ((ce.target.result || 0) > 0) { man.degraded = true; man.degradedAt = Date.now(); }
            runImport();
          };
        } else runImport();
      };
    });
    });
  };

  /* P1（R29）：外置布隆镜像已废弃——外置索引的唯一权威是 IDB 的 sealManifest，
     查询在同一事务内读取；保留接口返回 true（旧调用方/兼容脚本使用，不再写 localStorage）。 */
  Store.prototype.syncSealMirror = function () {
    return Promise.resolve(true);
  };

  /* 读取冷表历史流水（游标从末尾反向读取最近 limit 条，再恢复为升序；不整表 getAll） */
  Store.prototype.listArchivedLog = function (limit) {
    var self = this;
    var lim = (limit && +limit > 0) ? Math.floor(+limit) : 0;
    return new Promise(function (resolve) {
      var tx = self.db.transaction(["logArchive"], "readonly");
      var out = [];
      var req = tx.objectStore("logArchive").openCursor(null, "prev");
      req.onsuccess = function (ev) {
        var cur = ev.target.result;
        if (!cur || (lim && out.length >= lim)) { resolve(out.reverse()); return; }
        out.push(cur.value);
        cur.continue();
      };
      tx.onerror = function () { resolve(out.reverse()); };
    });
  };

  /* P2（R24/R27）：统计事件精确回执（永久，不按窗口淘汰）。
     三态返回：found / not_found / unavailable（读取失败无法判断，绝不误报 not_found） */
  Store.prototype.hasWinMark = function (id) {
    var self = this;
    return new Promise(function (resolve) {
      if (id == null) { resolve("not_found"); return; }
      var done = false;
      function fin(v) { if (!done) { done = true; resolve(v); } }
      try {
        var tx = self.db.transaction(["winMarks"], "readonly");
        var req = tx.objectStore("winMarks").get(String(id));
        req.onsuccess = function (e) { fin(e.target.result !== undefined ? "found" : "not_found"); };
        req.onerror = function () { fin("unavailable"); };
        tx.onerror = function () { fin("unavailable"); };
        tx.onabort = function () { fin("unavailable"); };
      } catch (e) { fin("unavailable"); }
    });
  };

  Store.prototype.putWinMarks = function (ids) {
    var self = this;
    ids = ids || [];
    return new Promise(function (resolve) {
      if (!ids.length) { resolve(true); return; }
      var tx = self.db.transaction(["winMarks"], "readwrite");
      var st = tx.objectStore("winMarks");
      ids.forEach(function (id) { if (id != null) st.put(1, String(id)); });
      tx.oncomplete = function () { resolve(true); };
      tx.onerror = tx.onabort = function () { resolve(false); };
    });
  };

  Store.prototype.getArchivedTxn = function (id) {
    var self = this;
    return new Promise(function (resolve) {
      if (id == null) { resolve(null); return; }
      var tx = self.db.transaction(["txnsArchive", "txnSeals"], "readonly");
      var arch = tx.objectStore("txnsArchive"), seals = tx.objectStore("txnSeals");
      arch.get(id).onsuccess = function (e) {
        var a = e.target.result;
        if (a !== undefined && a !== null) { resolve(a); return; }
        seals.get(settleHash(id)).onsuccess = function (se) {
          var sv = se.target.result;
          if (sv !== undefined && sv !== null) {
            resolve({ id: id, status: sv.status || "SETTLED", game: sv.game || null,
                      amount: (sv.amount != null ? sv.amount : 0), sealed: true });
          } else resolve(null);
        };
      };
      tx.onerror = function () { resolve(null); };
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
      var tx = self.db.transaction(["accounts", "txns", "log", "settlements"], "readonly");
      var acc = tx.objectStore("accounts"), txns = tx.objectStore("txns"), log = tx.objectStore("log");
      var out = { credits: 0, card: 0, jackpot: null, jpepoch: 0, seq: 0, txns: [], log: [], settlements: {} };
      acc.get("seq").onsuccess = function (e) {
        out.seq = Math.max(0, Math.floor(e.target.result || 0));
      };
      acc.get("credits").onsuccess = function (e) {
        out.credits = Math.max(0, Math.floor(e.target.result || 0));
      };
      acc.get("card").onsuccess = function (e) {
        out.card = Math.max(0, Math.floor(e.target.result || 0));
      };
      /* P1（R11）：奖池/世代并入快照——IDB→legacy 降级时据此恢复，不丢已累积奖池 */
      acc.get("jackpot").onsuccess = function (e) {
        out.jackpot = (e.target.result === undefined) ? null : Math.max(0, Math.floor(e.target.result));
      };
      acc.get("jpepoch").onsuccess = function (e) {
        out.jpepoch = Math.max(0, Math.floor(e.target.result || 0));
      };
      txns.getAll().onsuccess = function (e) { out.txns = e.target.result || []; };
      /* P1（R12）：settlements 并入快照——降级镜像保留幂等键（防降级后重复派彩） */
      if (tx.objectStore("settlements")) {
        tx.objectStore("settlements").getAllKeys().onsuccess = function (ke) {
          var keys = ke.target.result || [];
          if (!keys.length) return;
          tx.objectStore("settlements").getAll().onsuccess = function (ve) {
            var vals = ve.target.result || [];
            for (var i = 0; i < keys.length; i++) out.settlements[keys[i]] = vals[i];
          };
        };
      }
      log.getAll().onsuccess = function (e) {
        var a = e.target.result || [];
        out.log = a.slice(-LOG_CAP);
      };
      tx.oncomplete = function () { resolve(out); };
      tx.onerror = function () { reject(tx.error || new Error("snapshot error")); };
    });
  };

  /* R33-2：完整钱包备份——遍历全部 object store 导出所有键值（不做结构假设，
     新增 store 自动覆盖），带 store 清单与计数 + sha（hash128 串联指纹）。
     R34-1：恢复端（restoreFullBackup）会重算该指纹并比对——sha 缺失/不一致一律拒绝，
     保证备份内容的完整性可检测。 */
  Store.prototype.fullBackup = function () {
    var self = this;
    return new Promise(function (resolve, reject) {
      var names = Array.prototype.slice.call(self.db.objectStoreNames);
      var out = { v: 1, proto: "casino-wallet-backup", at: Date.now(), stores: {} };
      var tx = self.db.transaction(names, "readonly");
      var pending = names.length, failed = false;
      tx.onerror = tx.onabort = function () { if (!failed) { failed = true; reject(tx.error || new Error("backup failed")); } };
      names.forEach(function (name) {
        var st = tx.objectStore(name);
        var entries = [];
        var rq = st.openCursor();
        rq.onsuccess = function (ce) {
          var cur = ce.target.result;
          if (!cur) {
            out.stores[name] = { n: entries.length, rows: entries };
            if (--pending === 0 && !failed) {
              try {
                var SS = (window.CasinoCore && window.CasinoCore.SealSegments) ? window.CasinoCore.SealSegments : null;
                var parts = [];
                names.sort().forEach(function (nm) {
                  out.stores[nm].rows.forEach(function (row) { parts.push(nm + "|" + JSON.stringify(row)); });
                });
                out.sha = SS ? SS.hash128(parts.join("|")) : null;
              } catch (eH) { out.sha = null; }
              resolve(out);
            }
            return;
          }
          entries.push({ k: cur.key, v: cur.value });
          cur.continue();
        };
        rq.onerror = function () { tx.onerror(rq.error); };
      });
    });
  };
  /* R33-2 / R34-1：恢复完整备份。
     R34-1 修复（外部评审 P1）：
     1. store 清单双向校验——备份与当前库的 store 集合必须完全一致（备份缺表 = 损坏，
        拒绝恢复；当前库多表 = 版本迁移规则，v1 不允许，同样拒绝）。
     2. 导入前重算 hash128 指纹并与 bk.sha 比对（备份生成时的 sha 真正接上校验；
        篡改任何一行内容——即使数量不变——都会 mismatch 被拒绝）。sha 缺失同样拒绝。
     3. 计数/行数预校验前置到破坏性写之前：全部校验通过才开 readwrite 事务清库写回，
        任何写入异常（同步 DataError 或异步请求错误）调用 tx.abort() 真正中止事务，
        原库数据保持不变；校验失败路径根本不触碰原库。
     4. keyPath 判定改为运行时 os.keyPath 属性，不再硬编码表名。 */
  Store.prototype.restoreFullBackup = function (bk) {
    var self = this;
    var SS = (window.CasinoCore && window.CasinoCore.SealSegments) ? window.CasinoCore.SealSegments : null;
    function prevalidate(bk, names) {
      /* store 清单双向一致 */
      var bkNames = Object.keys(bk.stores).sort(), dbNames = names.slice().sort();
      if (bkNames.length !== dbNames.length) return "store_set_mismatch";
      for (var i = 0; i < bkNames.length; i++) {
        if (bkNames[i] !== dbNames[i]) return "store_set_mismatch:" + bkNames[i];
      }
      /* 行数与声明计数一致 */
      for (var nm in bk.stores) {
        var st = bk.stores[nm] || { n: 0, rows: [] };
        if (!Array.isArray(st.rows)) return "bad_rows:" + nm;
        if (st.n !== st.rows.length) return "count_mismatch:" + nm;
        if (typeof st.n !== "number" || st.n < 0) return "bad_count:" + nm;
      }
      /* 指纹重算比对（与 fullBackup 同口径：排序后按 name|JSON(row) 串联 hash128） */
      if (!SS || !bk.sha) return "sha_unavailable";
      try {
        var parts = [];
        bkNames.forEach(function (nm) {
          bk.stores[nm].rows.forEach(function (row) { parts.push(nm + "|" + JSON.stringify(row)); });
        });
        if (SS.hash128(parts.join("|")) !== bk.sha) return "sha_mismatch";
      } catch (eH) { return "sha_error"; }
      return null;
    }
    return new Promise(function (resolve, reject) {
      if (!bk || typeof bk !== "object" || bk.proto !== "casino-wallet-backup" || !bk.stores) {
        return reject(new Error("bad_backup"));
      }
      var names = Array.prototype.slice.call(self.db.objectStoreNames);
      /* 全部预校验在破坏性事务之前完成——失败路径不触碰原库 */
      var perr = prevalidate(bk, names);
      if (perr) return reject(new Error(perr));
      var tx = self.db.transaction(names, "readwrite");
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("restore failed")); };
      names.forEach(function (name) { tx.objectStore(name).clear(); });
      var aborted = false;
      Object.keys(bk.stores).forEach(function (name) {
        var st = bk.stores[name] || { n: 0, rows: [] };
        var os = tx.objectStore(name);
        st.rows.forEach(function (row) {
          try {
            if (os.keyPath && os.keyPath !== null && (!Array.isArray(os.keyPath) || os.keyPath.length)) {
              /* in-line key store：键来自 value.keyPath，显式传键 DataError */
              os.put(row.v);
            } else {
              os.put(row.v, row.k);
            }
          } catch (eP) {
            /* 同步异常（非法键等）：必须真正 abort 事务，不能只调 onerror 回调 */
            if (!aborted) { aborted = true; try { tx.abort(); } catch (eA) {} reject(new Error("write_failed:" + name)); }
          }
        });
      });
      tx.oncomplete = function () {
        if (aborted) return;
        /* 读回实测计数（fail-closed：读回失败按 0 处理，让上层比对失败） */
        var tx2 = self.db.transaction(names, "readonly");
        var afterCounts = {}, pending = names.length;
        tx2.onerror = tx2.onabort = function () { reject(tx2.error || new Error("verify failed")); };
        names.forEach(function (name) {
          var rq = tx2.objectStore(name).count();
          rq.onsuccess = function (ce) { afterCounts[name] = ce.target.result; if (--pending === 0) resolve(afterCounts); };
          rq.onerror = function () { afterCounts[name] = 0; if (--pending === 0) resolve(afterCounts); };
        });
      };
    });
  };

  /* P2-B（R17）/P2（R18）：最近已结算的注金交易——只返回有实际派彩的 SETTLED 交易；
     txns 主键是 id，不能按游标顺序当时间序：读取后按 closedAt（回退 t）真正倒序。 */
  Store.prototype.listRecentSettled = function (game, limit) {
    var self = this;
    limit = Math.max(1, Math.floor(limit || 50));
    return new Promise(function (resolve) {
      var tx = self.db.transaction(["txns"], "readonly");
      var out = [];
      tx.objectStore("txns").getAll().onsuccess = function (e) {
        var all = e.target.result || [];
        for (var i = 0; i < all.length; i++) {
          var t = all[i];
          if (t && t.status === "SETTLED" && typeof t.payout === "number" && t.payout > 0 &&
              (!game || t.game === game)) {
            out.push({ id: t.id, amount: t.payout, t: t.closedAt || t.t || 0 });
          }
        }
        out.sort(function (a, b) { return (b.t || 0) - (a.t || 0); });
        resolve(out.slice(0, limit));
      };
      tx.onerror = function () { resolve(out); };
    });
  };

  /* P2（R18）：待统计事件队列（与结算同事务写入；统计落盘后按 id ack 删除）
     R35.2：读取失败改 reject（不再 resolve 部分数据/空数组）——恢复后镜像重建必须
     严格区分「空表」与「读取失败」，失败绝不当作空表清空旧镜像。 */
  Store.prototype.listWinEvents = function (game, limit) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["winEvents"], "readonly");
      var out = [];
      tx.objectStore("winEvents").getAll().onsuccess = function (e) {
        var all = e.target.result || [];
        for (var i = 0; i < all.length; i++) {
          var ev = all[i];
          if (ev && ev.id && (!game || ev.game === game)) out.push(ev);
        }
        out.sort(function (a, b) { return (a.t || 0) - (b.t || 0); });
        if (limit && out.length > limit) out = out.slice(0, limit);
        resolve(out);
      };
      tx.onerror = function () { reject(tx.error || new Error("listWinEvents error")); };
    });
  };

  Store.prototype.ackWinEvent = function (id) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["winEvents"], "readwrite");
      tx.objectStore("winEvents").delete(id);
      tx.oncomplete = function () { resolve(true); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("ackWinEvent failed")); };
    });
  };

  /* 读取单条整局结算记录（权威金额）——热表未命中回退 settlementsArchive；
     归档后旧结算重放仍能识别已结算。找不到返回 null。 */
  Store.prototype.getRoundSettlement = function (game, roundKey) {
    var self = this;
    if (!roundKey) return Promise.resolve(null);
    var skey = (game ? (game + "|") : "") + roundKey;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["settlements", "settlementsArchive", "settlementSeals", "sealManifest", "sealSegments"], "readonly");
      var manSt = tx.objectStore("sealManifest");
      manSt.__segSt = tx.objectStore("sealSegments");
      settleGet(tx.objectStore("settlements"), tx.objectStore("settlementsArchive"),
                tx.objectStore("settlementSeals"), skey, manSt, function (sv) {
        resolve(sv || null);
      });
      tx.onerror = function () { reject(tx.error || new Error("getRoundSettlement error")); };
    });
  };

  /* 读取任意 settlement 键（热表 → 归档冷表） */
  Store.prototype.getSettlement = function (skey) {
    var self = this;
    if (!skey) return Promise.resolve(null);
    return new Promise(function (resolve) {
      var tx = self.db.transaction(["settlements", "settlementsArchive", "settlementSeals", "sealManifest", "sealSegments"], "readonly");
      var manSt = tx.objectStore("sealManifest");
      manSt.__segSt = tx.objectStore("sealSegments");
      settleGet(tx.objectStore("settlements"), tx.objectStore("settlementsArchive"),
                tx.objectStore("settlementSeals"), skey, manSt, function (sv) {
        resolve(sv || null);
      });
      tx.onerror = function () { resolve(null); };
    });
  };

  /* P1（R12）：读取 settlements 热表全量（降级镜像用）——键→值对象；
     P2（R25）：仅热表，历史归档见 listArchivedSettlements（游标分页）。 */
  Store.prototype.listSettlements = function () {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["settlements"], "readonly");
      var s = tx.objectStore("settlements");
      var out = {};
      s.getAllKeys().onsuccess = function (ke) {
        var keys = ke.target.result || [];
        if (!keys.length) { resolve(out); return; }
        s.getAll().onsuccess = function (ve) {
          var vals = ve.target.result || [];
          for (var i = 0; i < keys.length; i++) out[keys[i]] = vals[i];
          resolve(out);
        };
      };
      tx.onerror = function () { reject(tx.error || new Error("listSettlements error")); };
    });
  };

  /* P2（R25/R27）：归档 settlements 读取——按时间索引 t 反向游标分页（不整表 getAll），
     返回按时间升序的 {skey, rec} 列表（最近 N 条真正是时间最新的 N 条，与主键字典序无关）。
     R35.2：读取失败改 reject（与空表严格区分）。 */
  Store.prototype.listArchivedSettlements = function (limit) {
    var self = this;
    var lim = (limit && +limit > 0) ? Math.floor(+limit) : 0;
    return new Promise(function (resolve, reject) {
      var out = [];
      var tx = self.db.transaction(["settlementsArchive"], "readonly");
      var store = tx.objectStore("settlementsArchive");
      var src = (store.indexNames && store.indexNames.contains("t")) ? store.index("t") : store;
      var req = src.openCursor(null, "prev");
      req.onsuccess = function (ev) {
        var cur = ev.target.result;
        if (!cur || (lim && out.length >= lim)) { resolve(out.reverse()); return; }
        out.push({ skey: cur.primaryKey, rec: cur.value });
        cur.continue();
      };
      tx.onerror = function () { reject(tx.error || new Error("listArchivedSettlements error")); };
    });
  };

  /* R35.1-1：导出 settlementSeals 全表（哈希 → 封存指纹），供恢复后重建 legacy
     slot_settleseal_ 分块；只读、失败 resolve null（调用方按跳过处理）。
     R35.2：失败改 reject（与空表严格区分——读失败不得清空旧镜像）。 */
  Store.prototype.exportSettleSeals = function () {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["settlementSeals"], "readonly");
      var out = {};
      tx.objectStore("settlementSeals").getAllKeys().onsuccess = function (ke) {
        var keys = ke.target.result || [];
        if (!keys.length) { resolve(out); return; }
        tx.objectStore("settlementSeals").getAll().onsuccess = function (ve) {
          var vals = ve.target.result || [];
          for (var i = 0; i < keys.length; i++) out[keys[i]] = vals[i];
          resolve(out);
        };
      };
      tx.onerror = function () { reject(tx.error || new Error("exportSettleSeals error")); };
    });
  };

  /* R35.2：只读导出封存台账 + 段头（恢复后整体替换 legacy 本地台账的权威数据源）。
     sealManifest 主键 = kind（"settle"/"txn"），sealSegments 主键 = kind:seq。
     无台账返回 { man: null, segs: [] }（全新/未启用封存协议），失败 reject。 */
  Store.prototype.exportSealManifest = function (kind) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var k = (kind === "txn" || kind === "settle") ? kind : "settle";
      var tx = self.db.transaction(["sealManifest", "sealSegments"], "readonly");
      var out = { man: null, segs: [] };
      tx.objectStore("sealManifest").get(k).onsuccess = function (e) {
        var m = e.target.result;
        if (m && typeof m === "object") out.man = m;
      };
      var rng = null;
      try { rng = IDBKeyRange.bound(k + ":", k + ":\uffff"); } catch (eR) { rng = null; }
      if (rng) {
        tx.objectStore("sealSegments").getAll(rng).onsuccess = function (e) {
          var rows = e.target.result || [];
          for (var i = 0; i < rows.length; i++) if (rows[i] && typeof rows[i] === "object") out.segs.push(rows[i]);
        };
      }
      tx.oncomplete = function () { resolve(out); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("exportSealManifest error")); };
    });
  };

  /* 轻量余额读取（视图刷新用）：只读 accounts，不搬全量流水 */
  Store.prototype.balances = function () {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts"], "readonly");
      var acc = tx.objectStore("accounts");
      var out = { credits: 0, card: 0, jackpot: 0, jpepoch: 0, seq: 0 };
      acc.get("credits").onsuccess = function (e) {
        out.credits = Math.max(0, Math.floor(e.target.result || 0));
      };
      acc.get("card").onsuccess = function (e) {
        out.card = Math.max(0, Math.floor(e.target.result || 0));
      };
      acc.get("jackpot").onsuccess = function (e) {
        out.jackpot = (e.target.result === undefined) ? null : Math.max(0, Math.floor(e.target.result));
      };
      acc.get("jpepoch").onsuccess = function (e) {
        out.jpepoch = Math.max(0, Math.floor(e.target.result || 0));   /* P1-A（R8）：权威世代 */
      };
      acc.get("seq").onsuccess = function (e) {
        out.seq = Math.max(0, Math.floor(e.target.result || 0));
      };
      tx.oncomplete = function () { resolve(out); };
      tx.onerror = function () { reject(tx.error || new Error("balances error")); };
    });
  };

  /* 读取余额（IDB accounts.jackpot；缺失返回 null，由调用方用池底兜底） */
  Store.prototype.getJackpot = function () {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts"], "readonly");
      tx.objectStore("accounts").get("jackpot").onsuccess = function (e) {
        resolve((e.target.result === undefined) ? null : Math.max(0, Math.floor(e.target.result)));
      };
      tx.onerror = function () { reject(tx.error || new Error("getJackpot error")); };
    });
  };

  /* P1-3（R5）：直接设定奖池值（重置/调试注入用），单事务原子写入，返回新值 */
  Store.prototype.setJackpot = function (value) {
    value = Math.max(0, Math.floor(value || 0));
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts"], "readwrite");
      var acc = tx.objectStore("accounts");
      nextSeq(acc, tx);
      /* P1-C（R8）：修改奖池 = 开启新世代（旧世代派发/回滚资格全部失效），
         调试/管理入口不得绕过世代管理。 */
      acc.get("jpepoch").onsuccess = function (pe) {
        var ep = Math.max(0, Math.floor(pe.target.result || 0));
        acc.put(value, "jackpot");
        acc.put(ep + 1, "jpepoch");
      };
      tx.oncomplete = function () { resolve(value); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("setJackpot failed")); };
    });
  };

  /* P1-3（R5）：首次迁移——账本无奖池记录时用页面 seed 写入（幂等，已存在则不动），
     返回最终权威值。避免"页面 localStorage 奖池"与"账本奖池"分叉。 */
  Store.prototype.ensureJackpot = function (seed) {
    seed = Math.max(0, Math.floor(seed || 0));
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts"], "readwrite");
      var acc = tx.objectStore("accounts");
      var out = seed;
      tx.objectStore("accounts").get("jackpot").onsuccess = function (e) {
        if (e.target.result === undefined) { acc.put(seed, "jackpot"); out = seed; }
        else { out = Math.max(0, Math.floor(e.target.result)); }
      };
      tx.oncomplete = function () { resolve(out); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("ensureJackpot failed")); };
    });
  };

  /* 首次运行引导：IDB 还没有余额记录时，用镜像/页面初值播种（各账户独立判断）
     P1-3（R5）：第三/四参 seedJackpot/seedCard 之外的 matchOpt 可选——jackpot 播种值。 */
  Store.prototype.bootstrap = function (seedCredits, seedCard, seedJackpot) {
    var self = this;
    self._seedJackpot = seedJackpot;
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
      /* P1-3（R5）：奖池播种（首次运行用页面初值；已存在则不动，避免覆盖权威值） */
      acc.get("jackpot").onsuccess = function (e) {
        if (e.target.result === undefined && self._seedJackpot != null && isFinite(self._seedJackpot)) {
          acc.put(Math.max(0, Math.floor(self._seedJackpot)), "jackpot");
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

  /* P1-1（R5）：幂等余额调整——旧档无交易 id 时也不能重复派彩。
     事务内：查 settlements[game|settlementId] 判重 → 改余额 → 记流水 → 登记结算编号。
     同一 settlementId 重复调用一律 no-op（返回 {ok:false, already:"settled"}）。
     与 closeRound 的写法一致：登记与余额改动同事务，断电也不会重复入账。 */
  Store.prototype.adjustOnce = function (settlementId, amount, type, game) {
    amount = Math.floor(amount || 0);
    var self = this;
    return new Promise(function (resolve, reject) {
      if (!settlementId) { reject(new Error("adjustOnce: settlementId required")); return; }
      var tx = self.db.transaction(["accounts", "log", "settlements", "settlementsArchive", "settlementSeals", "sealManifest", "sealSegments"], "readwrite");
      var acc = tx.objectStore("accounts"), log = tx.objectStore("log");
      var settlements = tx.objectStore("settlements"), setArch = tx.objectStore("settlementsArchive");
      var setSeals = tx.objectStore("settlementSeals"), manSt = tx.objectStore("sealManifest");
      manSt.__segSt = tx.objectStore("sealSegments");
      nextSeq(acc, tx);
      var result = null;
      tx.oncomplete = function () { if (result && tx._seq != null) result.seq = tx._seq; resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("adjustOnce failed")); };
      var skey = game + "|" + settlementId;
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        settleGet(settlements, setArch, setSeals, skey, manSt, function (sv) {
          if (sv && sv.unavailable) { result = { ok: false, already: "unavailable", error: "seal_index_unavailable", balance: bal }; return; }
          if (sv) { result = { ok: false, already: "settled", balance: bal }; return; }
          var after = bal + amount;
          if (after < 0) { result = { ok: false, balance: bal }; return; }
          var now = Date.now();
          acc.put(after, "credits");
          settlements.put({ total: amount, t: now, key: settlementId }, skey);
          log.add({ id: uid(), game: game, type: type || "ADJUST", amount: amount, before: bal, after: after, status: "SETTLED", t: now, round: settlementId });
          result = { ok: true, balance: after, skey: skey,
                     settlement: { total: amount, t: now, key: settlementId } };
        });
      };
    });
  };

  /* =====================================================================
   * P1-3（R5）：JACKPOT 并入 IDB 原子账本
   * ---------------------------------------------------------------------
   * 奖池此前是独立 localStorage 键，与 IDB 扣款/派彩不同事务，存在两类守恒破坏：
   *   故障 A：下注扣款 + 奖池累积后崩溃 → 钱包退款但奖池贡献留存（幽灵投注喂池）。
   *   故障 B：奖池派发重置后崩溃、玩家派彩未入账 → 池子清空但玩家没收到钱。
   * 下面三个方法把「扣款/退款/派彩 + 奖池累积/回滚/扣减 + 结算登记」收进单个
   * readwrite 事务；accounts 新增 out-of-line 键 "jackpot" 存池值。
   * ===================================================================== */

  /* 老虎机下注（含奖池累积）：单事务内
     扣 credits → 累积 jackpot（封顶 jpMax）→ 记 PENDING BET（note 记实际注入额）。
     返回 {ok, txn, balance, jackpot, jpAdded}；jpAdded 供退款精确回滚。 */
  Store.prototype.slotBet = function (amount, game, opt) {
    amount = Math.floor(amount || 0);
    opt = opt || {};
    var jpBase = Math.floor(opt.jpBase || 0);
    var jpMax = Math.floor(opt.jpMax || 0);
    var rate = +opt.rate || 0;
    var self = this;
    return new Promise(function (resolve, reject) {
      if (!(amount > 0)) { resolve({ ok: false, balance: 0 }); return; }
      var tx = self.db.transaction(["accounts", "txns", "log"], "readwrite");
      var acc = tx.objectStore("accounts"), txns = tx.objectStore("txns"), log = tx.objectStore("log");
      nextSeq(acc, tx);
      var result = null;
      tx.oncomplete = function () { if (result && tx._seq != null) result.seq = tx._seq; resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("slotBet failed")); };
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        if (bal < amount) { result = { ok: false, balance: bal }; return; }
        acc.get("jackpot").onsuccess = function (je) {
          var jp0 = (je.target.result === undefined) ? jpBase : Math.max(jpBase, Math.floor(je.target.result));
          /* P1-C（R7）：奖池世代——下注记录所属世代，派发/退款/恢复均按世代校验 */
          acc.get("jpepoch").onsuccess = function (pe) {
            var ep = Math.max(0, Math.floor(pe.target.result || 0));
            /* P2-7（R6）：注入额取整，与 slotRefund「原值回滚」严格等值，杜绝小数残差 */
            var jpAdded = Math.min(jpMax, jp0 + Math.floor(amount * rate)) - jp0;   /* 封顶后的实际注入量（整数） */
            var jp1 = jp0 + jpAdded;
            var after = bal - amount, id = uid(), t = Date.now();
            acc.put(after, "credits");
            acc.put(jp1, "jackpot");
            var obj = { id: id, game: game, type: "BET", amount: amount, before: bal, after: after,
                        status: "PENDING", t: t, jpAdded: jpAdded, jpepoch: ep };
            putUniqueTxn(txns, obj, function () {
              log.add({ id: obj.id, game: game, type: "BET", amount: amount, before: bal, after: after, status: "PENDING", t: t });
            });
            result = { ok: true, txn: obj, balance: after, jackpot: jp1, jpAdded: jpAdded, jpepoch: ep };
          };
        };
      };
    });
  };

  /* P1（R11）：释放/完结认领——mode="release" 删除键（掉线归还，别的页可接手）；
     mode="done" 标记为已结算（同一序号永久不可再认领）。 */
  Store.prototype.finishBonusSpin = function (bonusId, idx, tabId, mode) {
    var self = this;
    var key = "bonus|" + bonusId + "#" + idx;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["settlements", "settlementsArchive", "settlementSeals", "accounts", "sealManifest", "sealSegments"], "readwrite");
      var st = tx.objectStore("settlements"), setArch = tx.objectStore("settlementsArchive");
      var setSeals = tx.objectStore("settlementSeals"), manSt = tx.objectStore("sealManifest");
      manSt.__segSt = tx.objectStore("sealSegments");
      nextSeq(tx.objectStore("accounts"), tx);
      var result = null;
      tx.oncomplete = function () { resolve(result || { ok: false, already: "noop" }); };   /* P2/R12：等事务提交后再 resolve */
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("finishBonusSpin failed")); };
      settleGet(st, setArch, setSeals, key, manSt, function (cur, archived) {
        /* P1（R28）：外置段 archived 哨兵——该认领记录可能已外置，按已终结 fail-closed 拒绝 */
        if (cur && cur.unavailable) { result = { ok: false, already: "unavailable", error: "seal_index_unavailable" }; return; }
        if (cur && cur.archived) { result = { ok: false, already: "archived" }; return; }
        if (!cur || cur.tab !== tabId) { result = { ok: false, already: "not_owner" }; return; }
        if (mode === "done") {
          st.put({ type: "bonus_claim", bonusId: bonusId, idx: idx,
                   tab: tabId, tok: cur.tok, t: cur.t, done: true }, key);
          if (archived) setArch.delete(key);
        } else {
          st.delete(key);
          if (archived) setArch.delete(key);
        }
        result = { ok: true };
      });
    });
  };

  /* P1（R11/R12）：免费转序号原子认领——取随机数**之前**在账本登记 bonusId#idx，
     同一序号只允许一个标签页取得认领权；带租约（TTL）防持锁页崩溃后永久锁死。
     每次认领发递增 tok（fencing token）：旧持有者的 tok 随之失效，过期后不能结算。 */
  Store.prototype.claimBonusSpin = function (bonusId, idx, tabId, ttlMs) {
    var self = this;
    /* P1（R13）：idx 为空串时键不含 "#"（"bonus|" + bonusId）——与结算键 "bonus|"+roundKey 对齐 */
    var key = "bonus|" + bonusId + ((idx === "" || idx == null) ? "" : "#" + idx);
    ttlMs = Math.max(1000, +ttlMs || 15000);
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["settlements", "settlementsArchive", "settlementSeals", "accounts", "sealManifest", "sealSegments"], "readwrite");
      var st = tx.objectStore("settlements"), setArch = tx.objectStore("settlementsArchive"), acc = tx.objectStore("accounts");
      var setSeals = tx.objectStore("settlementSeals"), manSt = tx.objectStore("sealManifest");
      manSt.__segSt = tx.objectStore("sealSegments");
      nextSeq(acc, tx);
      var result = null, now = Date.now();
      tx.oncomplete = function () {
        if (result) {
          if (tx._seq != null) result.seq = tx._seq;
          if (result.ok === true) {
            result.skey = key;
            result.settlement = { type: "bonus_claim", bonusId: bonusId, idx: idx, tab: tabId, t: result.t, ttl: ttlMs, tok: result.tok };
          }
        }
        resolve(result);
      };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("claimBonusSpin failed")); };
      settleGet(st, setArch, setSeals, key, manSt, function (cur, archived) {
        if (cur && cur.unavailable) { result = { ok: false, already: "unavailable", error: "seal_index_unavailable" }; return; }
        if (cur && cur.archived) { result = { ok: false, already: "archived" }; return; }   /* P1（R28）：fail-closed */
        if (cur && cur.type === "bonus_claim" && cur.done === true) {
          result = { ok: false, already: "settled", by: cur.tab }; return;   /* 该序号已结算 */
        }
        if (cur && cur.type === "bonus_claim" && cur.tab !== tabId && now - (cur.t || 0) < ((cur.ttl != null) ? cur.ttl : ttlMs)) {   /* P1（R13）：按认领记录自身租约判过期 */
          result = { ok: false, already: "claimed", by: cur.tab };   /* 已被别的标签页认领 */
          return;
        }
        var tok = ((cur && typeof cur.tok === "number") ? cur.tok : 0) + 1;
        st.put({ type: "bonus_claim", bonusId: bonusId, idx: idx, tab: tabId,
                 tok: tok, t: now, ttl: ttlMs }, key);
        if (archived) setArch.delete(key);
        result = { ok: true, tab: tabId, tok: tok, t: now };
      });
    });
  };

  /* 老虎机退款（含奖池回滚）：单事务内
     tx PENDING → REFUNDED → 退回注额 → 扣回本局注入的奖池份额（不低于池底）。
     与 slotBet 成对出现，随机源掉线作废时调用，池子绝不会白吃幽灵投注。 */
  Store.prototype.slotRefund = function (id, game) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "txns", "log", "txnsArchive", "txnSeals", "sealManifest", "sealSegments"], "readwrite");
      var acc = tx.objectStore("accounts"), txns = tx.objectStore("txns"), log = tx.objectStore("log");
      var txArch = tx.objectStore("txnsArchive");
      var txnSeals = tx.objectStore("txnSeals"), manSt = tx.objectStore("sealManifest");
      manSt.__segSt = tx.objectStore("sealSegments");
      nextSeq(acc, tx);
      var result = null;
      tx.oncomplete = function () { if (result && tx._seq != null) result.seq = tx._seq; resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("slotRefund failed")); };
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        txns.get(id).onsuccess = function (e2) {
          var t = e2.target.result;
          if (!t) {
            txnGet(txns, txArch, txnSeals, id, game, manSt, function (a, arch) {
              if (!a) { result = { ok: false, already: "missing", balance: bal }; return; }
              if (a.unavailable) { result = { ok: false, already: "unavailable", error: "seal_index_unavailable", balance: bal }; return; }
              if (game && a.game && a.game !== game) { result = { ok: false, already: "wrong_game", balance: bal }; return; }
              result = { ok: false, already: String(a.status || "").toLowerCase(), balance: bal, archived: true, possible: (a.possible === true) || undefined };
            });
            return;
          }
          if (game && t.game !== game) { result = { ok: false, already: "wrong_game", balance: bal }; return; }
          if (t.status !== "PENDING") { result = { ok: false, already: String(t.status || "").toLowerCase(), balance: bal }; return; }
          acc.get("jackpot").onsuccess = function (je) {
            var jp0 = (je.target.result === undefined) ? 0 : Math.max(0, Math.floor(je.target.result));
            acc.get("jpepoch").onsuccess = function (pe) {
              var ep = Math.max(0, Math.floor(pe.target.result || 0));
              /* P1-C（R7）：仅同世代才扣池——旧世代注金的池份额早已随「重新开始」终结，
                 误扣会吃掉新世代其他玩家的贡献。 */
              /* P1-C（R8）：仅同世代扣池——缺失世代字段的旧交易不扣（待核对） */
              var back = (t.jpepoch === ep) ? Math.floor(t.jpAdded || 0) : 0;
              var jp1 = Math.max(0, jp0 - back);
              var after = bal + t.amount, now = Date.now();
              t.status = "REFUNDED"; t.closedAt = now;
              acc.put(after, "credits");
              acc.put(jp1, "jackpot");
              txns.put(t);
              log.add({ id: id, game: t.game, type: "REFUND", amount: t.amount, before: bal, after: after, status: "REFUNDED", t: now });
              result = { ok: true, balance: after, jackpot: jp1, txnId: id };
            };
          };
        };
      };
    });
  };

  /* 老虎机结算（含奖池派发）：单事务内
     tx PENDING → SETTLED → 玩家派彩入账 → 奖池扣减（派发整池则重置回池底）
     → 结算登记（settlements[game|roundKey] no-op 幂等）。
     opt.jpPay>0 时把 jackpot 直接置为 opt.jpBase（整池派发后重置）。
     opt.jackpotTarget 给定时写该值（must-hit 派发后亦为池底）。 */
  Store.prototype.slotSettle = function (id, payout, game, roundKey, opt) {
    payout = Math.max(0, Math.floor(payout || 0));
    opt = opt || {};
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts", "txns", "log", "settlements", "settlementsArchive", "settlementSeals", "winEvents", "txnsArchive", "txnSeals", "sealManifest", "sealSegments"], "readwrite");
      var acc = tx.objectStore("accounts"), txns = tx.objectStore("txns"), log = tx.objectStore("log");
      var settlements = tx.objectStore("settlements"), setArch = tx.objectStore("settlementsArchive");
      var setSeals = tx.objectStore("settlementSeals");
      var winEvents = tx.objectStore("winEvents"), txArch = tx.objectStore("txnsArchive");
      var txnSeals = tx.objectStore("txnSeals"), manSt = tx.objectStore("sealManifest");
      manSt.__segSt = tx.objectStore("sealSegments");
      nextSeq(acc, tx);
      var result = null, claimRec = null;
      tx.oncomplete = function () {
        if (result) {
          if (tx._seq != null) result.seq = tx._seq;
          if (claimRec) result.claimRec = claimRec;   /* P2（R13）：增量镜像用 */
        }
        resolve(result);
      };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("slotSettle failed")); };
      var skey = roundKey ? (game + "|" + roundKey) : null;
      acc.get("credits").onsuccess = function (e) {
        var bal = Math.max(0, Math.floor(e.target.result || 0));
        /* P1-C（R7）：奖池世代读取——派发资格与派发后世代递增都要用它 */
        acc.get("jpepoch").onsuccess = function (pe0) {
        var ep0 = Math.max(0, Math.floor(pe0.target.result || 0));
        /* P1-A（R8）：派发认领统一校验——①调用方观察的 expectedEpoch 必须等于当前世代
           （修复「池底值 == 重置值」时仅比金额可重复认领的漏洞）；②注金交易所属世代
           必须等于当前世代（池被重新开始后旧注的派发资格失效）；③派发金额 = 当前池值。 */
        function claimCheck(jp0, txEpoch, hasTxn) {
          if (!(opt.jpPay > 0)) return null;
          /* P1（R10）：认领必须显式携带 expectedEpoch（fail-closed）——免费转无注金
             没有交易世代可依赖，缺省放行会让旧版存档绕过世代保护。 */
          if (opt.expectedEpoch == null) return "epoch_stale";
          if (ep0 !== Math.floor(opt.expectedEpoch)) return "epoch_stale";
          /* P1（R10）：有注金交易必须带**合法且等于当前世代**的 jpepoch；
             缺失世代字段的旧交易可正常退款，但禁止用它认领新世代奖池。 */
          if (hasTxn && !(txEpoch != null && txEpoch === ep0)) return "epoch_stale";
          if (!hasTxn && txEpoch != null && txEpoch !== ep0) return "epoch_stale";
          if (Math.floor(opt.jpPay) !== jp0) return "epoch_stale";
          return null;
        }
        function doSettle() {
          acc.get("jackpot").onsuccess = function (je) {
            var jp0 = (je.target.result === undefined) ? 0 : Math.max(0, Math.floor(je.target.result));
            var _ck = claimCheck(jp0, null, false);   /* 免费转：无注金交易，仅靠 expectedEpoch */
            if (_ck) { result = { ok: false, already: _ck, balance: bal, jackpot: jp0 }; return; }
            var jp1 = (opt.jackpotTarget != null) ? Math.max(0, Math.floor(opt.jackpotTarget)) : jp0;
            if (opt.jpPay > 0) jp1 = Math.max(0, Math.floor(opt.jpBase || 0));   /* 整池派发 → 重置池底 */
            var after = bal + payout, now = Date.now();
            acc.put(after, "credits");
            if (jp1 !== jp0) acc.put(jp1, "jackpot");
            if (opt.jpPay > 0) acc.put(ep0 + 1, "jpepoch");                      /* 世代推进 */
            if (skey) settlements.put({ total: payout, t: now, jpPay: Math.floor(opt.jpPay || 0) }, skey);
            if (skey && opt.claimTok != null) markClaimDone();
            log.add({ id: id || uid(), game: game, type: "SETTLE", amount: payout, before: bal, after: after, status: "SETTLED", t: now, round: roundKey || null });
            /* P1（R9）：返回**实际**世代——未认领奖池（jpPay=0）不推进，页面据此同步
               bonus.epoch，杜绝普通免费转结算把世代虚增导致后续认领被误拒。 */
            result = { ok: true, balance: after, jackpot: jp1, jpepoch: (opt.jpPay > 0) ? ep0 + 1 : ep0,
                       skey: skey, settlement: skey ? { total: payout, t: now, jpPay: Math.floor(opt.jpPay || 0) } : undefined };
          };
        }
        function afterNoKey() {
          if (!id) { doSettle(); return; }   /* P1-3：免费转无注金流水（id 为空）——只做派彩+奖池 */
          txns.get(id).onsuccess = function (e2) {
            var t = e2.target.result;
            if (!t) {
              txnGet(txns, txArch, txnSeals, id, game, manSt, function (a, arch) {
                if (!a) { result = { ok: false, already: "missing", balance: bal }; return; }
                if (a.unavailable) { result = { ok: false, already: "unavailable", error: "seal_index_unavailable", balance: bal }; return; }
                if (game && a.game && a.game !== game) { result = { ok: false, already: "wrong_game", balance: bal }; return; }
                result = { ok: false, already: String(a.status || "").toLowerCase(), balance: bal, archived: true, possible: (a.possible === true) || undefined };
              });
              return;
            }
            if (game && t.game !== game) { result = { ok: false, already: "wrong_game", balance: bal }; return; }
            if (t.status !== "PENDING") { result = { ok: false, already: String(t.status || "").toLowerCase(), balance: bal }; return; }
            var now = Date.now();
            /* P1-C（R7）修复：先读池做派发校验，**校验通过才改交易状态**——
               否则 epoch_stale 拒绝会把交易置成 SETTLED 而派彩没入账（资金丢失）。 */
            acc.get("jackpot").onsuccess = function (je) {
              var jp0 = (je.target.result === undefined) ? 0 : Math.max(0, Math.floor(je.target.result));
              /* P1-A（R8）：有注金流水分支同口径 + 校验交易所属世代 */
              var _ck = claimCheck(jp0, t.jpepoch, true);   /* 有注金交易：世代必须合法且等于当前 */
              if (_ck) { result = { ok: false, already: _ck, balance: bal, jackpot: jp0 }; return; }
              t.status = "SETTLED"; t.payout = payout; t.closedAt = now;
              txns.put(t);
              var jp1 = (opt.jackpotTarget != null) ? Math.max(0, Math.floor(opt.jackpotTarget)) : jp0;
              if (opt.jpPay > 0) jp1 = Math.max(0, Math.floor(opt.jpBase || 0));
              var after = bal + payout;
              acc.put(after, "credits");
              if (jp1 !== jp0) acc.put(jp1, "jackpot");
              if (opt.jpPay > 0) acc.put(ep0 + 1, "jpepoch");
              if (skey) settlements.put({ total: payout, t: now, jpPay: Math.floor(opt.jpPay || 0) }, skey);
              if (skey && opt.claimTok != null) markClaimDone();
              log.add({ id: id, game: t.game, type: "SETTLE", amount: payout, before: bal, after: after, status: "SETTLED", t: now, round: roundKey || null });
              /* P2（R18/R19）：付费注单正派彩同事务登记待统计事件（仅老虎机；免费转由 pending 路径处理） */
              if (payout > 0 && t.game === "slot") winEvents.put({ id: id, game: t.game, amount: payout, t: now });
              result = { ok: true, balance: after, jackpot: jp1, jpepoch: (opt.jpPay > 0) ? ep0 + 1 : ep0,   /* P1/R9：返回实际世代 */
                         skey: skey, settlement: skey ? { total: payout, t: now, jpPay: Math.floor(opt.jpPay || 0) } : undefined,
                         txnId: id };
            };
          };
        }
        /* P1（R12）：免费转结算必须持有有效认领令牌（opt.claimTok）——同事务校验
           并标记 done：过期持有者（被别的页接管）tok 已失效 → claim_lost 拒绝。 */
        function claimGate() {
          /* P1（R13）：免费转结算键（无注金 id + 有 roundKey）必须持有效令牌——fail-closed。
             无令牌时：该序号已被某页认领 → claim_lost；无人认领 → claim_required。
             普通注金交易（id 非空）/ 调试调用（无 roundKey）走原路径。 */
          if (opt.claimTok == null) {
            if (!id && roundKey) {
              var ck0 = "bonus|" + roundKey;
              settleGet(settlements, setArch, setSeals, ck0, manSt, function (c0) {
                if (c0 && c0.unavailable) { result = { ok: false, already: "unavailable", error: "seal_index_unavailable", balance: bal }; return; }
                result = { ok: false,
                           already: (c0 && c0.type === "bonus_claim" && !c0.done) ? "claim_lost" : "claim_required",
                           balance: bal };
              });
              return;
            }
            afterNoKey(); return;
          }
          var ckey = "bonus|" + roundKey;
          settleGet(settlements, setArch, setSeals, ckey, manSt, function (cur) {
            if (cur && cur.unavailable) { result = { ok: false, already: "unavailable", error: "seal_index_unavailable", balance: bal }; return; }
            if (!cur || cur.type !== "bonus_claim" || cur.tok !== opt.claimTok ||
                (opt.claimTab && cur.tab !== opt.claimTab)) {
              result = { ok: false, already: "claim_lost", balance: bal }; return;
            }
            /* 通过：结算成功后同事务置 done（见 markDone 调用） */
            afterNoKey();
          });
        }
        function markClaimDone() {
          if (opt.claimTok == null) return;
          var ckey = "bonus|" + roundKey;
          settlements.get(ckey).onsuccess = function (ce) {
            var cur = ce.target.result;
            if (cur && cur.type === "bonus_claim" && cur.tok === opt.claimTok) {
              cur.done = true;
              settlements.put(cur, ckey);
              claimRec = { key: ckey, val: cur };   /* P2（R13）：供增量镜像写回 legacy 单键 */
            }
          };
        }
        if (skey) {
          settleGet(settlements, setArch, setSeals, skey, manSt, function (sv) {
            if (sv && sv.unavailable) {
              result = { ok: false, already: "unavailable", error: "seal_index_unavailable", balance: bal };
              return;
            }
            if (sv) {
              /* 已结算：仍须确认本次结算属于有效认领（令牌校验），否则拒绝冒领 */
              if (opt.claimTok != null) {
                var ckey = "bonus|" + roundKey;
                settleGet(settlements, setArch, setSeals, ckey, manSt, function (cur) {
                  if (cur && cur.unavailable) { result = { ok: false, already: "unavailable", error: "seal_index_unavailable", balance: bal }; return; }
                  if (!cur || cur.tok !== opt.claimTok || (opt.claimTab && cur.tab !== opt.claimTab)) {
                    result = { ok: false, already: "claim_lost", balance: bal }; return;
                  }
                  result = { ok: false, already: "settled", balance: bal, settlement: sv };
                });
              } else {
                result = { ok: false, already: "settled", balance: bal, settlement: sv };
              }
              return;
            }
            claimGate();
          });
        } else { afterNoKey(); }
        };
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

  /* P2-D（R7）：条件写（CAS）——单 readwrite 事务内读当前版本并比较，
     仅当 doc.rev 更大才覆盖。多标签页并发时旧快照无法覆盖新快照；
     低版本墓碑也不能删高版本快照（审计指出的「版本号单调≠写入最新」窗口）。 */
  Store.prototype.saveRoundCas = function (game, doc) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["rounds"], "readwrite");
      var store = tx.objectStore("rounds");
      var result = null;
      tx.oncomplete = function () { resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("saveRoundCas failed")); };
      function revOf(d) {
        if (!d) return 0;
        if (typeof d.rev === "number" && d.rev > 0) return d.rev;
        return (d.t || 0) * 1000;
      }
      store.get(game).onsuccess = function (e) {
        var cur = e.target.result && e.target.result.doc;
        if (cur && revOf(doc) <= revOf(cur)) {
          result = { written: false, stale: true, curRev: revOf(cur) };
          return;
        }
        store.put({ doc: doc, t: (doc && doc.t) || Date.now() }, game);
        result = { written: true, stale: false };
      };
    });
  };

  /* 读牌局存档 → {doc, t} | null */
  Store.prototype.loadRound = function (game) {    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["rounds"], "readonly");
      var req = tx.objectStore("rounds").get(game);
      req.onsuccess = function () { resolve(req.result || null); };
      req.onerror = function () { reject(req.error || new Error("loadRound error")); };
    });
  };

  /* P2-5（R6）：全局原子单调版本号——存在 accounts.rev 计数器。
     多标签页并发保存/清除时，各自在同源 IDB 上原子自增，得到全局严格单调的版本，
     杜绝「两页同一毫秒各自生成相同 rev、merge 无法定序」。 */
  Store.prototype.nextRev = function () {
    var self = this;
    return new Promise(function (resolve, reject) {
      var tx = self.db.transaction(["accounts"], "readwrite");
      var acc = tx.objectStore("accounts");
      var result = null;
      tx.oncomplete = function () { resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error("nextRev failed")); };
      acc.get("rev").onsuccess = function (e) {
        var cur = Math.max(0, Math.floor(e.target.result || 0));
        var nxt = Math.max(cur + 1, Date.now() * 1000);   /* 与本地 rev 同量级，兼容旧档 t*1000 */
        acc.put(nxt, "rev");
        result = nxt;
      };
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
      var tx = self.db.transaction(["accounts", "txns", "log", "rounds", "settlements", "settlementsArchive", "settlementSeals", "winEvents", "logArchive", "txnsArchive", "txnSeals", "winMarks", "sealSegments", "sealManifest"], "readwrite");
      tx.objectStore("accounts").clear();
      tx.objectStore("txns").clear();
      tx.objectStore("log").clear();
      tx.objectStore("rounds").clear();
      tx.objectStore("settlements").clear();
      tx.objectStore("settlementsArchive").clear();
      tx.objectStore("settlementSeals").clear();
      tx.objectStore("winEvents").clear();
      tx.objectStore("logArchive").clear();
      tx.objectStore("txnsArchive").clear();
      tx.objectStore("txnSeals").clear();
      tx.objectStore("winMarks").clear();
      tx.objectStore("sealSegments").clear();
      tx.objectStore("sealManifest").clear();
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
        _openPromise = openDb().then(function (db) { return new Store(db); }).catch(function (e) {
          _openPromise = null;   /* P1（R20）：失败（含升级阻塞）不得永久缓存，旧页关闭后可重试 */
          throw e;
        });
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
