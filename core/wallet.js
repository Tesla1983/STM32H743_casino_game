/* =====================================================================
 *  casino core — Wallet：统一钱包交易流水（原子账本版）
 * ---------------------------------------------------------------------
 *  里程碑「钱包原子事务」（docs/PLAN_IDB_ATOMIC_WALLET.md）：
 *    - 权威账本迁到 IndexedDB（core/idb_store.js）：一次下注/结算/退款
 *      的余额变动 + 流水写入在同一事务内原子提交；IDB 对同一 store 的
 *      readwrite 事务跨标签页串行化，天然互斥、天然幂等。
 *    - localStorage（slot_credits / slot_wallet_journal）降级为同步镜像：
 *      每次事务提交成功后回写，供游戏同步读、storage 事件跨页同步。
 *    - IndexedDB 不可用（Node 单测 / 隐私模式）回退 legacy：单键原子写 +
 *      短租约锁（拿不到锁 fail-closed 拒绝操作），并明确降级警告——
 *      不宣称与 IDB 等价的跨页面原子性。
 *
 *  API 全部异步（返回 Promise）：
 *    bet(amount)            → txn|null        下注扣款
 *    stake(amount)          → txn|null        起注登记（不动余额，21 点）
 *    settle(tx|id, payout)  → balance         结算（幂等；持久化失败 reject）
 *    settleTx(tx, payout)   → {ok,already,balance,txnId,settlement}
 *    settleById(id, payout) → balance
 *    refund(tx|id)          → balance         退款（幂等；持久化失败 reject）
 *    refundTx(tx)           → {ok,already,balance,txnId}
 *    refundById(id)         → balance
 *    closeRound(ids,total,roundKey) → balance 整局收口（整局幂等；持久化失败 reject）
 *    closeRoundTx(...)      → {ok,already,balance,closedIds,skey,settlement}
 *    adjustOnce(id,amt,type)→ balance         幂等调整（持久化失败 reject）
 *    adjustOnceTx(...)      → {ok,already,balance,skey,settlement}
 *    adjust(delta,type)     → balance         直接调整（持久化/锁失败 reject）
 *    adjustTx(delta,type)   → {ok,already,balance}
 *    setTo(target,type)     → balance         直接设定（持久化/锁失败 reject）
 *    setToTx(target,type)   → {ok,already,balance}
 *    recoverTx(opts)        → {ok,already,count,balance,jackpot?,jpepoch?}
 *    listWinEvents(limit)   → [{id,game,amount,t}]  待统计队列（仅 slot）
 *    ackWinEvent(id)        → bool            统计完成后标记已处理
 *    recover(opts)          → count           只退「本游戏 + 已过租约」的 PENDING
 *    byId(id)               → entry|null
 *    balance()              → number          同步读镜像（await 本实例方法后已刷新）
 *    ready                  → Promise<bool>   打开 IDB + 从 IDB 重建镜像
 *
 *  recover(opts)：opt.game 只处理归属该游戏的条目（**必须传**，防跨游戏
 *  误退款）；opt.minAgeMs 条目年龄小于该值视为可能正在别的标签页进行中；
 *  opt.skipIds 交给页面手级恢复逻辑处理。（旧无参调用按全量处理，兼容）
 * ===================================================================== */
window.CasinoCore = window.CasinoCore || {};
(function () {
  "use strict";

  var JKEY = "slot_wallet_journal";
  var JCAP = 200;
  var SEQ_KEY = "slot_wallet_seq";
  var STATE_KEY = "slot_wallet_state";   /* legacy 单键原子状态 {v:2, credits, card, journal} */
  var LEGACY_LOCK = "casino_wallet_legacy";   /* P1（R18）：legacy 资金操作跨页互斥（Web Locks） */
  /* P1（R15）：幂等记录 / 在途交易改为**每条独立键**——跨标签页各写各的互不覆盖，
     不再依赖单个大 JSON 的读改写（并发下会丢条目）；单键状态保留作兼容镜像。 */
  var SKEY_P = "slot_settle_";
  /* P2（R25）：历史结算幂等记录归档键（前缀与 SKEY_P 不重叠，避免被热键扫描误删）；
     热键/STATE_KEY 只保留最近 SETTLE_HOT_MAX 条，更早的迁入归档键，幂等证据永不删除。 */
  var ARCKEY_P = "slot_arcsettle_";
  var SETTLE_HOT_MAX = 200;
  /* P2（R26）：legacy 结算归档容量——冷归档键上限；超出后最老记录压成封存指纹
     （slot_settleseal_<n> 分块，只存哈希+极简元数据），幂等证据永续、存储体积可控。 */
  var SETTLE_ARCHIVE_CAP = 300;
  var SEALKEY_P = "slot_settleseal_";
  var SEAL_CHUNK_MAX = 300;

  /* R35.3：降级镜像有效性标记（持久化生命周期）——恢复时 Legacy 镜像重建未完成前，
     绝不允许 Legacy 把与恢复快照不一致的旧镜像当有效账本使用。
     生命周期：恢复入口写 "rebuilding" → 全部分层重建成功读回验证 → 终写 "ready"；
     任一层写入失败 → 保持 "rebuilding"（fail-closed）。legacy 引导（_legacyEnsure）
     读到 rebuilding/invalid 即置 _mirrorBlocked：资金变更 fail-closed、幂等证据查询
     一律拒绝（防幽灵幂等），余额只读保留。键缺失 = 旧版本钱包/正常降级 → 视为有效
     （向后兼容，不阻断既有降级场景）。 */
  var MIRRORVALID_KEY = "slot_mirrorvalid";
  var _mvSeq = 0;   /* 进程内单调代次：避免同毫秒多次写标记产生相同原文 */
  function _mvWrite(state) {
    try {
      var v = JSON.stringify({ v: 1, s: state, t: Date.now(), g: ++_mvSeq });
      localStorage.setItem(MIRRORVALID_KEY, v);
      return localStorage.getItem(MIRRORVALID_KEY) === v;
    } catch (eMV) { return false; }
  }
  /* 读取标记状态（R35.5-3 strict fail-closed）：
     · raw===null（键不存在）= absent → 旧版本钱包兼容放行；
     · 解析失败 / v!==1 / s 非三态之一 / 结构异常 = invalid → 阻断资金与幂等；
     · 只有 v:1 且 s∈{ready,rebuilding,invalid} 的可信标记才按状态返回。 */
  function _mvRead() {
    var raw = null;
    try { raw = localStorage.getItem(MIRRORVALID_KEY); } catch (eMV2) { return "invalid"; }
    if (raw === null) return "absent";
    if (typeof raw !== "string") return "invalid";
    var m = null;
    try { m = JSON.parse(raw); } catch (eMV3) { return "invalid"; }
    if (!m || typeof m !== "object" || Array.isArray(m) || m.v !== 1) return "invalid";
    return (m.s === "ready" || m.s === "rebuilding" || m.s === "invalid") ? m.s : "invalid";
  }

  /* P2（R26）：结算键 128-bit 确定性指纹（与 idb_store.js 保持一致） */
  function _settleHash(s) {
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
  function _sealChunkKeys() {
    return _lsKeys(SEALKEY_P).sort(function (a, b) {
      return (+a.slice(SEALKEY_P.length) || 0) - (+b.slice(SEALKEY_P.length) || 0);
    });
  }
  function _sealGet(hash) {
    var ks = _sealChunkKeys();
    for (var i = 0; i < ks.length; i++) {
      try {
        var m = JSON.parse(localStorage.getItem(ks[i]));
        if (m && m[hash]) return m[hash];
      } catch (e) {}
    }
    /* P1（R28/R29）：本地未命中 → 查外置段台账逐段布隆（三态：hit → archived fail-closed；
       unavailable → 不可读/损坏，绝不当作未找到；miss → 确定未外置） */
    var off83 = _sealOffState("settle", hash);
    if (off83 === "hit") return { archived: true, possible: true, sealed: true, t: 0, total: null };
    if (off83 === "unavailable") return { unavailable: true, sealed: false, t: 0, total: null };
    return null;
  }
  /* P2（R26）：终态交易封存——冷流水表被滚动挤出时压成幂等指纹（哈希 → status/game/amount），
     旧交易重放仍识别为已终结，不因容量治理退化为 missing。 */
  var TSEALKEY_P = "slot_txnseal_";
  var TSEAL_CHUNK_MAX = 300;
  function _txnSealChunkKeys() {
    return _lsKeys(TSEALKEY_P).sort(function (a, b) {
      return (+a.slice(TSEALKEY_P.length) || 0) - (+b.slice(TSEALKEY_P.length) || 0);
    });
  }
  function _txnSealGet(hash) {
    var ks = _txnSealChunkKeys();
    for (var i = 0; i < ks.length; i++) {
      try {
        var m = JSON.parse(localStorage.getItem(ks[i]));
        if (m && m[hash]) return m[hash];
      } catch (e) {}
    }
    /* P1（R28/R29）：本地未命中 → 外置段台账三态（archived / unavailable / miss） */
    var offTxn = _sealOffState("txn", hash);
    if (offTxn === "hit") {
      return { archived: true, possible: true, sealed: true, status: "ARCHIVED", game: null, amount: 0, t: 0 };
    }
    if (offTxn === "unavailable") {
      return { unavailable: true, sealed: false, status: "UNAVAILABLE", game: null, amount: 0, t: 0 };
    }
    return null;
  }
  /* P1（R27）：分块初始化 + 写入前容量检查（单块严格有界，满则先切新块）
     P1（R28）：分块序号 = 段序号-1，分配必须尊重台账 nextSeq（外置段不复用序号）且已封段不可追加 */
  function _sealChunkState(prefix, keys, chunkMax) {
    chunkMax = Math.max(1, Math.floor(chunkMax != null ? +chunkMax : 1));
    var kind = (prefix === SEALKEY_P) ? "settle" : "txn";
    var curKey = null, curMap = null, lastIdx = -1;
    for (var i = 0; i < keys.length; i++) {
      var n = +keys[i].slice(prefix.length) || 0;
      if (n > lastIdx) lastIdx = n;
    }
    var minIdx = _sealNextChunkIdx(kind);
    if (lastIdx < minIdx - 1) lastIdx = minIdx - 1;
    if (keys.length) {
      curKey = keys[keys.length - 1];
      try { curMap = JSON.parse(localStorage.getItem(curKey)); } catch (e) { curMap = null; }
      if (!curMap || typeof curMap !== "object") { curKey = null; curMap = null; }
      else if (_sealTailFrozen(kind, lastIdx)) { curKey = null; curMap = null; }   /* 已封段 immutable */
    }
    if (!curKey) { curKey = prefix + Math.max(lastIdx + 1, minIdx); curMap = {}; }
    return { prefix: prefix, kind: kind, chunkMax: chunkMax, curKey: curKey, curMap: curMap,
             lastIdx: lastIdx, minIdx: minIdx };
  }
  function _sealChunkRoll(st) {
    var idx = +st.curKey.slice(st.prefix.length) || 0;
    var next = (idx > st.lastIdx ? idx : st.lastIdx) + 1;
    var minIdx = (st.minIdx != null) ? st.minIdx : 0;
    if (next < minIdx) next = minIdx;
    st.curKey = st.prefix + next;
    st.lastIdx = next;
    st.curMap = {};
  }
  function _txnSealAdd(entries, chunkMax) {
    if (!entries || !entries.length) return { ok: true, added: 0 };
    chunkMax = Math.max(1, Math.floor(chunkMax != null ? +chunkMax : TSEAL_CHUNK_MAX));
    var ks = _txnSealChunkKeys();
    var st = _sealChunkState(TSEALKEY_P, ks, chunkMax);
    var writes = {}, order = [], oldVals = {};
    var added = 0;
    for (var e = 0; e < entries.length; e++) {
      var t = entries[e];
      if (!t || !t.id) continue;
      var h = _settleHash(t.id);
      if (!st.curMap[h]) {
        /* P2（R27）：写入前检查容量——当前分块已满先切新块，绝不先加后判导致溢出 */
        if (Object.keys(st.curMap).length >= st.chunkMax) _sealChunkRoll(st);
        st.curMap[h] = { status: String(t.status || "").toUpperCase(), game: t.game || null,
                         amount: (+t.amount || 0), t: (+t.closedAt || +t.t || 0), sealed: true };
        added++;
      }
      if (!(st.curKey in writes)) {
        order.push(st.curKey);
        try { oldVals[st.curKey] = localStorage.getItem(st.curKey); } catch (eO) { oldVals[st.curKey] = null; }
      }
      writes[st.curKey] = JSON.stringify(st.curMap);
      if (Object.keys(st.curMap).length >= st.chunkMax) _sealChunkRoll(st);
    }
    /* P2（R27）：逐块写入并明确返回成功状态；任一失败回滚本次已写入分块并返回 ok:false */
    var written = [];
    for (var w = 0; w < order.length; w++) {
      var k = order[w];
      try {
        localStorage.setItem(k, writes[k]);
        if (localStorage.getItem(k) !== writes[k]) throw new Error("seal readback mismatch");
        written.push(k);
      } catch (eW) {
        if (typeof console !== "undefined" && console.warn) console.warn("[wallet] 交易封存写入失败（配额）:", eW && eW.name);
        for (var r = 0; r < written.length; r++) {
          try {
            if (oldVals[written[r]] === null) localStorage.removeItem(written[r]);
            else localStorage.setItem(written[r], oldVals[written[r]]);
          } catch (eR) {}
        }
        return { ok: false, added: 0 };
      }
    }
    /* P1（R28）：分块落盘后同步台账（段摘要/链检查点）；失败由下次同步自愈 */
    if (added) { try { _sealManSync("txn"); } catch (eMan) {} }
    return { ok: true, added: added };
  }
  function _txnSealCount() {
    var n = 0;
    _txnSealChunkKeys().forEach(function (k) {
      try {
        var m = JSON.parse(localStorage.getItem(k));
        if (m && typeof m === "object") n += Object.keys(m).length;
      } catch (e) {}
    });
    return n;
  }

  /* ================= P1（R28/R29）：封存段协议 v1 —— legacy 适配层 =================
   * 分块 slot_txnseal_<n>/slot_settleseal_<n> 即段载荷（seq = n+1）；
   * 台账 slot_sealman_<kind> 记录每段摘要/链检查点/外置状态，是外置索引的唯一权威：
   *   R29 起不再写 slot_lsealoff_<kind> 并集布隆镜像（并集饱和 + 双写不一致），
   *   查询直接读台账并逐段做三态判定（hit / miss / unavailable）。 */
  var SEALMAN_P = "slot_sealman_";
  function _SS() {
    return (typeof window !== "undefined" && window.CasinoCore && window.CasinoCore.SealSegments) || null;
  }
  /* ================= R31：封存段包「真实性认证」（Ed25519）——legacy 适配层 =================
   * 完整性（hash128）任何人都能重算；真实性必须靠签名。设备密钥（seed）与信任锚（固定对端公钥）
   * 存于本机 localStorage：密钥缺失时按需生成（无 CSPRNG 则拒绝，绝不退回弱随机）；记录损坏时
   * fail-closed（不静默换新密钥，否则旧包会莫名变 untrusted 且掩盖篡改）。 */
  var SEALAUTH_KEY = "slot_sealauth_key";
  var SEALAUTH_TRUST = "slot_sealauth_trust";
  function _SA() {
    return (typeof window !== "undefined" && window.CasinoCore && window.CasinoCore.SealAuth) || null;
  }
  function _legacySealKeyRead() {
    var SA = _SA();
    if (!SA) return { ok: false, error: "auth_unavailable" };
    var raw = null;
    try { raw = localStorage.getItem(SEALAUTH_KEY); } catch (e) { return { ok: false, error: "key_read_failed" }; }
    if (raw == null) return { ok: true, exists: false, key: null };
    var o = null;
    try { o = JSON.parse(raw); } catch (e2) { o = null; }
    if (!o || typeof o !== "object" || o.v !== 1 || o.alg !== "ed25519" ||
        typeof o.seed !== "string" || o.seed.length !== 64 || typeof o.pub !== "string" ||
        SA.pubOf(o.seed) !== o.pub) {
      return { ok: false, error: "bad_key_record" };
    }
    return { ok: true, exists: true, key: { seed: o.seed, pub: o.pub, keyId: SA.keyIdOf(o.pub), createdAt: o.createdAt || 0 } };
  }
  function _legacySealEnsureKey() {
    var SA = _SA();
    if (!SA) return { ok: false, error: "auth_unavailable" };
    var r = _legacySealKeyRead();
    if (!r.ok) return r;
    if (r.exists) return r;
    var seed = SA.randomSeedHex();
    if (!seed) return { ok: false, error: "no_csprng" };
    var pub = SA.pubOf(seed);
    if (!pub) return { ok: false, error: "bad_seed" };
    var rec = { v: 1, alg: "ed25519", seed: seed, pub: pub, createdAt: Date.now() };
    var raw = JSON.stringify(rec);
    try {
      localStorage.setItem(SEALAUTH_KEY, raw);
      if (localStorage.getItem(SEALAUTH_KEY) !== raw) throw new Error("readback");
    } catch (eW) { return { ok: false, error: "key_write_failed" }; }
    return { ok: true, exists: true, key: { seed: seed, pub: pub, keyId: SA.keyIdOf(pub), createdAt: rec.createdAt } };
  }
  function _legacySealTrustRead() {
    var raw = null;
    try { raw = localStorage.getItem(SEALAUTH_TRUST); } catch (e) { return []; }
    if (raw == null) return [];
    var a = null;
    try { a = JSON.parse(raw); } catch (e2) { a = null; }
    return Array.isArray(a) ? a.filter(function (x) { return typeof x === "string" && x.length === 64; }) : [];
  }
  /* 导入/外置的真实性判定：未签名 / 验签失败 / 未固定公钥一律拒绝（仅 opts 可显式放宽） */
  function _legacySealAuthDecision(bundle, opts) {
    var SA = _SA();
    if (!SA) return { ok: false, error: "auth_unavailable" };
    var a = bundle && bundle.auth;
    if (a == null) {
      if (opts && opts.allowUnsigned === true) return { ok: true, auth: "unsigned" };
      return { ok: false, error: "unsigned_bundle" };
    }
    var v = SA.verifyAuth(bundle);
    if (!v.ok) return { ok: false, error: "invalid_auth", errors: v.errors };
    var own = _legacySealKeyRead();
    var trusted = (own.ok && own.exists && own.key.pub === a.pub) || (_legacySealTrustRead().indexOf(a.pub) >= 0);
    /* R33-3：过期分级——信任锚验证通过（自己的钥）的包不因 30 天过期硬拒（历史档案恢复），
       仅在结果里带 expired 警告供 UI 提示；外来钥/不可信来源保持 expired_auth fail-closed。
       exp 在签名消息里不可篡改，信任判定以验签结果为准，与包新旧无关。 */
    if (SA.authExpired(bundle) && !trusted) {
      /* 外来钥过期：无论 allowUntrusted 与否一律 fail-closed（新鲜度对不可信来源是硬门槛） */
      return { ok: false, error: "expired_auth", pub: a.pub, keyId: a.keyId, exp: a.exp };
    }
    if (trusted) return { ok: true, auth: "verified", pub: a.pub, keyId: a.keyId, expired: SA.authExpired(bundle) === true };
    if (opts && opts.allowUntrusted === true) return { ok: true, auth: "untrusted", pub: a.pub, keyId: a.keyId };
    return { ok: false, error: "untrusted_key", pub: a.pub, keyId: a.keyId };
  }
  function _normSealKind(k) { return (k === "txn" || k === "settle") ? k : null; }
  function _sealPrefixOf(kind) { return kind === "settle" ? SEALKEY_P : TSEALKEY_P; }
  function _sealChunkKeysOf(kind) { return kind === "settle" ? _sealChunkKeys() : _txnSealChunkKeys(); }
  function _sealManKey(kind) { return SEALMAN_P + kind; }
  /* P2（R30）：legacy 台账分页——段数超过一页时拆成多个页键，根键只存页索引/页摘要/链头/外置承诺，
     单键体积有界；小台账（<=SEALPAGE_SEGS）保持单体 JSON 以兼容既有数据与测试。 */
  var SEALPAGE_SEGS = 64;
  var SEALROOT_P = "slot_sealroot_";
  function _sealPageKey(kind, p) { return _sealManKey(kind) + "_p" + p; }
  function _sealRootKey(kind) { return SEALROOT_P + kind; }
  function _sealPageDigest(segs) {
    var SS = _SS();
    var parts = [];
    for (var i = 0; i < segs.length; i++) parts.push(JSON.stringify(segs[i]));
    return SS.hash128(parts.join("|"));
  }
  function _sealRootRead(kind) {
    var raw = null;
    try { raw = localStorage.getItem(_sealRootKey(kind)); } catch (eR) { return { ok: false, corrupt: true, exists: false, off: 0 }; }
    if (raw == null) return { ok: true, exists: false, corrupt: false, off: 0 };
    var o = null;
    try { o = JSON.parse(raw); } catch (e2) { o = null; }
    if (!o || typeof o !== "object" || o.v !== 1 || o.kind !== kind || !(o.off >= 0) || Math.floor(o.off) !== +o.off) {
      return { ok: false, corrupt: true, exists: true, off: 0 };
    }
    return { ok: true, exists: true, corrupt: false, off: +o.off };
  }
  /* 外置根标记：只增不减的「曾经外置」证据，防止台账键丢失被误判为「从未外置」。
     R33-1：写入必须成功且读回一致才算成功——这是调用方删除原始封存分块的必要条件。
     写失败/读回不一致返回 false（调用方不得裁剪本地数据），绝不静默吞掉存储故障。 */
  function _sealRootBump(kind, man) {
    var cur = _sealRootRead(kind);
    var off = 0, segs = (man && man.segments) || [];
    for (var i = 0; i < segs.length; i++) if (segs[i] && segs[i].state === "offloaded") off++;
    var prev = (cur.ok && cur.exists) ? cur.off : 0;
    var val = { v: 1, kind: kind, off: Math.max(prev, off), gen: (man && man.gen) || 0, t: Date.now() };
    var s;
    try { s = JSON.stringify(val); } catch (eJ) { return false; }
    try {
      localStorage.setItem(_sealRootKey(kind), s);
      /* 读回验证：写成功 ≠ 落盘可靠，读回不一致视为失败 */
      if (localStorage.getItem(_sealRootKey(kind)) !== s) return false;
    } catch (eW) { return false; }
    return true;
  }
  /* 读台账并区分「不存在（全新）/ 损坏（不可用）」——查询侧必须 fail-closed。
     P1（R30）：台账键缺失时查外置根标记——曾经外置过（off>0）或有页键残留均视为「索引丢失」→ corrupt，
     绝不当作「从未外置」；分页台账逐页校验页摘要与序号连续性。 */
  function _sealManRead(kind) {
    var SS = _SS();
    if (!SS) return { man: null, corrupt: false, raw: null };
    var raw = null;
    try { raw = localStorage.getItem(_sealManKey(kind)); } catch (eR) { return { man: null, corrupt: true, raw: null }; }
    if (raw == null) {
      var mk = _sealRootRead(kind);
      if (mk.corrupt) return { man: null, corrupt: true, raw: null, lost: true };
      if (mk.exists && mk.off > 0) return { man: null, corrupt: true, raw: null, lost: true };
      /* 台账缺失但存在遗留页键 → 同样视为异常（索引不完整） */
      try {
        if (_lsKeys(_sealManKey(kind) + "_p").length) return { man: null, corrupt: true, raw: null, lost: true };
      } catch (eK) {}
      return { man: null, corrupt: false, raw: null };
    }
    var man = null;
    try { man = JSON.parse(raw); } catch (e2) { man = null; }
    if (!man || typeof man !== "object" || man.proto !== SS.PROTO || man.v !== SS.V || man.kind !== kind) {
      return { man: null, corrupt: true, raw: raw };
    }
    if (man.paged) {
      var pages = Array.isArray(man.pages) ? man.pages : null;
      if (!pages || !(man.segCount >= 0)) return { man: null, corrupt: true, raw: raw };
      var segs = [];
      for (var pi = 0; pi < pages.length; pi++) {
        var pg = pages[pi] || {};
        if (+pg.p !== pi) return { man: null, corrupt: true, raw: raw };
        var praw = null;
        try { praw = localStorage.getItem(_sealPageKey(kind, pg.p)); } catch (eP) { praw = null; }
        if (praw == null) return { man: null, corrupt: true, raw: raw };
        var po = null;
        try { po = JSON.parse(praw); } catch (e3) { po = null; }
        if (!po || typeof po !== "object" || +po.p !== pi || !Array.isArray(po.segs) || po.segs.length !== +pg.n) {
          return { man: null, corrupt: true, raw: raw };
        }
        if (_sealPageDigest(po.segs) !== pg.d) return { man: null, corrupt: true, raw: raw };
        for (var si = 0; si < po.segs.length; si++) {
          if (+po.segs[si].seq !== (+pg.from) + si) return { man: null, corrupt: true, raw: raw };
          segs.push(po.segs[si]);
        }
      }
      if (segs.length !== +man.segCount) return { man: null, corrupt: true, raw: raw };
      man.segments = segs;
      delete man.pages; delete man.paged; delete man.segCount;
    } else if (!Array.isArray(man.segments)) {
      return { man: null, corrupt: true, raw: raw };
    }
    return { man: man, corrupt: false, raw: raw };
  }
  /* 外置段三态查询："hit" | "miss" | "unavailable"（R29：逐段布隆，禁止并集饱和判定） */
  function _sealOffState(kind, hash) {
    var SS = _SS();
    if (!SS) return "unavailable";
    var r = _sealManRead(kind);
    if (r.corrupt) return "unavailable";
    if (!r.man) return "miss";
    var hit = SS.offloadedHit(r.man, hash);
    return (hit && hit.state) ? hit.state : "unavailable";
  }
  function _sealManLoad(kind) {
    var SS = _SS();
    if (!SS) return null;
    var r = _sealManRead(kind);
    var man = r.man;
    if (!man) {
      man = SS.newManifest(kind, kind === "settle" ? SEAL_CHUNK_MAX : TSEAL_CHUNK_MAX);
      /* P1（R29）：台账损坏时备份原始内容并标记 degraded——自愈重建只覆盖本地分块，
         外置段的幂等证据无法凭空恢复，因此查询保持 unavailable（fail-closed）直到人工处置。 */
      if (r.corrupt) {
        man.degraded = true; man.degradedAt = Date.now();
        try {
          if (r.raw != null && localStorage.getItem(_sealManKey(kind) + "_bak") == null)
            localStorage.setItem(_sealManKey(kind) + "_bak", r.raw);
        } catch (eB) {}
      }
    }
    if (man.cap == null) man.cap = (kind === "settle" ? SEAL_CHUNK_MAX : TSEAL_CHUNK_MAX);
    if (man.nextSeq == null) man.nextSeq = 1;
    if (!man.headChain) man.headChain = SS.genesis(kind);
    man.gen = Math.max(0, Math.floor(+man.gen || 0));
    return man;
  }
  /* 保存台账：小台账单体键；大台账分页（每页 SEALPAGE_SEGS 段，页带摘要，根带页索引）。
     任一写/读回失败 → 回滚本次已写键（含页键）并返回 false，调用方据此不裁剪本地分块。 */
  function _sealManSave(kind, man) {
    var SS = _SS();
    if (!SS) return false;
    var backups = [], seen = {};
    function bak(k) {
      if (seen[k]) return;
      seen[k] = 1;
      var v = null;
      try { v = localStorage.getItem(k); } catch (eG) { v = null; }
      backups.push({ k: k, v: v });
    }
    function rollback() {
      for (var b = backups.length - 1; b >= 0; b--) {
        try {
          if (backups[b].v === null) localStorage.removeItem(backups[b].k);
          else localStorage.setItem(backups[b].k, backups[b].v);
        } catch (eR) {}
      }
    }
    var monoKey = _sealManKey(kind);
    try {
      var segs = Array.isArray(man.segments) ? man.segments : [];
      if (segs.length <= SEALPAGE_SEGS) {
        var out = {};
        for (var k in man) {
          if (!Object.prototype.hasOwnProperty.call(man, k)) continue;
          if (k === "segments" || k === "paged" || k === "pages" || k === "segCount") continue;
          out[k] = man[k];
        }
        out.segments = segs;
        var s = JSON.stringify(out);
        bak(monoKey);
        localStorage.setItem(monoKey, s);
        if (localStorage.getItem(monoKey) !== s) throw new Error("manifest readback mismatch");
        /* R33-1：Root Marker 写失败/读回不一致 → 回滚（含 Root Marker 自身），调用方不得裁剪原始分块 */
        bak(_sealRootKey(kind));
        if (!_sealRootBump(kind, man)) throw new Error("root marker write failed");
        var pks = _lsKeys(_sealManKey(kind) + "_p");
        for (var i = 0; i < pks.length; i++) { try { localStorage.removeItem(pks[i]); } catch (eD) {} }
        return true;
      }
      var pagesMeta = [], pageKeys = {};
      for (var p = 0; p * SEALPAGE_SEGS < segs.length; p++) {
        var chunk = segs.slice(p * SEALPAGE_SEGS, (p + 1) * SEALPAGE_SEGS);
        var pk = _sealPageKey(kind, p);
        pageKeys[pk] = 1;
        var body = JSON.stringify({ p: p, segs: chunk });
        bak(pk);
        localStorage.setItem(pk, body);
        if (localStorage.getItem(pk) !== body) throw new Error("page readback mismatch");
        pagesMeta.push({ p: p, from: +chunk[0].seq, to: +chunk[chunk.length - 1].seq, n: chunk.length, d: _sealPageDigest(chunk) });
      }
      var root = {};
      for (var k2 in man) {
        if (!Object.prototype.hasOwnProperty.call(man, k2)) continue;
        if (k2 === "segments" || k2 === "paged" || k2 === "pages" || k2 === "segCount") continue;
        root[k2] = man[k2];
      }
      root.paged = 2; root.segCount = segs.length; root.pages = pagesMeta;
      var rs = JSON.stringify(root);
      bak(monoKey);
      localStorage.setItem(monoKey, rs);
      if (localStorage.getItem(monoKey) !== rs) throw new Error("root readback mismatch");
      /* R33-1：分页台账同样以 Root Marker 成功为前提（失败连 Root Marker 一起回滚） */
      bak(_sealRootKey(kind));
      if (!_sealRootBump(kind, man)) throw new Error("root marker write failed");
      var pks2 = _lsKeys(_sealManKey(kind) + "_p");
      for (var j = 0; j < pks2.length; j++) {
        if (!pageKeys[pks2[j]]) { try { localStorage.removeItem(pks2[j]); } catch (eD2) {} }
      }
      return true;
    } catch (e) {
      rollback();
      return false;
    }
  }
  function _sealNextChunkIdx(kind) {
    var SS = _SS();
    if (!SS) return 0;
    var man = _sealManLoad(kind);
    return Math.max(0, (man && man.nextSeq ? +man.nextSeq : 1) - 1);
  }
  function _sealTailFrozen(kind, lastIdx) {
    var SS = _SS();
    if (!SS) return false;
    var e = SS.findSeg(_sealManLoad(kind), lastIdx + 1);
    return !!(e && (e.state === "frozen" || e.state === "offloaded"));
  }
  /* 台账自愈同步：扫描本地分块 → 新建/校正段条目 → 按序重建链检查点 → 保存台账与布隆镜像 */
  function _sealManSync(kind, opts) {
    var SS = _SS();
    if (!SS) return null;
    kind = _normSealKind(kind);
    if (!kind) return null;
    var man = _sealManLoad(kind);
    var prefix = _sealPrefixOf(kind);
    var keys = _sealChunkKeysOf(kind);
    var dirty = false, healedOff = false;
    var localSeqs = {};
    var lastLocalSeq = 0;
    for (var i = 0; i < keys.length; i++) {
      var n = +keys[i].slice(prefix.length) || 0;
      var payload = null;
      try { payload = JSON.parse(localStorage.getItem(keys[i])); } catch (e) {}
      if (!payload || typeof payload !== "object") continue;
      var seq = n + 1;
      var st = SS.describeRecords(payload);
      localSeqs[seq] = true;
      if (seq > lastLocalSeq) lastLocalSeq = seq;
      var entry = SS.findSeg(man, seq);
      if (entry) {
        if (entry.state === "offloaded") {
          /* 崩溃窗口：台账已标外置但分块仍在 → 以本地数据为准恢复 frozen（自愈） */
          entry.state = "frozen";
          delete entry.offloadedAt; delete entry.bundleId;
          entry.restoredAt = Date.now();
          healedOff = true;
          dirty = true;
        }
        var sameMeta = (entry.count === st.count && entry.digest === st.digest && entry.bloom === st.bloom &&
                        entry.firstT === st.firstT && entry.lastT === st.lastT);
        if (entry.state === "open") {
          if (!sameMeta) {
            entry.count = st.count; entry.digest = st.digest; entry.bloom = st.bloom;
            entry.bloomDigest = SS.bloomDigestOf(kind, seq, st.bloom);
            entry.firstT = st.firstT; entry.lastT = st.lastT;
            dirty = true;
          }
        } else if (!sameMeta) {
          /* P1（R29）：已冻结段元数据不可被本地损坏/篡改分块覆盖——保留原摘要与链，标 tampered（导出/校验失败，待导入修复） */
          if (entry.tampered !== true) { entry.tampered = true; dirty = true; }
        } else if (entry.tampered === true) {
          delete entry.tampered; dirty = true;
        }
      } else {
        man.segments.push({ seq: seq, state: "open", count: st.count, cap: man.cap,
                            digest: st.digest, bloom: st.bloom, bloomDigest: SS.bloomDigestOf(kind, seq, st.bloom),
                            firstT: st.firstT, lastT: st.lastT,
                            prevChain: null, chain: null, createdAt: Date.now(), frozenAt: null });
        if (man.nextSeq <= seq) man.nextSeq = seq + 1;
        dirty = true;
      }
    }
    /* 只有最后一个本地分块可以是 open；已满段/非尾声分块一律冻结；
       已显式冻结（封段）的段绝不被同步重新打开（否则封段/外置语义失效）。 */
    man.segments.sort(function (a, b) { return +a.seq - +b.seq; });
    for (var s = 0; s < man.segments.length; s++) {
      var sg = man.segments[s];
      if (!localSeqs[+sg.seq]) continue;
      var wantOpen = (+sg.seq === lastLocalSeq) && (+sg.count < +man.cap);
      if (!wantOpen && sg.state === "open") {
        sg.state = "frozen"; sg.frozenAt = sg.frozenAt || Date.now(); dirty = true;
      }
    }
    /* 按序重建冻结段链检查点（确定性，自愈任何链/摘要偏差） */
    var prev = SS.genesis(kind);
    var anyOpenBefore = false;
    for (var c = 0; c < man.segments.length; c++) {
      var e2 = man.segments[c];
      if (e2.state === "open") {
        if (e2.chain || e2.prevChain) { e2.chain = null; e2.prevChain = null; dirty = true; }
        if (c !== man.segments.length - 1) {
          /* 中间遗留 open（异常）→ 冻结以保持链完整 */
          e2.state = "frozen"; e2.frozenAt = e2.frozenAt || Date.now(); dirty = true;
        } else continue;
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
    var maxS = 0;
    for (var m = 0; m < man.segments.length; m++) if (+man.segments[m].seq > maxS) maxS = +man.segments[m].seq;
    if (man.nextSeq <= maxS) { man.nextSeq = maxS + 1; dirty = true; }
    /* P1（R30）：为缺承诺的旧段（R28/R29 数据）补齐 bloomDigest / offCommit；已有承诺不一致则保持 degraded */
    if (healedOff) man.offCommit = SS.computeOffCommit(man);
    var needStamp = (man.offCommit == null);
    for (var ns = 0; ns < man.segments.length && !needStamp; ns++) {
      var nsg = man.segments[ns];
      if (nsg && (nsg.state === "frozen" || nsg.state === "offloaded") && nsg.bloomDigest == null) needStamp = true;
    }
    if (needStamp) SS.stampCommits(man);
    if (needStamp) dirty = true;
    if (dirty) {
      man.gen = (man.gen || 0) + 1;
      man.updatedAt = Date.now();
      _sealManSave(kind, man);
    }
    return man;
  }
  /* 显式封段：把当前 open 尾段冻结进链检查点（导出/外置前调用；之后写入自动开新段） */
  function _sealFreezeTail(kind, opts) {
    var SS = _SS();
    if (!SS) return { ok: false, error: "protocol_unavailable" };
    kind = _normSealKind(kind);
    if (!kind) return { ok: false, error: "bad_kind" };
    var man = _sealManSync(kind, opts);
    if (!man) return { ok: false, error: "protocol_unavailable" };
    var last = man.segments.length ? man.segments[man.segments.length - 1] : null;
    if (!last || last.state !== "open") return { ok: true, frozen: 0, manifest: man };
    if (!(+last.count)) {
      var rmSeq = +last.seq;
      man.segments = man.segments.filter(function (s) { return +s.seq !== rmSeq; });
      if (man.nextSeq > rmSeq) man.nextSeq = rmSeq;
      man.gen = (man.gen || 0) + 1; man.updatedAt = Date.now();
      if (!_sealManSave(kind, man)) return { ok: false, error: "manifest_write_failed" };
      return { ok: true, frozen: 0, manifest: man };
    }
    var payload = _legacySealPayload(kind, last.seq);
    if (!payload) return { ok: false, error: "payload_missing" };
    SS.freezeSegment(man, last.seq, payload, { createdAt: last.createdAt });
    if (!_sealManSave(kind, man)) return { ok: false, error: "manifest_write_failed" };
    return { ok: true, frozen: 1, manifest: man };
  }
  function _legacySealPayload(kind, seq) {
    var key = _sealPrefixOf(kind) + (Math.floor(+seq) - 1);
    try {
      var raw = localStorage.getItem(key);
      if (raw == null) return null;
      var o = JSON.parse(raw);
      return (o && typeof o === "object") ? o : null;
    } catch (e) { return null; }
  }
  function _legacyExportSealBundle(kind, opts) {
    var SS = _SS();
    if (!SS) return { ok: false, error: "protocol_unavailable" };
    kind = _normSealKind(kind);
    if (!kind) return { ok: false, error: "bad_kind" };
    opts = opts || {};
    if (opts.freezeOpen !== false) {
      var fr = _sealFreezeTail(kind, opts);
      if (!fr.ok) return { ok: false, error: fr.error };
    }
    var man = _sealManSync(kind, opts);
    if (!man) return { ok: false, error: "protocol_unavailable" };
    var wantSeqs = null;
    if (Array.isArray(opts.seqs)) {
      wantSeqs = {};
      opts.seqs.forEach(function (x) { wantSeqs[+x] = 1; });
    }
    var items = [];
    for (var i = 0; i < man.segments.length; i++) {
      var e = man.segments[i];
      if (e.state !== "frozen") continue;
      if (wantSeqs && !wantSeqs[+e.seq]) continue;
      if (opts.fromSeq != null && +e.seq < +opts.fromSeq) continue;
      if (opts.toSeq != null && +e.seq > +opts.toSeq) continue;
      var payload = _legacySealPayload(kind, e.seq);
      if (!payload) continue;   /* 已外置/本地缺失的段无载荷可导出 */
      items.push({ seq: e.seq, records: payload, createdAt: e.createdAt, frozenAt: e.frozenAt });
    }
    if (!items.length) return { ok: false, error: "no_frozen_segments" };
    var b = SS.makeBundle(man, items);
    if (!b) return { ok: false, error: "bundle_inconsistent" };
    var vr = SS.verifyBundle(b);
    if (!vr.ok) return { ok: false, error: "bundle_verify_failed", errors: vr.errors };
    /* R31：导出即签名（设备密钥按需生成）；opts.sign === false 可显式关闭（仅工具/兼容用） */
    if (opts.sign !== false) {
      var SAe = _SA();
      if (!SAe) return { ok: false, error: "auth_unavailable" };
      var kr = _legacySealEnsureKey();
      if (!kr.ok) return { ok: false, error: kr.error };
      var sg = SAe.signBundle(b, kr.key.seed, { t: Date.now() });
      if (!sg || !sg.ok) return { ok: false, error: "sign_failed", errors: sg && sg.errors };
      b = sg.bundle;
    }
    return { ok: true, bundle: b };
  }
  function _legacyOffloadSealSegments(kind, bundle, opts) {
    var SS = _SS();
    if (!SS) return { ok: false, error: "protocol_unavailable" };
    kind = _normSealKind(kind);
    if (!kind) return { ok: false, error: "bad_kind" };
    var vr = SS.verifyBundle(bundle);
    if (!vr.ok || vr.kind !== kind) return { ok: false, error: "invalid_bundle", errors: vr.errors };
    var ac = _legacySealAuthDecision(bundle, opts);
    if (!ac.ok) return { ok: false, error: ac.error, errors: ac.errors, pub: ac.pub, keyId: ac.keyId };
    var man = _sealManSync(kind);
    if (!man) return { ok: false, error: "protocol_unavailable" };
    var toOff = [], already = 0;
    for (var i = 0; i < bundle.segments.length; i++) {
      var s = bundle.segments[i];
      var e = SS.findSeg(man, s.seq);
      if (!e) return { ok: false, error: "unknown_segment", seq: s.seq };
      if (e.digest !== s.digest || e.chain !== s.chain) return { ok: false, error: "segment_conflict", seq: s.seq };
      if (e.state === "offloaded") { already++; continue; }
      if (e.state !== "frozen") return { ok: false, error: "not_frozen", seq: s.seq };
      toOff.push(e);
    }
    if (!toOff.length) return { ok: true, offloaded: 0, already: already, seqs: [], bundleId: bundle.bundleId, auth: ac.auth, authPub: ac.pub };
    var oldRaw = null;
    try { oldRaw = localStorage.getItem(_sealManKey(kind)); } catch (e0) {}
    var now = Date.now();
    toOff.forEach(function (e) { SS.markOffloaded(man, e.seq, { at: now, bundleId: bundle.bundleId }); });
    man.gen = (man.gen || 0) + 1; man.updatedAt = now;
    /* 先写台账并读回验证（台账即为外置索引的唯一权威）；失败回滚台账、不删本地分块 */
    if (!_sealManSave(kind, man)) {
      try { if (oldRaw !== null) localStorage.setItem(_sealManKey(kind), oldRaw); else localStorage.removeItem(_sealManKey(kind)); } catch (e2) {}
      return { ok: false, error: "manifest_write_failed" };
    }
    var seqs = [];
    toOff.forEach(function (e) {
      seqs.push(+e.seq);
      try { localStorage.removeItem(_sealPrefixOf(kind) + (+e.seq - 1)); } catch (eD) {}
    });
    return { ok: true, offloaded: toOff.length, already: already, seqs: seqs, bundleId: bundle.bundleId, auth: ac.auth, authPub: ac.pub };
  }
  function _legacyImportSealBundle(bundle, opts) {
    var SS = _SS();
    if (!SS) return { ok: false, error: "protocol_unavailable" };
    var vr = SS.verifyBundle(bundle);
    if (!vr.ok) return { ok: false, error: "invalid_bundle", errors: vr.errors };
    /* R31：真实性闸门（未签名/验签失败/未固定公钥一律拒绝；fail-closed） */
    var ac = _legacySealAuthDecision(bundle, opts);
    if (!ac.ok) return { ok: false, error: ac.error, errors: ac.errors, pub: ac.pub, keyId: ac.keyId };
    var kind = vr.kind;
    var man = _sealManSync(kind);
    if (!man) return { ok: false, error: "protocol_unavailable" };
    var plan = [], skipped = 0;
    for (var i = 0; i < bundle.segments.length; i++) {
      var s = bundle.segments[i], seq = +s.seq;
      var prevEntry = (seq === 1) ? null : SS.findSeg(man, seq - 1);
      var expectedPrev = (seq === 1) ? SS.genesis(kind) : ((prevEntry && prevEntry.chain) ? prevEntry.chain : null);
      if (!expectedPrev) return { ok: false, error: "gap", seq: seq };
      if (s.prevChain !== expectedPrev) return { ok: false, error: "chain_mismatch", seq: seq };
      var e = SS.findSeg(man, seq);
      if (e) {
        if (e.digest !== s.digest || e.chain !== s.chain) return { ok: false, error: "segment_conflict", seq: seq };
        var localP = _legacySealPayload(kind, seq);
        if (localP) {
          /* P2（R29）：跳过前必须逐字段重算本地分块（数量+摘要+布隆+时间范围）——
             数量相同但内容被破坏的分块必须按包修复，不能当完整跳过 */
          var stL = SS.describeRecords(localP);
          var legacyOk = (typeof s.bloom === "string" && s.bloom.length === 256 &&
                          SS.buildBloomLegacy(SS.cleanRecords(s.records)) === s.bloom);
          var same = stL.count === s.count && stL.digest === s.digest &&
                     (stL.bloom === s.bloom || legacyOk) &&
                     stL.firstT === s.firstT && stL.lastT === s.lastT;
          if (same) { skipped++; continue; }
          plan.push({ seq: seq, src: s, entry: e, mode: "repair" });
          continue;
        }
        plan.push({ seq: seq, src: s, entry: e, mode: "restore" });
      } else {
        var maxS = SS.maxSeq(man);
        if (seq !== Math.max(+man.nextSeq || 1, maxS + 1)) return { ok: false, error: "gap", seq: seq };
        plan.push({ seq: seq, src: s, entry: null, mode: "append" });
      }
    }
    if (!plan.length) return { ok: true, imported: 0, restored: 0, added: 0, repaired: 0, skipped: skipped, kind: kind, auth: ac.auth, authPub: ac.pub };
    var oldRaw = null;
    try { oldRaw = localStorage.getItem(_sealManKey(kind)); } catch (e0) {}
    var writtenKeys = [];
    var now = Date.now();
    for (var p = 0; p < plan.length; p++) {
      var it = plan[p];
      var key = _sealPrefixOf(kind) + (it.seq - 1);
      var had = null;
      try { had = localStorage.getItem(key); } catch (eH) {}
      var body = JSON.stringify(SS.cleanRecords(it.src.records));
      try {
        localStorage.setItem(key, body);
        if (localStorage.getItem(key) !== body) throw new Error("readback mismatch");
        writtenKeys.push({ key: key, had: had });
      } catch (eW) {
        for (var r = 0; r < writtenKeys.length; r++) {
          try {
            if (writtenKeys[r].had === null) localStorage.removeItem(writtenKeys[r].key);
            else localStorage.setItem(writtenKeys[r].key, writtenKeys[r].had);
          } catch (eR) {}
        }
        return { ok: false, error: "write_failed", seq: it.seq };
      }
      if (it.mode === "restore") {
        it.entry.state = "frozen";
        delete it.entry.offloadedAt; delete it.entry.bundleId; delete it.entry.tampered;
        it.entry.restoredAt = now;
        it.entry.bloomDigest = SS.bloomDigestOf(kind, it.seq, it.entry.bloom);
      } else if (it.mode === "repair") {
        var er = it.entry;
        er.state = "frozen"; delete er.offloadedAt; delete er.bundleId; delete er.tampered;
        er.repairedAt = now;
        er.count = it.src.count; er.cap = it.src.cap || er.cap;
        er.digest = it.src.digest; er.bloom = it.src.bloom;
        er.bloomDigest = SS.bloomDigestOf(kind, it.seq, it.src.bloom);
        er.firstT = it.src.firstT; er.lastT = it.src.lastT;
        er.prevChain = it.src.prevChain; er.chain = it.src.chain;
        er.frozenAt = it.src.frozenAt || er.frozenAt || now;
      } else {
        var fr = SS.freezeSegment(man, it.seq, it.src.records, { frozenAt: it.src.frozenAt });
        if (fr.segment.chain !== it.src.chain) {
          for (var r2 = 0; r2 < writtenKeys.length; r2++) {
            try {
              if (writtenKeys[r2].had === null) localStorage.removeItem(writtenKeys[r2].key);
              else localStorage.setItem(writtenKeys[r2].key, writtenKeys[r2].had);
            } catch (eR2) {}
          }
          return { ok: false, error: "chain_mismatch", seq: it.seq };
        }
      }
    }
    man.gen = (man.gen || 0) + 1; man.updatedAt = now;
    /* 导入是经校验的显式恢复操作：按恢复后的段状态重算外置承诺，再补齐缺失承诺 */
    man.offCommit = SS.computeOffCommit(man);
    SS.stampCommits(man);
    if (!_sealManSave(kind, man)) {
      try { if (oldRaw !== null) localStorage.setItem(_sealManKey(kind), oldRaw); else localStorage.removeItem(_sealManKey(kind)); } catch (e2) {}
      for (var r3 = 0; r3 < writtenKeys.length; r3++) {
        try {
          if (writtenKeys[r3].had === null) localStorage.removeItem(writtenKeys[r3].key);
          else localStorage.setItem(writtenKeys[r3].key, writtenKeys[r3].had);
        } catch (eR3) {}
      }
      return { ok: false, error: "manifest_write_failed" };
    }
    var restored = 0, added = 0, repaired = 0;
    plan.forEach(function (x) {
      if (x.mode === "restore") restored++;
      else if (x.mode === "repair") repaired++;
      else added++;
    });
    return { ok: true, imported: restored + added, restored: restored, added: added, repaired: repaired, skipped: skipped, kind: kind, auth: ac.auth, authPub: ac.pub };
  }
  var PKEY_P = "slot_pend_";
  /* P2（R18）：待统计事件队列独立键（legacy 后端；IDB 后端用 winEvents 表同事务写入） */
  var QKEY_P = "slot_winq_";
  /* P2（R22）：legacy 历史已结算流水冷表（独立键，与热状态分离；有界滚动保留） */
  var COLD_KEY = "slot_wallet_cold";
  var COLD_CAP = 500;
  /* P2（R21/R22）：容量分层——legacy 流水只裁剪已终结的历史条目；
     所有 PENDING（在途资金恢复证据）永远保留、顺序不变；被裁掉的历史进入冷表。 */
  function _trimJournalSplit(journal, cap) {
    journal = Array.isArray(journal) ? journal : [];
    cap = Math.max(0, Math.floor(cap || JCAP));
    var keep = {}, settledLeft = cap;
    for (var i = journal.length - 1; i >= 0; i--) {
      var t = journal[i];
      if (t && t.status === "PENDING") { keep[i] = 1; continue; }
      if (settledLeft > 0) { keep[i] = 1; settledLeft--; }
    }
    var kept = [], dropped = [];
    for (var j = 0; j < journal.length; j++) {
      if (keep[j]) kept.push(journal[j]); else dropped.push(journal[j]);
    }
    return { kept: kept, dropped: dropped };
  }
  function _trimJournal(journal, cap) {
    return _trimJournalSplit(journal, cap).kept;
  }
  function _coldLoad() {
    try {
      var o = JSON.parse(localStorage.getItem(COLD_KEY));
      if (o && Array.isArray(o.entries)) return o;
    } catch (e) {}
    return { v: 1, entries: [] };
  }
  /* 归档失败（配额）不阻断资金提交；冷表只做尽力保留，有界滚动。
     P2（R26）：冷表上限可被 archiveHistory(opts.coldCap) 覆盖（测试与小容量设备用）。 */
  function _coldAppend(dropped, cap, sealChunkMax) {
    if (!dropped || !dropped.length) return 0;
    cap = Math.max(1, Math.floor(cap != null ? +cap : COLD_CAP));
    var o = _coldLoad();
    var added = 0;
    for (var i = 0; i < dropped.length; i++) {
      var t = dropped[i];
      if (!t) continue;
      var c = {};
      for (var k in t) c[k] = t[k];
      c.archivedAt = Date.now();
      o.entries.push(c);
      added++;
    }
    if (o.entries.length > cap) {
      /* P2（R26/R27）：冷表滚动挤出的终态流水压成幂等封存指纹；
         只有指纹全部成功持久化后，才允许删除冷表最老记录（写入失败则保留全部记录，宁可临时超限也不丢回执）。 */
      var evicted = o.entries.slice(0, o.entries.length - cap);
      var sealRes = { ok: false, added: 0 };
      try { sealRes = _txnSealAdd(evicted, sealChunkMax); } catch (eSeal) { sealRes = { ok: false, added: 0 }; }
      if (sealRes && sealRes.ok === true) {
        o.entries = o.entries.slice(-cap);
        if (sealRes.added) o.sealed = (o.sealed || 0) + sealRes.added;
      } else if (typeof console !== "undefined" && console.warn) {
        console.warn("[wallet] 封存指纹写入失败，冷表暂不裁剪（保留全部记录）");
      }
    }
    try { localStorage.setItem(COLD_KEY, JSON.stringify(o)); return added; }
    catch (e) {
      if (typeof console !== "undefined" && console.warn) console.warn("[wallet] legacy 冷表写入失败（配额），历史流水未归档:", e && e.name);
      return 0;
    }
  }
  /* P1（R27）：终态交易墓碑——被裁出热流水的终态交易 ID 在状态写入前登记；
     崩溃后残留的 PENDING 独立键必须查墓碑，终态即视为残留证据清理，绝不重新导入为在途交易再退款。
     墓碑在「PENDING 独立键确认删除 + 终态证据在冷表/封存中可查」后清理，平时只存活一个提交窗口。 */
  var TOMB_KEY = "slot_txntomb";
  function _tombLoad() {
    try {
      var o = JSON.parse(localStorage.getItem(TOMB_KEY));
      if (o && typeof o === "object" && !Array.isArray(o)) return o;
    } catch (e) {}
    return {};
  }
  function _tombSave(map) {
    try {
      if (map && Object.keys(map).length) localStorage.setItem(TOMB_KEY, JSON.stringify(map));
      else localStorage.removeItem(TOMB_KEY);
    } catch (e) {}
  }
  /* P1（R27）：查询独立键对应的交易是否在冷表/封存中已是终态（返回状态串或 null） */
  function _txnTerminalStored(id) {
    var cold = _coldLoad().entries || [];
    for (var i = cold.length - 1; i >= 0; i--) {
      if (cold[i] && cold[i].id === id) {
        return (cold[i].status && cold[i].status !== "PENDING") ? cold[i].status : null;
      }
    }
    try {
      var seal = _txnSealGet(_settleHash(id));
      if (seal) return seal.status || "SETTLED";
    } catch (e) {}
    return null;
  }
  function _tombDurable(id) {
    var cold = _coldLoad().entries || [];
    for (var i = 0; i < cold.length; i++) {
      if (cold[i] && cold[i].id === id) return true;
    }
    try { if (_txnSealGet(_settleHash(id))) return true; } catch (e) {}
    return false;
  }
  function _tombPrune() {
    var m = _tombLoad();
    var dirty = false;
    for (var id in m) {
      if (!Object.prototype.hasOwnProperty.call(m, id)) continue;
      var pendStill = null;
      try { pendStill = localStorage.getItem(PKEY_P + encodeURIComponent(id)); } catch (e) {}
      if (pendStill === null && _tombDurable(id)) { delete m[id]; dirty = true; }
    }
    if (dirty) _tombSave(m);
    return m;
  }
  function _standaloneWinEvents() {
    var out = {};
    _lsKeys(QKEY_P).forEach(function (k) {
      try {
        var e = JSON.parse(localStorage.getItem(k));
        var id = decodeURIComponent(k.slice(QKEY_P.length));
        if (e && e.id && String(e.id) === id) out[id] = e;
        else if (e && e.id) out[e.id] = e;
      } catch (err) {}
    });
    return out;
  }
  function _lsKeys(prefix) {
    var out = [];
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf(prefix) === 0) out.push(k);
      }
    } catch (e) {}
    return out;
  }
  /* P1（R16）：免费转认领的跨页面互斥锁——覆盖「检查 + 认领 + 镜像写入」全过程。
     IDB 与 legacy 两种后端共用同一把按序号区分的锁：优先 Web Locks API
     （同源跨标签页全局互斥）；不可用时退回 localStorage TTL 自旋锁（fail-closed）。 */
  function withClaimLock(lockName, fn) {
    /* P1（R17）：只认可 Web Locks（同源跨标签页真正的互斥）。不可用时直接 lock_failed，
       绝不退回「写入后读回」的伪锁——宁可本次免费转不进行，也不让两个页面同时拿到所有权。 */
    if (typeof navigator === "undefined" || !navigator.locks ||
        typeof navigator.locks.request !== "function") {
      return Promise.resolve({ ok: false, already: "lock_failed" });
    }
    return navigator.locks.request("casino_spin_" + lockName, { mode: "exclusive" }, function () {
      return Promise.resolve().then(fn);
    }).catch(function () { return { ok: false, already: "lock_failed" }; });
  }
  function _standaloneSettlements() {
    var out = {};
    _lsKeys(SKEY_P).forEach(function (k) {
      try {
        var key = decodeURIComponent(k.slice(SKEY_P.length));
        var v = JSON.parse(localStorage.getItem(k));
        if (v && typeof v === "object") out[key] = v;
      } catch (e) {}
    });
    return out;
  }
  /* P2（R25）：结算幂等记录分层——按时间取最近 max 条热表；活动中的免费转认领
     （bonus_claim 且未 done）始终固定在热表，避免认领租约被容量裁剪挤走。 */
  function _settleHotSplit(all, max) {
    var keys = [], hot = {}, overflow = {};
    all = all || {};
    max = Math.max(1, Math.floor(max || SETTLE_HOT_MAX));
    for (var k in all) {
      if (!Object.prototype.hasOwnProperty.call(all, k)) continue;
      keys.push({ k: k, t: +((all[k] && all[k].t) || 0), pinned: !!(all[k] && all[k].type === "bonus_claim" && all[k].done !== true) });
    }
    keys.sort(function (a, b) { return b.t - a.t; });
    var left = max;
    for (var i = 0; i < keys.length; i++) {
      var e = keys[i];
      if (e.pinned || left > 0) { hot[e.k] = all[e.k]; if (!e.pinned) left--; }
      else overflow[e.k] = all[e.k];
    }
    return { hot: hot, overflow: overflow };
  }
  function _standalonePending() {
    var arr = [];
    _lsKeys(PKEY_P).forEach(function (k) {
      try {
        var t = JSON.parse(localStorage.getItem(k));
        if (t && t.id) arr.push(t);
      } catch (e) {}
    });
    return arr;
  }
  /* 镜像对应账本序号：防旧快照回写覆盖新镜像 */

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
      /* P2（R9）：广播统一携带奖池状态（广播只是刷新信号，IDB 仍是权威数据源） */
      bc.postMessage({ type: "wallet", game: game,
                       credits: snap && snap.credits, card: snap && snap.card, seq: snap && snap.seq,
                       jackpot: snap && snap.jackpot, jpepoch: snap && snap.jpepoch });
    } catch (e) {}
  }

  function uid() {
    return "w" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }
  /* P2-5（R5）：标签页标识存 sessionStorage——同一标签页刷新后保持不变
     （否则每次刷新都换 id，另一标签页会把刚接管的心跳误判为"别人"）。
     新标签页/新会话拿不到旧值则生成；sessionStorage 不可用时退回内存随机值。 */
  function stableTabId() {
    var KEY = "casino_tab_id";
    try {
      var v = sessionStorage.getItem(KEY);
      if (v) return v;
      v = uid();
      sessionStorage.setItem(KEY, v);
      return v;
    } catch (e) { return uid(); }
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
    this._seed = opts.seed;                /* 首次运行（IDB 无记录）时的播种值 */
    this._seedCard = opts.cardSeed;
    this.journal = loadJournal();          /* legacy 后端的内存副本（与 _st.journal 同引用） */
    this._st = null;                       /* legacy 内存状态 {credits, card, journal}，懒加载 */
    this._tabId = stableTabId();           /* P2-5（R5）：会话稳定的标签页标识（sessionStorage） */
    this.backend = "pending";              /* "idb" | "legacy" */
    this._store = null;
    var self = this;
    this.ready = (CasinoCore.IdbStore
      ? CasinoCore.IdbStore.open().then(function (store) {
          self._store = store;
          self.backend = "idb";
          /* 首次运行引导：IDB 还没有账户记录时，用页面初值 / 镜像播种。
             P1（R28）：启动先按 IDB 台账刷新封存外置布隆镜像（供事务内同步三态判定）。 */
          var sc = (self._seed != null) ? self._seed : loadNum(self.creditsKey, NaN);
          var sk = (self._seedCard != null) ? self._seedCard : loadNum(self.cardKey, NaN);
          return (store.syncSealMirror ? store.syncSealMirror() : Promise.resolve())
            .catch(function () {})
            .then(function () { return store.bootstrap(isFinite(sc) ? sc : null, isFinite(sk) ? sk : null); })
            .then(function () { return store.balances(); })
            .then(function (b) {
              return store.recentLog(200).then(function (logs) {
                /* P2-6：以 IDB 为权威重建镜像——只读余额 + 最近 200 条日志游标 */
                b.log = logs;
                self._mirrorFrom(b);
                return "idb";
              });
            });
        })
      : Promise.reject(new Error("no IdbStore")))
      .catch(function (e) {
        /* P1（R20）：IDB 升级被旧标签页阻塞时**绝不回退 legacy**——否则新旧两页各走一套
           后端、互不共享事务与锁，资金会分叉。进入 blocked（只读/待升级）状态，
           所有资金操作 fail-closed，页面提示刷新/关闭旧标签页。 */
        if (e && (e.__idbBlocked || e.code === "IDB_BLOCKED")) {
          self.backend = "blocked";
          self._idbBlocked = true;
          if (typeof console !== "undefined" && console.warn)
            console.warn("[wallet] IndexedDB 升级被旧页面占用，钱包进入只读待升级状态（不回退 legacy）");
          return "blocked";
        }
        self.backend = "legacy";
        /* P0-2：降级口径必须显式——legacy 不承诺跨标签页原子性（短租约锁缓解） */
        if (typeof console !== "undefined" && console.warn)
          console.warn("[wallet] IndexedDB 不可用，已回退 localStorage（降级：不承诺跨标签页原子）");
        return "legacy";
      });
  }

  /* 当前余额（同步读镜像；页面内存余额由调用方维护为视图）。
     legacy 的内存态在 _commitLegacy 时同步落盘镜像，镜像即最新；别的实例
     落盘后这里读镜像也能感知（本实例自己的内存态在下次操作前 _sync 重吸收）。 */
  Wallet.prototype.balance = function () {
    return Math.max(0, Math.floor(loadNum(this.creditsKey, 0)));
  };

  /* R35.5-1：返回严格成功状态（true=全部关键镜像写入成功，false=存在关键写入失败）。
     force 恢复模式下，余额/SEQ/单键状态/日志/独立 PENDING 键任一写入或读回失败，
     都标记 _mirrorDegraded 并返回 false——恢复流程据此保持 rebuilding 标记，
     绝不进入 ready（避免旧 PENDING 键残留被 _legacyEnsure 合并为幽灵在途交易）。
     非 force 的日常增量镜像维持原宽松行为（失败仅设 _mirrorDegraded，由 _afterIdb
     退款/拒绝新操作处理），但仍如实返回成功状态供调用方参考。 */
  Wallet.prototype._mirrorFrom = function (snap, opts) {
    var selfM = this;
    /* R35-3：force 模式用于备份恢复——恢复的快照 seq 天然低于当前镜像 seq，
       普通守卫会拒收旧快照导致 balance() 仍显示恢复前余额；恢复必须强制覆盖 */
    var force = !!(opts && opts.force);
    var okMirror = true;
    function putStrict(k, v, strict) {
      try {
        localStorage.setItem(k, String(v));
        if (strict && localStorage.getItem(k) !== String(v)) throw new Error("rb_mirror");
        return true;
      } catch (eM) {
        if (strict) { okMirror = false; selfM._mirrorDegraded = true; }
        return false;
      }
    }
    if (snap.seq != null) {
      var curSeq = loadNum(SEQ_KEY, 0);
      if (!force && snap.seq < curSeq) return true;   /* 旧快照：正常拒收，非错误 */
      putStrict(SEQ_KEY, snap.seq, force);
    }
    putStrict(this.creditsKey, Math.max(0, Math.floor(snap.credits || 0)), force);
    if (snap.card !== undefined) putStrict(this.cardKey, Math.max(0, Math.floor(snap.card || 0)), force);
    /* P1（R11）：IDB 奖池/世代镜像到 legacy 键——降级时据此恢复。
       用镜像 seq 判断是否更新：旧快照不得覆盖新奖池/世代（防旧标签页回退）。
       force（恢复）时无条件覆盖。 */
    if (snap.jackpot != null || snap.jpepoch != null){
      var jpSeq = loadNum("slot_jp_seq", 0);
      if (force || snap.seq == null || snap.seq >= jpSeq){
        if (snap.jackpot != null) putStrict("slot_jackpot", Math.max(0, Math.floor(snap.jackpot)), force);
        else if (force) {
          /* R35.6-2：权威快照明确无奖池记录 → 删除旧独立奖池键并读回验证，
             否则 _legacyEnsure 在单键状态无 jackpot 时会从该键回退读到恢复前奖池。 */
          try {
            localStorage.removeItem("slot_jackpot");
            if (localStorage.getItem("slot_jackpot") !== null) throw new Error("rb_jackpot");
          } catch (eJP) { okMirror = false; selfM._mirrorDegraded = true; }
        }
        if (snap.jpepoch != null) putStrict("slot_jp_epoch", Math.max(0, Math.floor(snap.jpepoch)), force);
        if (snap.seq != null) putStrict("slot_jp_seq", snap.seq, force);
      }
    }
    if (Array.isArray(snap.log)) {
      putStrict(JKEY, JSON.stringify(snap.log.slice(-JCAP)), force);
    }
    /* P1（R12）：统一单键镜像（slot_wallet_state v2）——IDB 作为权威时持续同步，
       降级启动时 _legacyEnsure 直接读到最新余额/卡/奖池/世代/settlements（不再被
       旧单键状态覆盖）。seq 守卫防旧标签页回退。 */
    try {
      var curState = null;
      try { curState = JSON.parse(localStorage.getItem(STATE_KEY)); } catch (e2) {}
      var stSeq = (curState && curState.seq != null) ? curState.seq : 0;
      if (force || snap.seq == null || snap.seq >= stSeq) {
        var stOut = {
          v: 2,
          credits: Math.max(0, Math.floor(snap.credits || 0)),
          /* P1（R13）：card 零值必须被当作真实余额——不能用 `||` 回退旧值 */
          card: Math.max(0, Math.floor(
                  (snap.card !== undefined && snap.card !== null) ? snap.card
                  : (force ? 0
                  : (((curState && curState.card !== undefined && curState.card !== null)) ? curState.card : 0)))),
          /* R35.6-1：force 恢复以 snap.txns 为权威重建 journal——原实现无条件保留
             恢复前 curState.journal，备份后的 PENDING B 即使独立键已清除，仍留在
             journal 中，_legacyEnsure 直接读入 this.journal，_legacyRecoverResult
             遍历退款 → 幽灵退款。journal 与 pending 用同一份权威快照，并按
             _trimJournalSplit 语义保留全部 PENDING + 最近 JCAP 条终态。 */
          journal: (force && Array.isArray(snap.txns))
                     ? _trimJournal(
                         snap.txns.filter(function (t) { return t && t.id; }).sort(function (a, b) {
                           /* 维护：IDB txns 主键是 UUID，getAll() 按主键升序 ≠ 时间序；
                              _trimJournal 从末尾保留最近 cap 条，必须先按 closedAt||t 升序 */
                           return (+a.closedAt || +a.t || 0) - (+b.closedAt || +b.t || 0);
                         }), JCAP)
                     : ((curState && Array.isArray(curState.journal)) ? curState.journal : []),
          /* P1（R13）：在途 PENDING 交易镜像——降级到 legacy 后仍能 recover 退款并回滚奖池份额 */
          pending: (function () {
            var arr = (curState && Array.isArray(curState.pending)) ? curState.pending.slice() : [];
            if (Array.isArray(snap.txns)) {
              arr = snap.txns.filter(function (t) { return t && t.status === "PENDING"; });
              /* P2（R21）：全量快照重建独立 pending 键——先写新证据，全部成功后才清理旧键；
                 写入失败（配额等）不得先删旧 PENDING 键，否则恢复证据直接丢失。 */
              var _wantSnap = {}, _snapOk = true;
              arr.forEach(function (t) { if (t && t.id) _wantSnap[t.id] = JSON.stringify(t); });
              for (var _wid in _wantSnap) {
                try {
                  var _wk = PKEY_P + encodeURIComponent(_wid);
                  /* R35.5：force 恢复以 IDB 快照为权威强制重写 PENDING 独立键并读回验证
                     （不能因「键已存在且内容相同」短路——否则写入故障无法暴露，也无法
                     保证恢复后证据确实落盘）。非 force 保持原差分短路行为。 */
                  if (force || localStorage.getItem(_wk) !== _wantSnap[_wid]) {
                    if (!putStrict(_wk, _wantSnap[_wid], force)) { _snapOk = false; break; }
                  }
                } catch (eWsnap) { _snapOk = false; break; }
              }
              if (_snapOk) {
                _lsKeys(PKEY_P).forEach(function (k) {
                  var _kid = decodeURIComponent(k.slice(PKEY_P.length));
                  if (!_wantSnap[_kid]) {
                    try { localStorage.removeItem(k); }
                    catch (eDsnap) { selfM._mirrorDegraded = true; okMirror = false; }
                  }
                });
              } else {
                selfM._mirrorDegraded = true;
                okMirror = false;   /* R35.5：关键 PENDING 证据未写入 → 不得标记 ready */
                if (typeof console !== "undefined" && console.warn)
                  console.warn("[wallet] 快照 PENDING 独立键写入失败：保留旧恢复证据并暂停新资金操作");
              }
            } else if (snap.pendingOps) {
              var ops = snap.pendingOps;
              var _pendOk = true;
              if (ops.remove && ops.remove.length) {
                arr = arr.filter(function (t) { return ops.remove.indexOf(t.id) < 0; });
                ops.remove.forEach(function (id) {
                  try { localStorage.removeItem(PKEY_P + encodeURIComponent(id)); }
                  catch (eR) { _pendOk = false; }
                });
              }
              if (ops.upsert && ops.upsert.length) {
                ops.upsert.forEach(function (t) {
                  if (!t || !t.id) return;
                  arr = arr.filter(function (x) { return x.id !== t.id; });
                  if (t.status === "PENDING") {
                    var rec = { id: t.id, game: t.game, type: t.type, amount: t.amount,
                                before: t.before, after: t.after, status: "PENDING", t: t.t,
                                jpAdded: t.jpAdded, jpepoch: t.jpepoch };
                    arr.push(rec);
                    /* P1（R15）：在途交易独立键——单键 JSON 配额/并发覆盖都不再丢恢复证据 */
                    try { localStorage.setItem(PKEY_P + encodeURIComponent(t.id), JSON.stringify(rec)); }
                    catch (eP2) { _pendOk = false; }
                  } else {
                    try { localStorage.removeItem(PKEY_P + encodeURIComponent(t.id)); } catch (eP3) {}
                  }
                });
              }
              /* P2（R15）：在途证据写入失败 → 标记降级，拒绝开启下一笔资金操作 */
              if (!_pendOk) {
                selfM._mirrorDegraded = true;
                okMirror = false;
                if (typeof console !== "undefined" && console.warn) console.warn("[wallet] PENDING 镜像写入失败，暂停新资金操作");
              } else if (!selfM._mirrorDegraded || selfM._mirrorDegraded === "pending") {
                selfM._mirrorDegraded = false;
              }
            }
            /* P1（R14）：pending 是在途资金恢复证据，绝不按数量裁剪（此前 slice(-200) 会丢最早未完成交易） */
            return arr;
          })(),
          settlements: (snap.settlements && typeof snap.settlements === "object")
                         ? snap.settlements : (force ? {} : ((curState && curState.settlements) || {})),
          jackpot: (snap.jackpot != null) ? Math.max(0, Math.floor(snap.jackpot))
                    : (force ? null : ((curState && curState.jackpot != null) ? curState.jackpot : null)),
          jpepoch: (snap.jpepoch != null) ? Math.max(0, Math.floor(snap.jpepoch))
                    : (force ? 0 : ((curState && curState.jpepoch != null) ? curState.jpepoch : 0)),
          seq: (snap.seq != null) ? snap.seq : stSeq
        };
        /* R35.5：单键状态写入失败（配额等）→ 恢复模式关键镜像不完整，不得标记 ready */
        putStrict(STATE_KEY, JSON.stringify(stOut), force);
      }
    } catch (e4) {
      if (force) { selfM._mirrorDegraded = true; okMirror = false; }
    }
    return okMirror;
  };

  /* 银行卡余额（同步读镜像） */
  Wallet.prototype.cardBalance = function () {
    return Math.max(0, Math.floor(loadNum(this.cardKey, 0)));
  };

  /* IDB 事务成功后刷新镜像并广播给别的标签页，再解析出操作结果。
     P2-6：写事务自带 balance/seq——轻量更新镜像，不再为改一个余额全量搬运账本；
     无 seq 的兜底路径才走 snapshot。 */
  Wallet.prototype._afterIdb = function (res) {
    var self = this;
    if (res && res.seq != null) {
      var m = { credits: (res.balance != null) ? res.balance : res.credits, seq: res.seq };
      if (res.card != null) m.card = res.card;
      /* P1（R11）：资金操作结果带奖池/世代时同步镜像——降级时恢复到最近一次有效状态 */
      if (res.jackpot != null) m.jackpot = res.jackpot;
      if (res.jpepoch != null) m.jpepoch = res.jpepoch;
      /* P1（R13）：在途交易镜像——下注 upsert / 结算·退款·恢复 remove */
      if (res.txn && res.txn.id) m.pendingOps = { upsert: [res.txn] };
      else if (res.txnId) m.pendingOps = { remove: [res.txnId] };
      else if (Array.isArray(res.closedIds) && res.closedIds.length) m.pendingOps = { remove: res.closedIds };   /* P1（R14）：整局关闭清 pending */
      else if (Array.isArray(res.refundedIds) && res.refundedIds.length) m.pendingOps = { remove: res.refundedIds };
      self._mirrorFrom(m);
      self._touchHb();
      /* P2（R22）：每 100 次写操作触发一次历史归档维护（log 滚动 + 超过保留期的终态交易入冷表）；
         不阻塞当前操作，失败忽略（下次重试）。 */
      self._opsSinceArchive = (self._opsSinceArchive || 0) + 1;
      if (self._opsSinceArchive >= 100 && self._store && self._store.archiveHistory) {
        self._opsSinceArchive = 0;
        try { self._store.archiveHistory({}).catch(function () {}); } catch (eArc) {}
      }
      /* P2-D（R8）：广播统一携带奖池状态（广播只是刷新信号，IDB 是权威数据源） */
      notifyOthers(self.game, { credits: m.credits, card: (m.card != null) ? m.card : self.cardBalance(), seq: m.seq,
                                jackpot: res.jackpot, jpepoch: res.jpepoch });
      /* P2（R13）：settlements **增量**镜像——只并入本次事务写出的条目，
         不再每次全量 listSettlements（随局数增长成本失控）。 */
      var inc = null;
      if (res.claimRec && res.claimRec.key) { inc = inc || {}; inc[res.claimRec.key] = res.claimRec.val; }
      if (res.skey && res.settlement) { inc = inc || {}; inc[res.skey] = res.settlement; }
      if (inc) self._mirrorSettlementsToState(inc);
      return Promise.resolve(res);
    }
    return this._store.snapshot().then(function (snap) {
      self._mirrorFrom(snap);
      notifyOthers(self.game, snap);
      return res;
    });
  };

  /* P2（R14）：读取某整局结算的权威金额（roundKey = bonusId#idx 或注金 id）→ {total,...} | null。
     恢复时据此补齐统计，不直接用 pending.win（可能含未成功认领的奖池金额）。 */
  Wallet.prototype.roundSettlement = function (roundKey) {
    var self = this;
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store) {
        return self._store.getRoundSettlement(self.game, roundKey).catch(function () { return null; });
      }
      var skey = self.game + "|" + roundKey;
      var rec = self._settleGet(skey);
      return (rec != null) ? rec : null;
    }).catch(function () { return null; });
  };

  /* P2-B（R17）：最近已结算的注金交易（付费下注统计崩溃恢复）→ [{id, amount, t}] */
  Wallet.prototype.recentSettled = function (limit) {
    var self = this;
    limit = Math.max(1, Math.floor(limit || 50));
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store && self._store.listRecentSettled) {
        return self._store.listRecentSettled(self.game, limit).catch(function () { return []; });
      }
      var st = self._legacyEnsure();
      var j = st.journal || [], hasTxn = {}, out = [];
      for (var i = 0; i < j.length; i++) if (j[i] && j[i].id && j[i].type === "BET") hasTxn[j[i].id] = 1;
      for (var k = j.length - 1; k >= 0 && out.length < limit; k--) {
        var e = j[k];
        if (!e || e.type !== "SETTLE" || e.status !== "SETTLED" || !(e.amount > 0)) continue;
        /* 只取注金交易对应的结算（免费转/整局由 pending 路径负责，避免重复计） */
        var isPaid = (e.round != null) ? (e.round === e.id) : !!hasTxn[e.id];
        if (!isPaid) continue;
        out.push({ id: e.id, amount: e.amount, t: e.t || 0 });
      }
      return out;
    }).catch(function () { return []; });
  };

  /* P2（R18）：待统计事件队列——结算事务成功时同事务写入，统计落盘后 ack。
     {id, game, amount, t}；IDB 后端读 winEvents 表，legacy 读独立键/内存态。 */
  Wallet.prototype.listWinEvents = function (limit) {
    var self = this;
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store && self._store.listWinEvents) {
        return self._store.listWinEvents(self.game, limit).catch(function () { return []; });
      }
      var st = self._legacyEnsure();
      var all = [];
      var q = st.winEvents || {};
      for (var k in q) {
        var e = q[k];
        if (e && e.id && (!self.game || e.game === self.game)) all.push(e);
      }
      all.sort(function (a, b) { return (a.t || 0) - (b.t || 0); });
      if (limit && all.length > limit) all = all.slice(0, limit);
      return all;
    }).catch(function () { return []; });
  };

  /* 统计事件已被事件账本确认计入后调用；返回 true 表示队列项已移除（或本就不存在） */
  Wallet.prototype.ackWinEvent = function (id) {
    var self = this;
    if (id == null) return Promise.resolve(false);
    id = String(id);
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store && self._store.ackWinEvent) {
        return self._store.ackWinEvent(id).then(function () { return true; }).catch(function () { return false; });
      }
      return self._locked(function () {
        self._sync();
        var st = self._legacyEnsure();
        if (!st.winEvents || !st.winEvents[id]) return true;
        delete st.winEvents[id];
        if (!self._commitLegacy()) { self._legacyDiscard(); return false; }
        return true;
      }).then(function (r) { return r === true; });
    }).catch(function () { return false; });
  };

  /* P2（R25）：legacy 结算幂等记录权威查询——热表 → 热独立键 → 归档独立键。
     归档记录同样能识别已结算，旧结算重放不会重复入账。 */
  Wallet.prototype._settleGet = function (skey) {
    if (!skey) return null;
    var st = this._legacyEnsure();
    if (st.settlements && st.settlements[skey] != null) return st.settlements[skey];
    try {
      var h = localStorage.getItem(SKEY_P + encodeURIComponent(skey));
      if (h != null) { var hv = JSON.parse(h); if (hv != null) return hv; }
    } catch (e1) {}
    try {
      var a = localStorage.getItem(ARCKEY_P + encodeURIComponent(skey));
      if (a != null) { var av = JSON.parse(a); if (av != null) return av; }
    } catch (e2) {}
    try {
      var sv = _sealGet(_settleHash(skey));
      if (sv != null) return sv;
    } catch (e3) {}
    return null;
  };

  /* P1（R12）：把 IDB settlements 合并进统一单键镜像（不覆盖更旧/更少）。
     P2（R14）：写入失败不再完全静默——记 _settleMirrorFail 计数并告警（长期容量治理见计划文档）。 */
  Wallet.prototype._mirrorSettlementsToState = function (ss) {
    if (!ss || typeof ss !== "object") return false;
    var ok = true;
    /* P1（R15）：每条幂等记录独立键——跨标签页并发写不同 roundKey 互不覆盖；
       即使单键 JSON 合并被后写者覆盖，独立键仍在，降级时可完整恢复。 */
    for (var k in ss) {
      try { localStorage.setItem(SKEY_P + encodeURIComponent(k), JSON.stringify(ss[k])); }
      catch (eW) {
        ok = false;
        this._settleMirrorFail = (this._settleMirrorFail || 0) + 1;
        if (typeof console !== "undefined" && console.warn)
          console.warn("[wallet] settlement 独立键写入失败（可能超配额）:", eW && eW.name);
      }
    }
    /* 兼容：尽力合并进单键状态（旧读取方）；失败不影响独立键镜像 */
    try {
      var cur = null;
      try { cur = JSON.parse(localStorage.getItem(STATE_KEY)); } catch (e) {}
      if (cur && cur.v === 2) {
        var merged = cur.settlements && typeof cur.settlements === "object" ? cur.settlements : {};
        for (var k2 in ss) merged[k2] = ss[k2];
        /* P2（R25）：单键只保留最近热表（避免全量 settlements 反复序列化膨胀配额） */
        cur.settlements = _settleHotSplit(merged, SETTLE_HOT_MAX).hot;
        localStorage.setItem(STATE_KEY, JSON.stringify(cur));
      }
    } catch (e2) {}
    if (!ok) this._mirrorDegraded = true;
    return ok;
  };

  /* ================= P1（R18）：legacy 互斥锁 =================
   * 只用 Web Locks（同源跨标签页真正的互斥）；不可用或请求异常时返回 undefined，
   * 调用方按 fail-closed 处理（bet→null、settle/closeRound 等 reject）。
   * 绝不使用 localStorage「写入后读回」的伪锁——那不是原子 test-and-set。 */
  Wallet.prototype._locked = function (fn) {
    if (typeof navigator === "undefined" || !navigator.locks ||
        typeof navigator.locks.request !== "function") {
      return Promise.resolve(undefined);
    }
    return navigator.locks.request(LEGACY_LOCK, { mode: "exclusive" }, function () {
      return Promise.resolve().then(fn);
    }).catch(function () { return undefined; });
  };

  Wallet.prototype._notifyLegacy = function () {
    var st = this._st;
    /* P2（R10）：legacy 广播同样带奖池状态（广播只是刷新信号） */
    notifyOthers(this.game, { credits: this.balance(), card: this.cardBalance(),
                              jackpot: st && st.jackpot, jpepoch: st && st.jpepoch });
  };

  /* 从权威账本刷新镜像与余额视图（视图刷新统一入口；不会回退镜像） */
  Wallet.prototype.refresh = function () {
    var self = this;
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store) {
        return self._store.balances().then(function (b) {
          self._mirrorFrom(b);
          /* P2（R9）：refresh 统一返回奖池状态，页面据此刷新视图 */
          return { credits: self.balance(), card: self.cardBalance(),
                   jackpot: b.jackpot, jpepoch: b.jpepoch };
        });
      }
      /* P2（R10）：legacy 分支先丢弃缓存重读单键状态——否则收到广播后仍读到
         本标签页缓存的旧奖池/旧世代（localStorage 无 IDB 事务，广播只是刷新信号）。 */
      self._sync();
      var st = self._legacyEnsure();
      return { credits: self.balance(), card: self.cardBalance(),
               jackpot: st.jackpot, jpepoch: Math.max(0, Math.floor(st.jpepoch || 0)) };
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
  };

  function idOf(tx) {
    if (!tx) return null;
    return (typeof tx === "string") ? tx : (tx.id || null);
  }

  /* ================= 公开 API（异步） ================= */

  Wallet.prototype.bet = function (amount) {
    var self = this;
    amount = Math.floor(amount);
    if (!(amount > 0)) return Promise.resolve(null);
    return this.ready.then(function () {
      /* P2（R15）：在途镜像写入失败（配额等）→ 拒绝开启新资金操作，不产生无法恢复的注单 */
      if (self._mirrorDegraded) return null;
      if (self.backend === "idb") {
        return self._store.bet(amount, self.game).then(function (r) {
          return self._afterIdb(r).then(function () {
            if (!r.ok) return null;
            if (self._mirrorDegraded && r.txn && r.txn.id) {
              /* P1（R16）：降级镜像证据写入失败 → 立即安全退款（当前注单不留半截状态） */
              return self._store.refund(r.txn.id, self.game).catch(function () {}).then(function () { return null; });
            }
            return r.txn;
          });
        });
      }
      return self._locked(function () { self._sync(); var _r = self._legacyBet(amount); self._notifyLegacy(); return _r; })
          .then(function (r) { return (r === undefined) ? null : r; });   /* 拿不到锁：视同余额不足走退款路径 */
    });
  };

  Wallet.prototype.stake = function (amount) {
    var self = this;
    amount = Math.floor(amount);
    if (!(amount > 0)) return Promise.resolve(null);
    return this.ready.then(function () {
      if (self._mirrorDegraded) return null;   /* P1（R16）：镜像证据不可写 → 拒绝新资金操作 */
      if (self.backend === "idb") {
        return self._store.stake(amount, self.game).then(function (r) {
          return self._afterIdb(r).then(function () {
            if (!r.ok) return null;
            if (self._mirrorDegraded && r.txn && r.txn.id) {
              return self._store.refund(r.txn.id, self.game).catch(function () {}).then(function () { return null; });
            }
            return r.txn;
          });
        });
      }
      return self._locked(function () { self._sync(); var _r = self._legacyStake(amount); self._notifyLegacy(); return _r; })
          .then(function (r) { return (r === undefined) ? null : r; });
    });
  };

  /* P1（R18）：持久化失败不得静默当成功——旧数值接口在 persist_failed/lock_failed
     时明确 reject；页面应优先使用 *Tx/结果接口确认 ok 或 already==="settled"。 */
  function _persistFailed(r) {
    return !!(r && r.ok === false &&
      (r.already === "persist_failed" || r.already === "lock_failed" || r.already === "idb_blocked"));
  }
  function _rejectIfPersistFail(r, api) {
    if (_persistFailed(r)) throw new Error(api + ": " + r.already);
    return r;
  }

  /* P2（R15/R18）：返回完整结算结果 {ok, already, balance, txnId, settlement}——
     页面据此确认普通奖金确已入账。 */
  Wallet.prototype.settleTx = function (tx, payout) {
    var self = this;
    payout = Math.max(0, Math.floor(payout || 0));
    return this.ready.then(function () {
      var id = idOf(tx);
      if (self.backend === "idb") {
        if (!id) return { ok: false, already: "missing", balance: self.balance(), txnId: null };
        return self._store.settle(id, payout, self.game).then(function (r) {
          return self._afterIdb(r).then(function () {
            if (tx && typeof tx === "object") tx.status = r.ok ? "SETTLED" : (r.already && r.already !== "missing" ? r.already : tx.status);
            var out = { ok: !!(r && r.ok === true), already: (r && r.already) ? r.already : null,
                        balance: (r && r.balance != null) ? r.balance : self.balance(), txnId: id };
            if (r && r.error) out.error = r.error;
            if (r && r.possible) out.possible = true;
            if (r && r.settlement) out.settlement = r.settlement;
            return out;
          });
        });
      }
      return self._locked(function () {
        self._sync();
        var r = self._legacySettleResult(tx, payout);
        self._notifyLegacy();
        return r;
      }).then(function (r) {
        return (r === undefined) ? { ok: false, already: "lock_failed", balance: self.balance(), txnId: id } : r;
      });
    });
  };

  /* 兼容数值返回：普通拒绝（missing/already）仍返回持久化余额；持久化失败 reject */
  Wallet.prototype.settle = function (tx, payout) {
    var self = this;
    return this.settleTx(tx, payout).then(function (r) {
      _rejectIfPersistFail(r, "settle");
      return (r && r.balance != null) ? r.balance : self.balance();
    });
  };

  Wallet.prototype.settleById = function (id, payout) {
    return this.settle(id, payout);
  };

  /* P1（R18）：退款结果接口 {ok, already, balance, txnId} */
  Wallet.prototype.refundTx = function (tx) {
    var self = this;
    return this.ready.then(function () {
      var id = idOf(tx);
      if (self.backend === "idb") {
        if (!id) return { ok: false, already: "missing", balance: self.balance(), txnId: null };
        return self._store.refund(id, self.game).then(function (r) {
          return self._afterIdb(r).then(function () {
            if (tx && typeof tx === "object") tx.status = r.ok ? "REFUNDED" : (r.already && r.already !== "missing" ? r.already : tx.status);
            return { ok: !!(r && r.ok === true), already: (r && r.already) ? r.already : null,
                     balance: (r && r.balance != null) ? r.balance : self.balance(), txnId: id,
                     error: (r && r.error) ? r.error : undefined,
                     possible: (r && r.possible) || undefined };
          });
        });
      }
      return self._locked(function () {
        self._sync();
        var r = self._legacyRefundResult(tx);
        self._notifyLegacy();
        return r;
      }).then(function (r) {
        return (r === undefined) ? { ok: false, already: "lock_failed", balance: self.balance(), txnId: id } : r;
      });
    });
  };

  Wallet.prototype.refund = function (tx) {
    var self = this;
    return this.refundTx(tx).then(function (r) {
      _rejectIfPersistFail(r, "refund");
      return (r && r.balance != null) ? r.balance : self.balance();
    });
  };

  Wallet.prototype.refundById = function (id) {
    return this.refund(id);
  };

  /* ================= P1-3（R5）：老虎机 JACKPOT 并入原子账本 =================
   * 下注（扣款+奖池累积）、退款（退回+奖池回滚）、结算（派彩+奖池派发+登记）
   * 各为单个 IDB 事务；legacy 后端在短租约锁内做内存态原子落盘（降级口径同其它方法）。 */

  /* 老虎机下注：opt = { jpBase, jpMax, rate }。返回 {ok, txn, balance, jackpot, jpAdded} | null。 */
  Wallet.prototype.slotBet = function (amount, opt) {
    var self = this;
    amount = Math.floor(amount);
    opt = opt || {};
    if (!(amount > 0)) return Promise.resolve(null);
    return this.ready.then(function () {
      if (self._mirrorDegraded) return null;   /* P2（R15）：恢复证据不可写 → 拒绝新下注 */
      if (self.backend === "idb") {
        return self._store.slotBet(amount, self.game, opt).then(function (r) {
          return self._afterIdb(r).then(function () {
            if (!r.ok) return null;
            if (self._mirrorDegraded && r.txn && r.txn.id) {
              /* P1（R16）：镜像证据失败 → 立即退款并回滚奖池份额 */
              return self._store.slotRefund(r.txn.id, self.game).catch(function () {}).then(function () { return null; });
            }
            return r;
          });
        });
      }
      return self._locked(function () {
        self._sync();
        var r = self._legacySlotBet(amount, opt);
        self._notifyLegacy();
        return r;
      }).then(function (r) {
        /* P1（R19）：与 IDB 分支统一契约——失败（余额不足/持久化失败/锁失败）一律 null，
           绝不把 {ok:false} 对象当成功交给页面（否则页面继续旋转且无真实扣款） */
        if (r === undefined || !r || r.ok !== true || !r.txn || !r.txn.id) return null;
        return r;
      });
    });
  };

  /* 老虎机退款（含奖池回滚）：与 slotBet 成对。返回 {ok, balance, jackpot} | null。 */
  Wallet.prototype.slotRefund = function (id) {
    var self = this;
    if (!id) return Promise.resolve(null);
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.slotRefund(id, self.game).then(function (r) {
          return self._afterIdb(r).then(function () { return r.ok ? r : null; });
        });
      }
      return self._locked(function () {
        self._sync();
        var r = self._legacySlotRefund(id);
        self._notifyLegacy();
        return r;
      }).then(function (r) {
        /* P1（R19）：legacy 与 IDB 同契约——只有 ok===true 才视为退款成功，失败返回 null */
        return (r === undefined || !r || r.ok !== true) ? null : r;
      });
    });
  };

  /* 老虎机结算（含奖池派发 + 可选注金流水）：opt = { jpPay, jpBase, jackpotTarget }。
     id 可为 null（免费转无注金流水），此时只做派彩 + 奖池派发，不做交易状态流转。
     返回 {ok, balance, jackpot}（no-op 时 ok=false）。 */
  Wallet.prototype.slotSettle = function (id, payout, roundKey, opt) {
    var self = this;
    payout = Math.max(0, Math.floor(payout || 0));
    opt = opt || {};
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.slotSettle(id, payout, self.game, roundKey, opt).then(function (r) {
          return self._afterIdb(r).then(function () { return r; });
        });
      }
      return self._locked(function () {
        self._sync();
        var r = self._legacySlotSettle(id, payout, roundKey, opt);
        self._notifyLegacy();
        return r;
      }).then(function (r) { return (r === undefined) ? null : r; });
    });
  };

  /* 读取奖池权威值（IDB accounts.jackpot；缺失返回 null，由调用方用池底兜底）。 */
  Wallet.prototype.jackpot = function () {
    var self = this;
    return this.ready.then(function () {
      if (self.backend === "idb") return self._store.getJackpot();
      return Promise.resolve(self._legacyEnsure().jackpot != null ? self._legacyEnsure().jackpot : null);
    });
  };

  /* P2（R9）：公共设池接口（双后端）——页面不得直访内部 _store。
     修改奖池 = 开新世代（与 IDB setJackpot 同语义），legacy 同步内存态并落盘。 */
  Wallet.prototype.setJackpot = function (value) {
    var self = this;
    value = Math.max(0, Math.floor(value || 0));
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.setJackpot(value).then(function () {
          /* P2（R10）：统一走 _afterIdb 广播奖池状态（无 seq 时快照刷新） */
          return self._afterIdb({ jackpot: value }).then(function () { return value; });
        });
      }
      return self._locked(function () {
        /* P2（R10）：锁内先重读单键状态再推进世代，避免基于旧 _st 缓存递增 */
        self._sync();
        var st = self._legacyEnsure();
        st.jackpot = value;
        st.jpepoch = Math.max(0, Math.floor(st.jpepoch || 0)) + 1;
        if (!self._commitLegacy()) {
          self._legacyDiscard();
          return Promise.reject(new Error("setJackpot: legacy 持久化失败"));
        }
        self._notifyLegacy();
        return value;
      }).then(function (r) {
        if (r === undefined) throw new Error("setJackpot: legacy 锁获取失败");   /* 锁失败明确报错，不假装成功 */
        return r;
      });
    });
  };

  /* P1-A（R8）：奖池权威状态（值 + 世代）——页面派发认领需携带所观察的世代 */
  Wallet.prototype.jackpotState = function () {    var self = this;
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.balances().then(function (b) {
          return { jackpot: b.jackpot, jpepoch: b.jpepoch };
        });
      }
      var st = self._legacyEnsure();
      return { jackpot: (st.jackpot != null) ? st.jackpot : null, jpepoch: Math.max(0, Math.floor(st.jpepoch || 0)) };
    });
  };

  /* P1-3（R5）：首次迁移——账本无奖池时用 seed 播种（幂等），返回权威值。
     legacy 后端把 seed 写入内存态（若尚未有值）。 */
  Wallet.prototype.ensureJackpot = function (seed) {
    var self = this;
    seed = Math.max(0, Math.floor(seed || 0));
    return this.ready.then(function () {
      if (self.backend === "idb") return self._store.ensureJackpot(seed);
      /* P2（R19）：legacy 初始化必须与普通资金操作共用 Web Locks，并在锁内重读最新状态——
         否则旧页面缓存的 _st 可能把另一页刚完成的下注/余额整体覆盖回旧快照。 */
      return self._locked(function () {
        self._sync();
        var st = self._legacyEnsure();
        if (st.jackpot === undefined || st.jackpot === null) {
          st.jackpot = seed;
          if (!self._commitLegacy()) {
            self._legacyDiscard();
            return Promise.reject(new Error("ensureJackpot: legacy 持久化失败"));
          }
        }
        self._notifyLegacy();
        return Math.max(0, Math.floor(st.jackpot));
      }).then(function (r) {
        if (r === undefined) throw new Error("ensureJackpot: legacy 锁获取失败");
        return r;
      });
    });
  };

  /* P1（R11）：免费转序号原子认领（双后端统一接口；legacy 走短租约锁）。
     返回 {ok:true}|{ok:false,already:"claimed"}；失败时**不得**取随机数。 */
  Wallet.prototype.claimBonusSpin = function (bonusId, idx, ttlMs) {
    var self = this;
    return this.ready.then(function () {
      var rkLock = "bonus|" + bonusId + ((idx === "" || idx == null) ? "" : "#" + idx);
      if (self.backend === "idb") {
        /* P1（R16）：检查 + 认领 + 镜像写入全程在同一把跨页面锁内（与 legacy 分支共用） */
        return withClaimLock(rkLock, function () {
          var ttl15 = Math.max(1000, +ttlMs || 15000);
          var ext15 = null;
          try { ext15 = JSON.parse(localStorage.getItem(SKEY_P + encodeURIComponent(rkLock))); } catch (e15) {}
          if (ext15 && ext15.type === "bonus_claim") {
            if (ext15.done === true)
              return { ok: false, already: "settled", by: ext15.tab, backend: "legacy" };
            if (ext15.tab !== self._tabId && Date.now() - (ext15.t || 0) < ((ext15.ttl != null) ? ext15.ttl : ttl15))
              return { ok: false, already: "claimed", by: ext15.tab, backend: "legacy" };
          }
          return self._store.claimBonusSpin(bonusId, idx, self._tabId, ttlMs).then(function (r15) {
            /* P1（R17）：认领记录必须镜像成功——共享镜像写失败则释放 IDB 认领并 fail-closed，
               否则混合后端另一页看不到本页认领记录，可能重复认领同一转。 */
            if (r15 && r15.ok === true && r15.skey && r15.settlement) {
              var _o = {}; _o[r15.skey] = r15.settlement;
              var _mOk = self._mirrorSettlementsToState(_o);
              if (!_mOk) {
                return self._store.finishBonusSpin(bonusId, idx, self._tabId, "release").catch(function () {}).then(function () {
                  return { ok: false, already: "mirror_failed", balance: self.balance() };
                });
              }
            }
            return r15;
          });
        });
      }
      return self._locked(function () {
        return withClaimLock(rkLock, function () {
          /* 锁内重新读取最新状态（含 IDB 页面镜像的独立键认领记录） */
          self._sync();
          var st = self._legacyEnsure();
          st.settlements = st.settlements || {};
          var key = rkLock, now = Date.now();
          var ttl = Math.max(1000, +ttlMs || 15000);
          var cur = self._settleGet(key);
          /* P1（R12）：done 永久有效——不论标签页/租约是否过期，都不能再认领 */
          if (cur && cur.type === "bonus_claim" && cur.done === true)
            return { ok: false, already: "settled", by: cur.tab };
          if (cur && cur.type === "bonus_claim" && cur.tab !== self._tabId && now - (cur.t || 0) < ((cur.ttl != null) ? cur.ttl : ttl))
            return { ok: false, already: "claimed", by: cur.tab };
          var tok = ((cur && typeof cur.tok === "number") ? cur.tok : 0) + 1;   /* P1/R12：fencing token */
          st.settlements[key] = { type: "bonus_claim", bonusId: bonusId, idx: idx,
                                  tab: self._tabId, tok: tok, t: now, ttl: ttl };
          if (!self._commitLegacy()) { return { ok: false, already: "persist_failed", balance: self.balance() }; }
          return { ok: true, tab: self._tabId, tok: tok, t: now };
        });
      }).then(function (r) { return (r === undefined) ? { ok: false, already: "lock_failed" } : r; });
    });
  };

  Wallet.prototype.finishBonusSpin = function (bonusId, idx, mode) {
    var self = this;
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.finishBonusSpin(bonusId, idx, self._tabId, mode).then(function (r) {
          if (r && r.ok === true) {
            /* P1（R15）：done/release 同步到独立键——混合后端页面据此判定已结算/可接管 */
            var rk = "bonus|" + bonusId + ((idx === "" || idx == null) ? "" : "#" + idx);
            if (mode === "done") {
              var rec = null;
              try { rec = JSON.parse(localStorage.getItem(SKEY_P + encodeURIComponent(rk))); } catch (e) {}
              if (!rec) rec = { type: "bonus_claim", bonusId: bonusId, idx: idx, tab: self._tabId };
              rec.done = true;
              var o = {}; o[rk] = rec;
              self._mirrorSettlementsToState(o);
            } else {
              try { localStorage.removeItem(SKEY_P + encodeURIComponent(rk)); } catch (e2) {}
              try { localStorage.removeItem(ARCKEY_P + encodeURIComponent(rk)); } catch (e2a) {}
              try {
                var cur = JSON.parse(localStorage.getItem(STATE_KEY));
                if (cur && cur.v === 2 && cur.settlements) {
                  delete cur.settlements[rk];
                  localStorage.setItem(STATE_KEY, JSON.stringify(cur));
                }
              } catch (e3) {}
            }
          }
          return r;
        });
      }
      return self._locked(function () {
        self._sync();
        var st = self._legacyEnsure();
        st.settlements = st.settlements || {};
        var key = "bonus|" + bonusId + ((idx === "" || idx == null) ? "" : "#" + idx), cur = self._settleGet(key);
        if (!cur || cur.tab !== self._tabId) return { ok: false, already: "not_owner" };
        if (mode === "done") {
          st.settlements[key] = { type: "bonus_claim", bonusId: bonusId, idx: idx,
                                  tab: self._tabId, t: cur.t, done: true };
        } else {
          delete st.settlements[key];
          /* P2-C（R16）/R25：release 必须删除热独立键与归档键（否则 _legacyEnsure 会把旧认领合并回来） */
          try { localStorage.removeItem(SKEY_P + encodeURIComponent(key)); } catch (eR) {}
          try { localStorage.removeItem(ARCKEY_P + encodeURIComponent(key)); } catch (eRa) {}
          try {
            var cs = JSON.parse(localStorage.getItem(STATE_KEY));
            if (cs && cs.v === 2 && cs.settlements && cs.settlements[key]) {
              delete cs.settlements[key];
              localStorage.setItem(STATE_KEY, JSON.stringify(cs));
            }
          } catch (eS) {}
        }
        if (!self._commitLegacy()) return { ok: false, already: "persist_failed" };
        return { ok: true };
      }).then(function (r) { return (r === undefined) ? { ok: false, already: "lock_failed" } : r; });
    });
  };

  /* P1（R18）：整局收口结果接口 {ok, already, balance, closedIds, skey, settlement} */
  Wallet.prototype.closeRoundTx = function (ids, totalReturn, roundKey) {
    var self = this;
    ids = ids || [];
    totalReturn = Math.max(0, Math.floor(totalReturn || 0));
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.closeRound(ids, totalReturn, self.game, roundKey).then(function (r) {
          return self._afterIdb(r).then(function () {
            var out = { ok: !!(r && r.ok === true), already: (r && r.already) ? r.already : null,
                        balance: (r && r.balance != null) ? r.balance : self.balance(),
                        closedIds: (r && Array.isArray(r.closedIds)) ? r.closedIds : [] };
            if (r && r.skey) out.skey = r.skey;
            if (r && r.error) out.error = r.error;
            if (r && r.possible) out.possible = true;
            if (r && r.settlement) out.settlement = r.settlement;
            return out;
          });
        });
      }
      return self._locked(function () {
        self._sync();
        var r = self._legacyCloseRoundResult(ids, totalReturn, roundKey);
        self._notifyLegacy();
        return r;
      }).then(function (r) {
        return (r === undefined) ? { ok: false, already: "lock_failed", balance: self.balance(), closedIds: [] } : r;
      });
    });
  };

  /* 兼容数值返回：持久化/锁失败 reject */
  Wallet.prototype.closeRound = function (ids, totalReturn, roundKey) {
    var self = this;
    return this.closeRoundTx(ids, totalReturn, roundKey).then(function (r) {
      _rejectIfPersistFail(r, "closeRound");
      return (r && r.balance != null) ? r.balance : self.balance();
    });
  };

  /* P2-5：每次资金操作后刷新本游戏心跳（另一标签页 recover 据此拦截） */
  Wallet.prototype._touchHb = function () {
    try { localStorage.setItem("slot_hb_" + this.game, JSON.stringify({ tab: this._tabId, t: Date.now() })); } catch (e) {}
  };

  /* P2-5（R5）：公开心跳入口——页面在「活动状态」下定期续期（默认 4s），
     让另一标签页的 recover 能持续识别"本游戏仍有活跃会话"。
     返回一个停止函数；页面隐藏时也可手动停/续。 */
  Wallet.prototype.heartbeat = function () {
    var self = this;
    this._touchHb();
    if (this._hbTimer) return function () {};
    this._hbTimer = setInterval(function () { self._touchHb(); }, 4000);
    return function () {
      if (self._hbTimer) { clearInterval(self._hbTimer); self._hbTimer = null; }
    };
  };

  /* P2-5（R5）：recover 默认租约——页面不再需要每处记得传 activeWindowMs。
     默认 12s：与页面 4s 心跳间隔 + 余量匹配（心跳丢失最多 ~12s 内仍受保护）。 */
  var DEFAULT_ACTIVE_WINDOW_MS = 12000;

  /* P1（R19）：恢复结果对象 {ok, count, balance, already?, jackpot?, jpepoch?}——
     ok:false/lock_failed 与「确实没有可恢复交易(count:0)」明确区分。 */
  Wallet.prototype.recoverTx = function (opt) {
    var self = this;
    opt = opt || {};
    if (opt.activeWindowMs == null) opt.activeWindowMs = DEFAULT_ACTIVE_WINDOW_MS;
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.recover(opt.game, opt.minAgeMs, opt.skipIds, self._tabId,
                                   opt.activeWindowMs).then(function (r) {
          /* P1-1（R6）：把本次恢复的权威奖池值留存，供老虎机页据此刷新视图 */
          self.lastRecover = r || null;
          if (r && r.jackpot != null) self.lastRecoverJackpot = r.jackpot;
          return self._afterIdb(r).then(function () {
            var out = { ok: true, already: null, count: (r && r.count) || 0,
                        balance: (r && r.balance != null) ? r.balance : self.balance() };
            if (r && r.jackpot != null) out.jackpot = r.jackpot;
            if (r && r.jpepoch != null) out.jpepoch = r.jpepoch;
            return out;
          });
        });
      }
      return self._locked(function () {
        self._sync();
        var r = self._legacyRecoverResult(opt);
        self._notifyLegacy();
        return r;
      }).then(function (r) {
        return (r === undefined) ? { ok: false, already: "lock_failed", count: 0, balance: self.balance() } : r;
      });
    });
  };

  /* 兼容数值返回：锁失败/持久化失败明确 reject，不再用 0 掩盖未执行 */
  Wallet.prototype.recover = function (opt) {
    return this.recoverTx(opt).then(function (r) {
      if (r && r.ok === false && (r.already === "lock_failed" || r.already === "persist_failed" || r.already === "idb_blocked"))
        throw new Error("recover: " + r.already);
      return (r && r.count) || 0;
    });
  };

  Wallet.prototype.byId = function (id) {
    var self = this;
    if (id == null) return Promise.resolve(null);
    return this.ready.then(function () {
      if (self.backend === "idb") return self._store.getTxn(id);
      return Promise.resolve(self._legacyById(id));
    });
  };

  /* P1（R19）：直接调整积分结果对象 {ok, already, balance} */
  Wallet.prototype.adjustTx = function (delta, type) {
    var self = this;
    delta = Math.floor(delta);
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.adjust(delta, type || "ADJUST", self.game).then(function (r) {
          return self._afterIdb(r).then(function () {
            return { ok: !!(r && r.ok === true), already: (r && r.ok === false) ? "insufficient" : null,
                     balance: (r && r.balance != null) ? r.balance : self.balance() };
          });
        });
      }
      return self._locked(function () {
        self._sync();
        var r = self._legacyAdjustResult(delta);
        self._notifyLegacy();
        return r;
      }).then(function (r) {
        return (r === undefined) ? { ok: false, already: "lock_failed", balance: self.balance() } : r;
      });
    });
  };

  /* 兼容数值返回：普通拒绝（余额不足）仍返回持久化余额；锁/持久化失败 reject */
  Wallet.prototype.adjust = function (delta, type) {
    var self = this;
    return this.adjustTx(delta, type).then(function (r) {
      _rejectIfPersistFail(r, "adjust");
      return (r && r.balance != null) ? r.balance : self.balance();
    });
  };

  /* P1-1（R5）：幂等积分调整 → Promise<balance>。
     settlementId 为整局结算的唯一编号；同一编号重复调用一律 no-op（不重复加钱）。
     旧档无交易 id 的派彩走这里，即使「入账成功但结算标志未落盘」后崩溃，
     恢复时携同一 settlementId 重放也不会重复派彩。 */
  /* P1（R18）：幂等调整结果接口 {ok, already, balance, skey, settlement} */
  Wallet.prototype.adjustOnceTx = function (settlementId, amount, type) {
    var self = this;
    amount = Math.floor(amount || 0);
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.adjustOnce(settlementId, amount, type || "ADJUST", self.game).then(function (r) {
          return self._afterIdb(r).then(function () {
            var out = { ok: !!(r && r.ok === true), already: (r && r.already) ? r.already : null,
                        balance: (r && r.balance != null) ? r.balance : self.balance() };
            if (r && r.skey) out.skey = r.skey;
            if (r && r.error) out.error = r.error;
            if (r && r.possible) out.possible = true;
            if (r && r.settlement) out.settlement = r.settlement;
            return out;
          });
        });
      }
      return self._locked(function () {
        self._sync();
        var r = self._legacyAdjustOnceResult(settlementId, amount, type);
        self._notifyLegacy();
        return r;
      }).then(function (r) {
        return (r === undefined) ? { ok: false, already: "lock_failed", balance: self.balance() } : r;
      });
    });
  };

  /* 兼容数值返回：持久化/锁失败 reject */
  Wallet.prototype.adjustOnce = function (settlementId, amount, type) {
    var self = this;
    return this.adjustOnceTx(settlementId, amount, type).then(function (r) {
      _rejectIfPersistFail(r, "adjustOnce");
      return (r && r.balance != null) ? r.balance : self.balance();
    });
  };

  /* P1（R19）：直接设定积分结果对象 {ok, already, balance} */
  Wallet.prototype.setToTx = function (target, type) {
    var self = this;
    target = Math.max(0, Math.floor(target));
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.setTo(target, type || "TOPUP", self.game).then(function (r) {
          return self._afterIdb(r).then(function () {
            return { ok: !!(r && r.ok !== false), already: null,
                     balance: (r && r.balance != null) ? r.balance : self.balance() };
          });
        });
      }
      return self._locked(function () {
        self._sync();
        var r = self._legacySetToResult(target);
        self._notifyLegacy();
        return r;
      }).then(function (r) {
        return (r === undefined) ? { ok: false, already: "lock_failed", balance: self.balance() } : r;
      });
    });
  };

  /* 兼容数值返回：锁/持久化失败 reject */
  Wallet.prototype.setTo = function (target, type) {
    var self = this;
    return this.setToTx(target, type).then(function (r) {
      _rejectIfPersistFail(r, "setTo");
      return (r && r.balance != null) ? r.balance : self.balance();
    });
  };

  /* 卡↔积分原子互转：dir="in" 积分→卡；dir="out" 卡→积分（amount 省略=全部取出）
     → Promise<{ok, credits, card, amount?}> */
  Wallet.prototype.transferCard = function (dir, amount) {
    var self = this;
    return this.ready.then(function () {
      if (self.backend === "idb") {
        return self._store.transferCard(dir, amount).then(function (r) {
          return self._afterIdb(r).then(function () {
            return { ok: r.ok, credits: self.balance(), card: self.cardBalance(), amount: r.amount };
          });
        });
      }
      return self._locked(function () { self._sync(); var _r = self._legacyTransferCard(dir, amount); self._notifyLegacy(); return _r; })
          .then(function (r) { return (r === undefined) ? { ok: false, credits: self.balance(), card: self.cardBalance() } : r; });
    });
  };

  /* ================= legacy 回退后端（原 localStorage 同步实现） ================= */

  Wallet.prototype._sync = function () {
    this._st = null;                       /* 丢弃内存态：下次操作从存储重读（兼容外部直改） */
    this.journal = loadJournal();
  };

  /* R35.4 P1-2：每次 legacy 操作前实时重读持久化镜像标记（代次 = 标记原文）。
     代次变化 → 重算 _mirrorBlocked 并废弃 _st/差分缓存：
       · 进入 rebuilding/invalid：已运行的旧 Legacy 实例立即阻断资金与幂等操作；
       · 回到 ready：旧实例丢弃旧内存 _st，下次 _legacyEnsure 从最新镜像重载，
         绝不用旧内存状态覆盖刚恢复的快照。
     未变化时代次命中（一次 getItem），开销可忽略。标记缺失 = 旧钱包兼容放行。 */
  Wallet.prototype._mvCheck = function () {
    var raw = null;
    try { raw = localStorage.getItem(MIRRORVALID_KEY); } catch (eMV3) { raw = "invalid"; }
    var gen = (raw === null) ? "absent" : raw;
    if (this._mvGen === gen) return !!this._mirrorBlocked;
    this._mvGen = gen;
    var s = _mvRead();
    this._mirrorBlocked = (s === "rebuilding" || s === "invalid");
    if (this._st) {
      this._st = null;
      this.journal = loadJournal();
      this._pendSynced = null;
      this._ssSynced = null;
      this._qSynced = null;
    }
    if (this._mirrorBlocked && typeof console !== "undefined" && console.warn)
      console.warn("[wallet] legacy 镜像有效性标记为 " + s + "（恢复未完成/不一致），资金变更与幂等判定已阻断");
    return !!this._mirrorBlocked;
  };

  /* legacy 内存状态懒加载：优先单键原子状态；缺失/损坏回退旧三键（升级兼容） */
  Wallet.prototype._legacyEnsure = function () {
    this._mvCheck();   /* 代次变化即废弃 _st（见上）——不能再无条件早退 */
    if (this._st) return this._st;
    var raw = null;
    try { raw = JSON.parse(localStorage.getItem(STATE_KEY)); } catch (e) {}
    if (raw && raw.v === 2 && isFinite(raw.credits)) {
      this.journal = Array.isArray(raw.journal) ? raw.journal : [];
      /* P1（R13/R15）：IDB 镜像的在途 PENDING 交易并入 journal——单键 + 独立键都收
         （独立键抗并发覆盖/配额，是主恢复证据）。 */
      var _ids = {};
      var _statById = {};
      this.journal.forEach(function (t) { if (t && t.id) { _ids[t.id] = 1; _statById[t.id] = t.status; } });
      var _rawPend = Array.isArray(raw.pending) ? raw.pending : [];
      for (var _pi = 0; _pi < _rawPend.length; _pi++) {
        var _pt = _rawPend[_pi];
        if (_pt && _pt.id && !_ids[_pt.id]) { this.journal.push(_pt); _ids[_pt.id] = 1; _statById[_pt.id] = _pt.status; }
      }
      /* P2（R26/R27）：单键状态中缺失的独立 PENDING 键 = 该笔提交晚于本快照（跨进程 localStorage
         部分可见或崩溃窗口）。若快照余额正好等于该笔 before，则补扣 difference（before→after），
         避免合并 PENDING 却不扣款导致后续下注/退款多出余额。链式多笔按 t 顺序逐笔对齐。
         P1（R27）：合并前必须查终态墓碑——已被 settle/refund 且裁出热表的交易若残留旧 PENDING 键，
         墓碑命中即清理该残留键，绝不重新导入为在途交易（否则 recover 会重复退款）。 */
      var _tomb = _tombLoad();
      var _standPend = _standalonePending();
      var _pendFix = [];
      for (var _spi = 0; _spi < _standPend.length; _spi++) {
        var _spt = _standPend[_spi];
        if (!_spt || !_spt.id) continue;
        if (_ids[_spt.id]) {
          /* 状态已列出该交易：若已是终态而独立键残留（崩溃窗口），直接自愈删除残留键 */
          if (_statById[_spt.id] && _statById[_spt.id] !== "PENDING") {
            try { localStorage.removeItem(PKEY_P + encodeURIComponent(_spt.id)); } catch (eR0) {}
          }
          continue;
        }
        if (_tomb[_spt.id] || _txnTerminalStored(_spt.id)) {
          /* 墓碑命中（或冷表/封存已是终态）：残留 PENDING 键不得重新导入 */
          try { localStorage.removeItem(PKEY_P + encodeURIComponent(_spt.id)); } catch (eR1) {}
          continue;
        }
        this.journal.push(_spt); _ids[_spt.id] = 1; _statById[_spt.id] = _spt.status; _pendFix.push(_spt);
      }
      var _cred0 = Math.max(0, Math.floor(raw.credits));
      if (_pendFix.length) {
        _pendFix.sort(function (a, b) { return (+(a.t || 0)) - (+(b.t || 0)); });
        for (var _pfi = 0; _pfi < _pendFix.length; _pfi++) {
          var _pf = _pendFix[_pfi];
          if (_pf && _pf.before != null && _pf.after != null &&
              isFinite(+_pf.before) && isFinite(+_pf.after) &&
              _cred0 === Math.floor(+_pf.before)) {
            _cred0 = Math.max(0, Math.floor(+_pf.after));
          }
        }
      }
      /* P1（R15）：settlements 以独立键为准（覆盖单键里的旧/被并发覆盖值） */
      var _ssRaw = (raw.settlements && typeof raw.settlements === "object") ? raw.settlements : {};
      var _ssStand = _standaloneSettlements();
      var _ssAll = {};
      for (var _sk in _ssRaw) _ssAll[_sk] = _ssRaw[_sk];
      for (var _sk2 in _ssStand) _ssAll[_sk2] = _ssStand[_sk2];
      this._st = { credits: _cred0, card: Math.max(0, Math.floor(raw.card || 0)), journal: this.journal,
                   settlements: _ssAll,
                   /* P2（R18）：待统计事件队列（独立键优先） */
                   winEvents: (function () {
                     var _q = {};
                     if (raw.winEvents && typeof raw.winEvents === "object") for (var _qk in raw.winEvents) _q[_qk] = raw.winEvents[_qk];
                     var _qs = _standaloneWinEvents();
                     for (var _qk2 in _qs) _q[_qk2] = _qs[_qk2];
                     return _q;
                   })(),
                   /* P1（R11）：单键无奖池时回退 IDB 镜像键（IDB→legacy 降级恢复） */
                   jackpot: (raw.jackpot !== undefined && raw.jackpot !== null)
                             ? Math.max(0, Math.floor(raw.jackpot))
                             : (localStorage.getItem("slot_jackpot") != null ? Math.max(0, Math.floor(loadNum("slot_jackpot", 0))) : null),
                   /* P1（R9）：世代随 legacy 状态持久化；无值时回退 IDB 镜像键 */
                   jpepoch: Math.max(0, Math.floor(raw.jpepoch != null ? raw.jpepoch : loadNum("slot_jp_epoch", 0))) };
      try { _tombPrune(); } catch (ePrune) {}
    } else {
      this.journal = loadJournal();
      /* P1（R15）：无单键状态时同样从独立键收集在途交易与幂等记录 */
      var _ids0 = {};
      this.journal.forEach(function (t) { if (t && t.id) _ids0[t.id] = 1; });
      var _tomb0 = _tombLoad();
      var _p0 = _standalonePending();
      for (var _mi = 0; _mi < _p0.length; _mi++) {
        if (!_p0[_mi] || !_p0[_mi].id) continue;
        if (_ids0[_p0[_mi].id]) continue;
        if (_tomb0[_p0[_mi].id] || _txnTerminalStored(_p0[_mi].id)) {
          try { localStorage.removeItem(PKEY_P + encodeURIComponent(_p0[_mi].id)); } catch (eR2) {}
          continue;
        }
        this.journal.push(_p0[_mi]);
      }
      this._st = { credits: Math.max(0, Math.floor(loadNum(this.creditsKey, 0))),
                   card: Math.max(0, Math.floor(loadNum(this.cardKey, 0))), journal: this.journal,
                   settlements: _standaloneSettlements(),
                   winEvents: _standaloneWinEvents(),
                   jackpot: (localStorage.getItem("slot_jackpot") != null ? Math.max(0, Math.floor(loadNum("slot_jackpot", 0))) : null),
                   jpepoch: Math.max(0, Math.floor(loadNum("slot_jp_epoch", 0))) };
    }
    return this._st;
  };

  /* legacy 原子落盘：余额 + 卡 + 流水组装成单键一次 setItem
     （消除「余额已写、流水没写」的半截状态），随后兼容回写旧三键镜像
     （页面初始化 / 其它实现直接读 slot_credits 等键仍工作）。 */
  Wallet.prototype._commitLegacy = function () {
    var st = this._legacyEnsure();
    /* P2（R21/R22）：容量分层——单键状态只保留「全部 PENDING + 最近 JCAP 条已终结流水」，
       绝不按条数裁剪 PENDING；被裁掉的已终结历史写入冷表，未确认统计事件只存独立键。 */
    var _tj = _trimJournalSplit(st.journal, JCAP);
    var _trimJ = _tj.kept;
    this._lastColdAdded = 0;
    this._lastSettleArchived = 0;
    this._lastSettlesSealed = 0;
    /* P1（R17/R18）：事务式提交——先写独立键（settlement/pending/统计队列恢复证据），
       再写单键状态。任一步失败：按 undo 日志逆序恢复本次写入/删除的全部独立键与差分缓存，
       并逐键核对是否与提交前一致；绝不多删已有 PENDING 键，绝不留虚假完成记录。 */
    var undo = [];          /* [{k, old: string|null}] */
    var selfC = this;
    function _raw(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
    function _put(k, v) {
      undo.push({ k: k, old: _raw(k) });
      localStorage.setItem(k, v);
    }
    function _del(k) {
      undo.push({ k: k, old: _raw(k) });
      localStorage.removeItem(k);
    }
    function _rollback() {
      var okRb = true;
      for (var u = undo.length - 1; u >= 0; u--) {
        try {
          if (undo[u].old === null) localStorage.removeItem(undo[u].k);
          else localStorage.setItem(undo[u].k, undo[u].old);
        } catch (eU) { okRb = false; }
      }
      /* P1（R18）：回滚后核对每个被改动的独立键是否与提交前完全一致（证据完整性） */
      for (var v = 0; v < undo.length; v++) {
        var nowV = _raw(undo[v].k);
        if (nowV !== undo[v].old) okRb = false;
      }
      if (!okRb) {
        selfC._mirrorDegraded = true;
        if (typeof console !== "undefined" && console.warn)
          console.warn("[wallet] legacy 回滚核对失败：部分独立键未能恢复原值");
      }
      selfC._pendSynced = null;
      selfC._ssSynced = null;   /* 下次从存储重算差分（避免内存认为失败操作已同步） */
      selfC._qSynced = null;
    }
    try {
      /* P2（R25）：结算幂等记录分层——热键/单键只保留最近 SETTLE_HOT_MAX 条，
         超出部分迁入归档独立键（幂等证据永不删除，旧结算重放仍能识别已结算）。 */
      var _hotSplit = _settleHotSplit(st.settlements || {}, SETTLE_HOT_MAX);
      var _hotSS = _hotSplit.hot, _overSS = _hotSplit.overflow;
      /* P2（R26）：先写单键状态再写独立键——跨进程 localStorage 可见性按写入顺序传播，
         若先写 PENDING 独立键后写状态，另一标签页可能看到「新 PENDING 键 + 旧状态（余额未扣）」，
         _legacyEnsure 合并该 PENDING 时就会少扣一笔款（FI-66 并发偶发 9100/10）。
         状态本身已含完整 pending 数组与 journal，先落状态后落独立键时任何部分可见组合都自洽。 */
      /* P1（R27）：终态墓碑先于单键状态写入——本提交裁出热表的终态交易 ID 登记墓碑，
         崩溃发生在「状态已写、PENDING 独立键未删」时，下次启动 _legacyEnsure 查墓碑即可
         识别残留 PENDING 键并清理，而不是重新导入为在途交易。 */
      var _tombMap = _tombLoad();
      var _tombChanged = false;
      var _tombDropped = _tj.dropped || [];
      for (var _tdi = 0; _tdi < _tombDropped.length; _tdi++) {
        var _tdt = _tombDropped[_tdi];
        if (_tdt && _tdt.id && _tdt.status && _tdt.status !== "PENDING") {
          if (_tombMap[_tdt.id] !== _tdt.status) { _tombMap[_tdt.id] = _tdt.status; _tombChanged = true; }
        }
      }
      if (_tombChanged) _put(TOMB_KEY, JSON.stringify(_tombMap));
      _put(STATE_KEY, JSON.stringify({ v: 2, credits: st.credits, card: st.card, journal: _trimJ, settlements: _hotSS, jackpot: st.jackpot, jpepoch: Math.max(0, Math.floor(st.jpepoch || 0)),
        pending: (function () { var p = []; for (var i = 0; i < _trimJ.length; i++) { var t = _trimJ[i]; if (t && t.status === "PENDING") p.push(t); } return p; })() }));
      var _movedArch = 0;
      if (!this._ssSynced) this._ssSynced = {};
      for (var _k in _hotSS) {
        var _sv = JSON.stringify(_hotSS[_k]);
        if (this._ssSynced[_k] !== _sv || _raw(SKEY_P + encodeURIComponent(_k)) === null) {
          _put(SKEY_P + encodeURIComponent(_k), _sv);
        }
      }
      for (var _ok in _overSS) {
        var _ov = JSON.stringify(_overSS[_ok]);
        var _ak = ARCKEY_P + encodeURIComponent(_ok);
        if (_raw(_ak) !== _ov) _put(_ak, _ov);
        var _hk = SKEY_P + encodeURIComponent(_ok);
        if (_raw(_hk) !== null) _del(_hk);
        _movedArch++;
      }
      this._lastSettleArchived = _movedArch;
      /* P2（R26）：归档冷表超限 → 最老记录压成封存指纹（哈希+极简元数据），删除冷表整条记录；
         幂等证据只压缩不丢失。 */
      var _sealedNow = 0;
      var _arcKeys = _lsKeys(ARCKEY_P);
      var _arcCap = Math.max(1, Math.floor(this._arcCapOverride != null ? this._arcCapOverride : SETTLE_ARCHIVE_CAP));
      var _chunkMax = Math.max(1, Math.floor(this._sealChunkOverride != null ? this._sealChunkOverride : SEAL_CHUNK_MAX));
      if (_arcKeys.length > _arcCap) {
        var _arcArr = [];
        _arcKeys.forEach(function (k) {
          var v = null;
          try { v = JSON.parse(_raw(k)); } catch (eAv) {}
          _arcArr.push({ k: k, t: +(v && v.t || 0), v: v });
        });
        _arcArr.sort(function (a, b) { return a.t - b.t; });
        var _excessArc = _arcArr.length - _arcCap;
        /* P1（R28）：分块分配走统一入口（尊重台账 nextSeq；已封段不追加） */
        var _stSeal = _sealChunkState(SEALKEY_P, _sealChunkKeys(), _chunkMax);
        var _sealWrites = {};
        for (var _si = 0; _si < _excessArc; _si++) {
          var _it = _arcArr[_si];
          if (!_it) continue;
          if (!_it.v) { _del(_it.k); continue; }
          /* P2（R27）：写入前检查当前分块容量，满则先切新块（单块严格有界） */
          if (Object.keys(_stSeal.curMap).length >= _chunkMax) _sealChunkRoll(_stSeal);
          var _skeyArc = decodeURIComponent(_it.k.slice(ARCKEY_P.length));
          var _hArc = _settleHash(_skeyArc);
          if (!_stSeal.curMap[_hArc]) {
            _stSeal.curMap[_hArc] = { t: +_it.v.t || 0, total: (_it.v.total != null ? _it.v.total : null),
                                      type: _it.v.type || null, done: (_it.v.done === true) || undefined, sealed: true };
          }
          _sealWrites[_stSeal.curKey] = JSON.stringify(_stSeal.curMap);
          _del(_it.k);
          _sealedNow++;
        }
        for (var _swk in _sealWrites) _put(_swk, _sealWrites[_swk]);
      }
      this._lastSettlesSealed = _sealedNow;
      /* P2（R21/R25）：清理已不在热集合中的独立键必须扫描实际存储键（而不是只看内存差分缓存）——
         差分缓存可能在失败回滚后被清空，否则已删除的幂等记录会被旧独立键“复活”；
         真正被删除的键（如免费转认领 release）同时清掉归档键。 */
      _lsKeys(SKEY_P).forEach(function (k) {
        var _sid = decodeURIComponent(k.slice(SKEY_P.length));
        if (!(_sid in _hotSS) && !(_sid in _overSS)) {
          _del(k);
          var _ak2 = ARCKEY_P + encodeURIComponent(_sid);
          if (_raw(_ak2) !== null) _del(_ak2);
        }
      });
      /* P2（R18）：待统计事件队列（独立键）纳入同一事务与 undo */
      if (!this._qSynced) this._qSynced = {};
      var _qe = st.winEvents || {};
      for (var _qk in _qe) {
        var _qsv = JSON.stringify(_qe[_qk]);
        if (this._qSynced[_qk] !== _qsv) {
          _put(QKEY_P + encodeURIComponent(_qk), _qsv);
        }
      }
      _lsKeys(QKEY_P).forEach(function (k) {
        var _qid = decodeURIComponent(k.slice(QKEY_P.length));
        if (!(_qe && (_qid in _qe))) _del(k);
      });
      var _pendIds = {};
      for (var _i = 0; _i < _trimJ.length; _i++) {
        var _t = _trimJ[_i];
        if (_t && _t.id && _t.status === "PENDING") {
          _pendIds[_t.id] = 1;
          var _ps = JSON.stringify(_t);
          if (this._pendSynced && this._pendSynced[_t.id] === _ps) continue;
          _put(PKEY_P + encodeURIComponent(_t.id), _ps);
        }
      }
      /* P1（R18）：清理已不在 PENDING 的独立键必须走 _del()（进入 undo），
         这样后续 STATE_KEY 写失败时删除也会被撤销，而不是丢失恢复证据。 */
      _lsKeys(PKEY_P).forEach(function (k) {
        var id = decodeURIComponent(k.slice(PKEY_P.length));
        if (!_pendIds[id]) _del(k);
      });
    } catch (e0) {
      _rollback.call(this);
      this._mirrorDegraded = true;
      if (typeof console !== "undefined" && console.warn) console.warn("[wallet] 独立键镜像写入失败:", e0 && e0.name);
      return false;
    }
    /* 全部成功：更新差分缓存 */
    var newPend = {};
    for (var _pi = 0; _pi < _trimJ.length; _pi++) {
      var _pt = _trimJ[_pi];
      if (_pt && _pt.id && _pt.status === "PENDING") newPend[_pt.id] = JSON.stringify(_pt);
    }
    this._pendSynced = newPend;
    var newSS = {};
    for (var _k2 in _hotSS) newSS[_k2] = JSON.stringify(_hotSS[_k2]);
    this._ssSynced = newSS;
    st.settlements = _hotSS;   /* 内存态同步裁剪，避免下一轮重复迁移与全量序列化 */
    var newQ = {};
    var _q2 = st.winEvents || {};
    for (var _qk2 in _q2) newQ[_qk2] = JSON.stringify(_q2[_qk2]);
    this._qSynced = newQ;
    save(this.creditsKey, st.credits);
    save(this.cardKey, st.card);
    saveJournal(_trimJ);
    /* P1（R28）：内存热流水同步裁剪结果——否则被裁掉/封存的旧记录仍留在 _st.journal，
       同实例后续 byId/_lookup 命中陈旧内存副本，会掩盖封存/外置（archived）三态语义 */
    st.journal = _trimJ;
    this.journal = _trimJ;
    /* P2（R22）：成功提交后再把裁掉的历史写入冷表（尽力而为，不反向影响资金提交）
       P2（R26）：archiveHistory 可临时覆盖冷表上限（_coldCapOverride），提交后复位。 */
    if (_tj.dropped && _tj.dropped.length) this._lastColdAdded = _coldAppend(_tj.dropped, this._coldCapOverride, this._txnSealChunkOverride);
    /* P1（R27）：PENDING 独立键已删除且冷表/封存已持久化后，清理不再需要的终态墓碑 */
    try { _tombPrune(); } catch (eTombPrune) {}
    /* P1（R28）：结算封存落盘后同步分段台账（段摘要/链检查点；失败由下次同步自愈） */
    if (_sealedNow) { try { _sealManSync("settle"); } catch (eManS) {} }
    this._coldCapOverride = null;
    this._arcCapOverride = null;
    this._sealChunkOverride = null;
    this._txnSealChunkOverride = null;
    return true;
  };
  /* 持久化失败：丢弃内存脏态（下次从存储重读旧值），与存储保持一致 */
  Wallet.prototype._legacyDiscard = function () { this._st = null; };
  Wallet.prototype._persist = function (txn) {
    this._legacyEnsure().journal.push(txn);
    return txn;
  };
  Wallet.prototype._lookup = function (id) {
    if (id == null) return null;
    for (var i = this.journal.length - 1; i >= 0; i--) {
      if (this.journal[i].id === id) return this.journal[i];
    }
    return null;
  };
  /* P1（R24）：权威交易查询——热 journal → PENDING 独立键 → 冷表归档。
     _fresh 绝不使用调用方传入的旧对象兜底（旧 PENDING 副本可能已结算/退款并归档）。 */
  Wallet.prototype._lookupAny = function (id) {
    if (id == null) return null;
    this._legacyEnsure();
    var hit = this._lookup(id);
    if (hit) return hit;
    try {
      var rawP = localStorage.getItem(PKEY_P + encodeURIComponent(id));
      if (rawP) {
        var pt = JSON.parse(rawP);
        if (pt && pt.id === id) return pt;
      }
    } catch (eP) {}
    var cold = _coldLoad().entries || [];
    for (var i = cold.length - 1; i >= 0; i--) {
      if (cold[i] && cold[i].id === id) return cold[i];
    }
    /* P2（R26）：冷流水被滚动挤出后压成的幂等封存指纹——旧交易重放仍识别为已终结
       P1（R28）：记录可能已随段外置（archived 哨兵）→ 仍按终态处理，绝不当作未终结 */
    var seal = _txnSealGet(_settleHash(id));
    if (seal) {
      if (seal.unavailable) {
        return { id: id, status: "UNAVAILABLE", game: null, amount: 0, sealed: false, unavailable: true };
      }
      return { id: id, status: seal.status || "SETTLED", game: seal.game || null,
               amount: (seal.amount != null ? seal.amount : 0), sealed: true,
               archived: (seal.archived === true) || undefined,
               possible: (seal.possible === true) || undefined };
    }
    /* P1（R27）：崩溃窗口（状态已提交、冷表未写、残留 PENDING 键已清理）时墓碑仍提供终态识别 */
    var tombSt = _tombLoad()[id];
    if (tombSt) return { id: id, status: tombSt, game: null, amount: 0, tomb: true };
    return null;
  };
  Wallet.prototype._fresh = function (tx) {
    if (!tx || !tx.id) return null;
    this._legacyEnsure();                  /* 内存态为准：不中途 _sync 丢弃未提交状态 */
    return this._lookupAny(tx.id);         /* 查不到返回 null → missing，拒绝重复派彩/退款 */
  };

  Wallet.prototype._legacyBet = function (amount) {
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
    if (!this._commitLegacy()) { this._legacyDiscard(); return null; }
    return txn;
  };

  Wallet.prototype._legacyStake = function (amount) {
    var st = this._legacyEnsure();
    var txn = {
      id: uid(), game: this.game, type: "BET",
      amount: amount, before: st.credits, after: st.credits,
      status: "PENDING", t: Date.now()
    };
    st.journal.push(txn);
    if (!this._commitLegacy()) { this._legacyDiscard(); return null; }
    return txn;
  };

  /* P2（R15）：legacy 结算核心（返回结果对象）；_legacySettle 保留余额返回值兼容旧调用 */
  Wallet.prototype._legacySettleResult = function (tx, payout) {
    if (typeof tx === "string") { tx = this._lookupAny(tx); }
    var cur = this._fresh(tx);
    if (cur && this.game && cur.game && cur.game !== this.game) {   /* P0-1：跨游戏拒绝 */
      if (tx) tx.status = cur.status;
      return { ok: false, already: "wrong_game", balance: this.balance() };
    }
    if (!cur) return { ok: false, already: "missing", balance: this.balance() };
    if (cur.status !== "PENDING") {
      if (tx) tx.status = cur.status;
      /* P2-B（R16）：状态枚举统一小写（与 IDB 及页面判定一致）
         P1（R29）：封存外置索引不可读 → already:"unavailable" + error（fail-closed，绝不重新派彩）
         P2（R30）：布隆命中只代表 possible_archived（可能外置），资金操作仍 fail-closed */
      return { ok: false, already: String(cur.status || "").toLowerCase(), balance: this.balance(),
               possible: (cur.possible === true) || undefined,
               error: cur.unavailable ? "seal_index_unavailable" : undefined };
    }
    payout = Math.max(0, Math.floor(payout || 0));
    var st = this._legacyEnsure();
    var before = st.credits;
    var after = before + payout;
    st.credits = after;
    cur.status = "SETTLED";
    cur.payout = payout;
    if (tx && tx !== cur) tx.status = "SETTLED";
    var _nowS = Date.now();
    st.journal.push({
      id: cur.id, game: this.game, type: "SETTLE",
      amount: payout, before: before, after: after,
      status: "SETTLED", t: _nowS
    });
    /* P2（R18/R19）：待统计事件队列只服务老虎机全局统计——其它游戏不生成永久无消费者事件 */
    if (payout > 0 && this.game === "slot") {
      st.winEvents = st.winEvents || {};
      st.winEvents[cur.id] = { id: cur.id, game: this.game, amount: payout, t: _nowS };
    }
    if (!this._commitLegacy()) { var bF = this.balance(); this._legacyDiscard(); return { ok: false, already: "persist_failed", balance: bF, txnId: cur.id }; }
    return { ok: true, already: null, balance: after, txnId: cur.id };
  };
  Wallet.prototype._legacySettle = function (tx, payout) {
    var r = this._legacySettleResult(tx, payout);
    return r.balance;
  };

  /* P1（R18）：legacy 退款核心（结果对象）——页面据此确认是否真的退款/已退 */
  Wallet.prototype._legacyRefundResult = function (tx) {
    if (typeof tx === "string") { tx = this._lookupAny(tx); }
    var cur = this._fresh(tx);
    var tid = cur ? cur.id : idOf(tx);
    if (cur && this.game && cur.game && cur.game !== this.game) {   /* P0-1：跨游戏拒绝 */
      if (tx) tx.status = cur.status;
      return { ok: false, already: "wrong_game", balance: this.balance(), txnId: tid };
    }
    if (!cur) return { ok: false, already: "missing", balance: this.balance(), txnId: tid };
    if (cur.status !== "PENDING") {
      if (tx) tx.status = cur.status;
      return { ok: false, already: String(cur.status || "").toLowerCase(), balance: this.balance(), txnId: tid,
               possible: (cur.possible === true) || undefined,
               error: cur.unavailable ? "seal_index_unavailable" : undefined };
    }
    var st = this._legacyEnsure();
    var before = st.credits;
    var after = before + cur.amount;
    st.credits = after;
    /* P1-1（R6）/P1（R20）：崩溃恢复同 legacy 语义——仅当该注所属奖池世代仍有效
       （cur.jpepoch 存在且等于当前世代）才回滚池份额；旧世代/缺失世代只退积分，
       绝不让旧注扣减新世代奖池。 */
    var _epRef = Math.max(0, Math.floor(st.jpepoch || 0));
    if (cur.jpAdded > 0 && st.jackpot != null && cur.jpepoch != null && cur.jpepoch === _epRef) {
      var jpBack = Math.floor(cur.jpAdded);
      st.jackpot = Math.max(0, Math.floor(st.jackpot) - jpBack);
    }
    cur.status = "REFUNDED";
    if (tx && tx !== cur) tx.status = "REFUNDED";
    st.journal.push({
      id: cur.id, game: this.game, type: "REFUND",
      amount: cur.amount, before: before, after: after,
      status: "REFUNDED", t: Date.now()
    });
    if (!this._commitLegacy()) { this._legacyDiscard(); return { ok: false, already: "persist_failed", balance: this.balance(), txnId: tid }; }
    return { ok: true, already: null, balance: after, txnId: tid };
  };
  Wallet.prototype._legacyRefund = function (tx) {
    return this._legacyRefundResult(tx).balance;
  };

  Wallet.prototype._legacyRecoverResult = function (opt) {
    opt = opt || {};
    var skip = {};
    if (opt.skipIds) for (var s = 0; s < opt.skipIds.length; s++) skip[opt.skipIds[s]] = 1;
    var now = Date.now();
    var minAge = Math.max(0, +opt.minAgeMs || 0);
    /* P2-5：legacy 同样尊重心跳租约 */
    try {
      var hb = JSON.parse(localStorage.getItem("slot_hb_" + this.game));
      var aw = Math.max(0, +opt.activeWindowMs || 12000);
      if (hb && hb.t && !(this._tabId && hb.tab === this._tabId) && (now - hb.t) < aw)
        return { ok: true, already: null, count: 0, balance: this.balance() };
    } catch (e) {}
    var st = this._legacyEnsure();
    var n = 0, failed = false;
    /* P1（R28）：提交成功会裁剪并同步 this.journal，逐笔退款期间数组会变短/前移；
       先快照待恢复列表，避免边提交边按下标遍历时跳过后续 PENDING */
    var _recList = this.journal.slice();
    for (var i = 0; i < _recList.length; i++) {
      var tx = _recList[i];
      if (tx.status !== "PENDING" || skip[tx.id]) continue;
      if (opt.game && tx.game !== opt.game) continue;
      if (minAge && now - (+tx.t || 0) < minAge) continue;
      var rr = this._legacyRefundResult(tx);
      if (!rr || rr.ok !== true) { failed = true; break; }   /* P1（R19）：失败/回滚不计入已恢复数量 */
      var cur = this._lookup(tx.id);
      if (cur) cur.note = "crash recovery";
      n++;
    }
    if (failed) return { ok: false, already: "persist_failed", count: n, balance: this.balance() };
    if (n && !this._commitLegacy()) {
      this._legacyDiscard();
      return { ok: false, already: "persist_failed", count: 0, balance: this.balance() };
    }
    var out = { ok: true, already: null, count: n, balance: this.balance() };
    if (st.jackpot != null) out.jackpot = st.jackpot;
    out.jpepoch = Math.max(0, Math.floor(st.jpepoch || 0));
    return out;
  };
  Wallet.prototype._legacyRecover = function (opt) {
    var r = this._legacyRecoverResult(opt);
    return r.count || 0;
  };

  /* P1（R18）：legacy 整局收口结果对象 {ok, already, balance, closedIds, skey, settlement} */
  Wallet.prototype._legacyCloseRoundResult = function (ids, totalReturn, roundKey) {
    ids = ids || [];
    var st = this._legacyEnsure();
    st.settlements = st.settlements || {};
    var skey = roundKey ? (this.game + "|" + roundKey) : null;
    var exC = skey ? this._settleGet(skey) : null;
    if (exC != null && exC.unavailable)   /* P1（R29）：外置索引不可读 → fail-closed，禁止当作可结算 */
      return { ok: false, already: "unavailable", error: "seal_index_unavailable", balance: st.credits, closedIds: [], skey: skey, settlement: exC };
    if (exC != null)    /* P1-1/R25：同 roundKey no-op（含归档幂等记录） */
      return { ok: false, already: "settled", balance: st.credits, closedIds: [], skey: skey, settlement: exC,
               possible: (exC && exC.possible === true) || undefined };
    if (!ids.length && !skey && totalReturn > 0)  /* 空 id 无 key：拒绝非零结算 */
      return { ok: false, already: "missing_round_key", balance: st.credits, closedIds: [] };
    var pending = [], wrong = false;
    for (var i = 0; i < ids.length; i++) {
      var e = this._lookup(ids[i]);
      if (!e) continue;
      if (this.game && e.game && e.game !== this.game) { wrong = true; break; }  /* P0-1：任一跨 game 整局拒绝 */
      if (e.status === "PENDING") pending.push(e);
    }
    if (ids.length && (wrong || !pending.length))
      return { ok: false, already: wrong ? "wrong_game" : "already_closed", balance: st.credits, closedIds: [] };
    var closedIds = pending.map(function (e) { return e.id; });
    pending.forEach(function (e) { e.status = "SETTLED"; e.closedAt = Date.now(); });
    var before = st.credits;
    var after = before + totalReturn;
    if (after !== before) st.credits = after;
    var nowC = Date.now();
    st.journal.push({
      id: uid(), game: this.game, type: "SETTLE",
      amount: totalReturn, before: before, after: after,
      status: "SETTLED", t: nowC
    });
    if (skey) st.settlements[skey] = { total: totalReturn, t: nowC };
    if (!this._commitLegacy()) { this._legacyDiscard(); return { ok: false, already: "persist_failed", balance: this.balance(), closedIds: [] }; }   /* P1（R17/R18）：提交失败不返回假成功 */
    var out = { ok: true, already: null, balance: after, closedIds: closedIds };
    if (skey) { out.skey = skey; out.settlement = st.settlements[skey]; }
    return out;
  };
  Wallet.prototype._legacyCloseRound = function (ids, totalReturn, roundKey) {
    return this._legacyCloseRoundResult(ids, totalReturn, roundKey).balance;
  };

  Wallet.prototype._legacyById = function (id) {
    return this._lookupAny(id);
  };

  Wallet.prototype._legacyAdjustResult = function (delta) {
    var st = this._legacyEnsure();
    var after = st.credits + delta;
    if (after < 0) return { ok: false, already: "insufficient", balance: st.credits };
    st.credits = after;
    if (!this._commitLegacy()) { this._legacyDiscard(); return { ok: false, already: "persist_failed", balance: this.balance() }; }
    return { ok: true, already: null, balance: after };
  };
  Wallet.prototype._legacyAdjust = function (delta) {
    return this._legacyAdjustResult(delta).balance;
  };

  /* P1（R18）：legacy 幂等调整结果对象 */
  Wallet.prototype._legacyAdjustOnceResult = function (settlementId, amount, type) {
    var st = this._legacyEnsure();
    st.settlements = st.settlements || {};
    var skey = this.game + "|" + settlementId;
    var exA = settlementId ? this._settleGet(skey) : null;
    if (settlementId && exA != null && exA.unavailable)   /* P1（R29）：外置索引不可读 → fail-closed */
      return { ok: false, already: "unavailable", error: "seal_index_unavailable", balance: st.credits, skey: skey, settlement: exA };
    if (settlementId && exA != null)   /* 同 id no-op（含归档幂等记录） */
      return { ok: false, already: "settled", balance: st.credits, skey: skey, settlement: exA,
               possible: (exA && exA.possible === true) || undefined };
    var after = st.credits + amount;
    if (after < 0) return { ok: false, already: "insufficient", balance: st.credits };
    var before = st.credits;
    var nowA = Date.now();
    st.credits = after;
    st.journal.push({ id: uid(), game: this.game, type: type || "ADJUST", amount: amount,
                      before: before, after: after, status: "SETTLED", t: nowA, round: settlementId });
    if (settlementId) st.settlements[skey] = { total: amount, t: nowA, key: settlementId };
    if (!this._commitLegacy()) { this._legacyDiscard(); return { ok: false, already: "persist_failed", balance: this.balance() }; }
    var out = { ok: true, already: null, balance: after };
    if (settlementId) { out.skey = skey; out.settlement = st.settlements[skey]; }
    return out;
  };
  Wallet.prototype._legacyAdjustOnce = function (settlementId, amount, type) {
    return this._legacyAdjustOnceResult(settlementId, amount, type).balance;
  };

  /* P1-3（R5）：legacy 老虎机下注（含奖池累积，内存态一次原子落盘） */
  Wallet.prototype._legacySlotBet = function (amount, opt) {
    var st = this._legacyEnsure();
    opt = opt || {};
    var jpBase = Math.floor(opt.jpBase || 0), jpMax = Math.floor(opt.jpMax || 0), rate = +opt.rate || 0;
    if (st.credits < amount) return { ok: false, balance: st.credits };
    var jp0 = (st.jackpot === undefined || st.jackpot === null) ? jpBase : Math.max(jpBase, Math.floor(st.jackpot));
    /* P2-7（R6）：注入额取整，与退款原值回滚等值 */
    var jpAdded = Math.min(jpMax, jp0 + Math.floor(amount * rate)) - jp0;
    var jp1 = jp0 + jpAdded;
    var ep = Math.max(0, Math.floor(st.jpepoch || 0));   /* P1-C（R7）：下注记录所属世代 */
    var before = st.credits, after = before - amount, id = uid(), t = Date.now();
    st.credits = after; st.jackpot = jp1;
    var obj = { id: id, game: this.game, type: "BET", amount: amount, before: before, after: after,
                status: "PENDING", t: t, jpAdded: jpAdded, jpepoch: ep };
    st.journal.push(obj);
    if (!this._commitLegacy()) { var bSB = this.balance(); this._legacyDiscard(); return { ok: false, already: "persist_failed", balance: bSB }; }
    return { ok: true, txn: obj, balance: after, jackpot: jp1, jpAdded: jpAdded };
  };

  /* P1-3（R5）：legacy 老虎机退款（含奖池回滚） */
  Wallet.prototype._legacySlotRefund = function (id) {
    var st = this._legacyEnsure();
    var e = this._lookupAny(id);
    if (!e) return { ok: false, already: "missing", balance: st.credits };
    if (this.game && e.game && e.game !== this.game) return { ok: false, already: "wrong_game", balance: st.credits };
    if (e.unavailable) return { ok: false, already: "unavailable", error: "seal_index_unavailable", balance: st.credits };
    if (e.status !== "PENDING") return { ok: false, already: (e.archived ? "archived" : e.status), balance: st.credits,
                                         possible: (e.possible === true) || undefined };
    var bal = st.credits, jp0 = Math.max(0, Math.floor(st.jackpot || 0));
    /* P1-C（R7）：仅同世代扣池 */
    var ep = Math.max(0, Math.floor(st.jpepoch || 0));
    /* P1-C（R8）：缺失世代字段的旧交易不扣当前池（待核对） */
    var back = (e.jpepoch === ep) ? Math.floor(e.jpAdded || 0) : 0;
    var jp1 = Math.max(0, jp0 - back);
    e.status = "REFUNDED"; e.closedAt = Date.now();
    st.credits = bal + e.amount; st.jackpot = jp1;
    st.journal.push({ id: id, game: this.game, type: "REFUND", amount: e.amount, before: bal,
                      after: st.credits, status: "REFUNDED", t: Date.now() });
    if (!this._commitLegacy()) { var bSR = this.balance(); this._legacyDiscard(); return { ok: false, already: "persist_failed", balance: bSR, jackpot: jp1 }; }
    return { ok: true, balance: st.credits, jackpot: jp1 };
  };

  /* P1-3（R5）：legacy 老虎机结算（含奖池派发 + 幂等登记）；id 可为 null（免费转） */
  Wallet.prototype._legacySlotSettle = function (id, payout, roundKey, opt) {
    var st = this._legacyEnsure();
    st.settlements = st.settlements || {};
    opt = opt || {};
    var skey = roundKey ? (this.game + "|" + roundKey) : null;
    /* P1（R12/R13）：免费转结算须持有效认领令牌（claimTok）——过期/被接管即拒绝；
       无令牌 fail-closed：免费转结算键（无注金 id + roundKey）一律拒绝。 */
    if (roundKey && !id && opt.claimTok == null) {
      var anyClaim = this._settleGet("bonus|" + roundKey);
      if (anyClaim && anyClaim.unavailable)
        return { ok: false, already: "unavailable", error: "seal_index_unavailable", balance: st.credits };
      return { ok: false,
               already: (anyClaim && anyClaim.type === "bonus_claim" && !anyClaim.done) ? "claim_lost" : "claim_required",
               balance: st.credits };
    }
    var ckey = (roundKey && opt.claimTok != null) ? ("bonus|" + roundKey) : null;
    var ccur = ckey ? this._settleGet(ckey) : null;
    if (ckey && ccur && ccur.unavailable)
      return { ok: false, already: "unavailable", error: "seal_index_unavailable", balance: st.credits };
    if (ckey && (!ccur || ccur.type !== "bonus_claim" || ccur.tok !== opt.claimTok ||
                 (opt.claimTab && ccur.tab !== opt.claimTab)))
      return { ok: false, already: "claim_lost", balance: st.credits };
    var exS = skey ? this._settleGet(skey) : null;
    if (exS != null && exS.unavailable)
      return { ok: false, already: "unavailable", error: "seal_index_unavailable", balance: st.credits, settlement: exS };
    if (exS != null) {
      return { ok: false, already: "settled", balance: st.credits, settlement: exS,
               possible: (exS && exS.possible === true) || undefined };
    }
    var e = id ? this._lookupAny(id) : null;
    if (id) {
      if (!e) return { ok: false, already: "missing", balance: st.credits };
      if (this.game && e.game && e.game !== this.game) return { ok: false, already: "wrong_game", balance: st.credits };
      if (e.status !== "PENDING") return { ok: false, already: e.status, balance: st.credits };
    }
    var bal = st.credits, jp0 = Math.max(0, Math.floor(st.jackpot || 0)), jp1 = jp0;
    var ep0 = Math.max(0, Math.floor(st.jpepoch || 0));
    /* P1（R9）：legacy 与 IDB 同一套认领校验——必须显式携带 expectedEpoch（fail-closed），
       且注金交易所属世代必须等于当前世代；缺省/不一致一律 epoch_stale。 */
    if (opt.jpPay > 0) {
      if (opt.expectedEpoch == null || ep0 !== Math.floor(opt.expectedEpoch))
        return { ok: false, already: "epoch_stale", balance: bal, jackpot: jp0 };
      /* P1（R10）：有注金交易必须带合法 jpepoch 且等于当前世代；缺字段的旧交易
         禁止认领新奖池（免费转无 id 仅靠 expectedEpoch 校验）。 */
      if (e && !(e.jpepoch != null && e.jpepoch === ep0))
        return { ok: false, already: "epoch_stale", balance: bal, jackpot: jp0 };
      if (Math.floor(opt.jpPay) !== jp0)
        return { ok: false, already: "epoch_stale", balance: bal, jackpot: jp0 };
    }
    if (opt.jackpotTarget != null) jp1 = Math.max(0, Math.floor(opt.jackpotTarget));
    if (opt.jpPay > 0) jp1 = Math.max(0, Math.floor(opt.jpBase || 0));
    if (e) { e.status = "SETTLED"; e.payout = payout; e.closedAt = Date.now(); }
    st.credits = bal + payout; st.jackpot = jp1;
    if (opt.jpPay > 0) st.jpepoch = ep0 + 1;
    st.journal.push({ id: id || uid(), game: this.game, type: "SETTLE", amount: payout, before: bal,
                      after: st.credits, status: "SETTLED", t: Date.now(), round: roundKey || null });
    if (skey) st.settlements[skey] = { total: payout, t: Date.now(), jpPay: Math.floor(opt.jpPay || 0) };
    if (ckey && ccur) ccur.done = true;   /* P1/R12：同事务标记 done（legacy 单键原子写） */
    /* P2（R18/R19）：付费注单正派彩同事务登记待统计事件（仅老虎机；免费转无 id 由 pending 路径负责） */
    if (id && payout > 0 && this.game === "slot") {
      st.winEvents = st.winEvents || {};
      st.winEvents[id] = { id: id, game: this.game, amount: payout, t: Date.now() };
    }
    if (!this._commitLegacy()) {
      var bSS = this.balance(); this._legacyDiscard();
      return { ok: false, already: "persist_failed", balance: bSS, jackpot: jp1 };
    }
    /* P1（R9）：返回实际世代（未认领不推进） */
    return { ok: true, balance: st.credits, jackpot: jp1, jpepoch: (opt.jpPay > 0) ? ep0 + 1 : ep0 };
  };

  Wallet.prototype._legacySetToResult = function (target) {
    var st = this._legacyEnsure();
    st.credits = Math.max(0, Math.floor(target));
    if (!this._commitLegacy()) { this._legacyDiscard(); return { ok: false, already: "persist_failed", balance: this.balance() }; }
    return { ok: true, already: null, balance: st.credits };
  };
  Wallet.prototype._legacySetTo = function (target) {
    return this._legacySetToResult(target).balance;
  };
  Wallet.prototype._legacyTransferCard = function (dir, amount) {
    var st = this._legacyEnsure();
    var cr = st.credits, cd = st.card;
    var amt = (amount == null || !isFinite(amount)) ? (dir === "out" ? cd : cr) : Math.max(0, Math.floor(amount));
    if (dir === "in") { if (cr < amt || amt <= 0) return { ok: false, credits: cr, card: cd }; cr -= amt; cd += amt; }
    else { if (cd < amt || amt <= 0) return { ok: false, credits: cr, card: cd }; cd -= amt; cr += amt; }
    st.credits = cr; st.card = cd;
    if (!this._commitLegacy()) {
      this._legacyDiscard();
      return { ok: false, already: "persist_failed", credits: this.balance(), card: this.cardBalance() };
    }
    return { ok: true, credits: cr, card: cd, amount: amt };
  };

  /* P2（R22）：历史已结算流水归档冷表。
     IDB：log 保留最近 logKeep 条，其余迁入 logArchive；终态交易早于 txnBefore 迁入 txnsArchive；
          PENDING 与未确认统计事件永不归档。
     legacy：每次提交自动把超出热窗口的已终结流水写入冷表；此接口可主动触发一次维护。 */
  Wallet.prototype.archiveHistory = function (opts) {
    var self = this;
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store && self._store.archiveHistory) {
        return self._store.archiveHistory(opts || {});
      }
      if (self.backend === "legacy") {
        return self._locked(function () {
          self._sync();
          self._legacyEnsure();
          self._lastColdAdded = 0;
          /* P2（R26）：支持调用方覆盖冷表上限（本次提交生效，成功后复位） */
          var _opts = opts || {};
          self._coldCapOverride = (_opts.coldCap != null) ? Math.max(1, Math.floor(+_opts.coldCap)) : null;
          self._arcCapOverride = (_opts.settleArchiveCap != null) ? Math.max(1, Math.floor(+_opts.settleArchiveCap)) : null;
          self._sealChunkOverride = (_opts.sealChunkMax != null) ? Math.max(1, Math.floor(+_opts.sealChunkMax)) : null;
          self._txnSealChunkOverride = (_opts.txnSealChunkMax != null) ? Math.max(1, Math.floor(+_opts.txnSealChunkMax)) : null;
          if (!self._commitLegacy()) {
            self._legacyDiscard();
            return { ok: false, already: "persist_failed", logArchived: 0, txnsArchived: 0, settlementsArchived: 0, settlementsSealed: 0 };
          }
          return { ok: true, logArchived: self._lastColdAdded || 0, txnsArchived: 0,
                   settlementsArchived: self._lastSettleArchived || 0,
                   settlementsSealed: self._lastSettlesSealed || 0 };
        }).then(function (r) {
          /* P2（R26）：无论成败都复位本次覆盖（避免污染后续普通资金提交） */
          self._coldCapOverride = null;
          self._arcCapOverride = null;
          self._sealChunkOverride = null;
          self._txnSealChunkOverride = null;
          return (r === undefined) ? { ok: false, already: "lock_failed", logArchived: 0, txnsArchived: 0, settlementsArchived: 0, settlementsSealed: 0 } : r;
        });
      }
      return { ok: false, already: "idb_blocked", logArchived: 0, txnsArchived: 0, settlementsArchived: 0, settlementsSealed: 0 };
    });
  };

  Wallet.prototype.listArchivedLog = function (limit) {
    var self = this;
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store && self._store.listArchivedLog) {
        return self._store.listArchivedLog(limit).catch(function () { return []; });
      }
      if (self.backend === "blocked") return [];
      var entries = _coldLoad().entries || [];
      if (limit && entries.length > limit) entries = entries.slice(-limit);
      return entries;
    }).catch(function () { return []; });
  };

  Wallet.prototype.getArchivedTxn = function (id) {
    var self = this;
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store && self._store.getArchivedTxn) {
        return self._store.getArchivedTxn(id).catch(function () { return null; });
      }
      if (self.backend === "blocked") return null;
      var entries = _coldLoad().entries || [];
      for (var i = entries.length - 1; i >= 0; i--) {
        if (entries[i] && entries[i].id === id) return entries[i];
      }
      /* P2（R26/R28）：冷表滚动挤出后的交易封存指纹仍可查询终态（外置段返回 archived 哨兵） */
      try {
        var seal = _txnSealGet(_settleHash(id));
        if (seal) {
          if (seal.unavailable) {
            return { id: id, status: "UNAVAILABLE", game: null, amount: 0, sealed: false, unavailable: true };
          }
          return { id: id, status: seal.status || "SETTLED", game: seal.game || null,
                   amount: (seal.amount != null ? seal.amount : 0), sealed: true,
                   archived: (seal.archived === true) || undefined,
                   possible: (seal.possible === true) || undefined };
        }
      } catch (e) {}
      return null;
    }).catch(function () { return null; });
  };

  /* ================= P1（R28）：永久封存指纹「分段协议」公开接口 =================
   * sealManifest(kind)             → 台账（段列表/摘要/链检查点/外置状态），先自愈同步
   * exportSealBundle(kind, opts)   → {ok, bundle} | {ok:false, error}（默认先冻结 open 尾段）
   * verifySealBundle(bundle)       → {ok, errors, kind, fromSeq, toSeq, count}（全量重算校验）
   * importSealBundle(bundle)       → {ok, imported, restored, added, skipped} | {ok:false, error}
   * offloadSealSegments(kind, b)   → {ok, offloaded, seqs}：校验通过才删本地记录，保留台账与布隆检查点
   * kind: "txn"（交易封存）| "settle"（结算封存） */
  Wallet.prototype.sealManifest = function (kind) {
    var self = this;
    kind = _normSealKind(kind);
    if (!kind) return Promise.resolve(null);
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store && self._store.sealManifest) {
        return self._store.sealManifest(kind).catch(function () { return null; });
      }
      if (self.backend === "blocked") return null;
      return self._locked(function () { return _sealManSync(kind); }).then(function (r) { return r || null; });
    }).catch(function () { return null; });
  };
  Wallet.prototype.exportSealBundle = function (kind, opts) {
    var self = this;
    kind = _normSealKind(kind);
    if (!kind) return Promise.resolve({ ok: false, error: "bad_kind" });
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store && self._store.exportSealBundle) {
        return self._store.exportSealBundle(kind, opts || {}).catch(function () { return { ok: false, error: "store_error" }; });
      }
      if (self.backend === "blocked") return { ok: false, error: "idb_blocked" };
      return self._locked(function () { return _legacyExportSealBundle(kind, opts); }).then(function (r) {
        return r || { ok: false, error: "lock_failed" };
      });
    }).catch(function () { return { ok: false, error: "export_failed" }; });
  };
  Wallet.prototype.verifySealBundle = function (bundle) {
    var SS = _SS();
    if (!SS) return Promise.resolve({ ok: false, errors: ["protocol_unavailable"] });
    var r = SS.verifyBundle(bundle);
    /* R31：附带真实性结论（none/valid/invalid + 签发公钥）；是否可信需对照 sealTrustedKeys()/sealIdentity() */
    var SA = _SA();
    if (SA) {
      var av = SA.verifyAuth(bundle);
      r.auth = (bundle && bundle.auth != null) ? (av.ok ? "valid" : "invalid") : "none";
      if (av.ok) { r.authPub = av.pub; r.authKeyId = av.keyId; }
      else if (av.present) { r.authErrors = av.errors; }
      /* R32：签名有效但已过期的包——验签结论仍 valid，但新鲜度单独标注（导入闸门会拒绝） */
      if (av.ok && SA.authExpired(bundle)) r.authExpired = true;
    }
    return Promise.resolve(r);
  };
  Wallet.prototype.importSealBundle = function (bundle, opts) {
    var self = this;
    opts = opts || {};
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store && self._store.importSealBundle) {
        return self._store.importSealBundle(bundle, opts).catch(function () { return { ok: false, error: "store_error" }; });
      }
      if (self.backend === "blocked") return { ok: false, error: "idb_blocked" };
      return self._locked(function () { return _legacyImportSealBundle(bundle, opts); }).then(function (r) {
        return r || { ok: false, error: "lock_failed" };
      });
    }).catch(function () { return { ok: false, error: "import_failed" }; });
  };
  Wallet.prototype.offloadSealSegments = function (kind, bundle, opts) {
    var self = this;
    opts = opts || {};
    kind = _normSealKind(kind);
    if (!kind) return Promise.resolve({ ok: false, error: "bad_kind" });
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store && self._store.offloadSealSegments) {
        return self._store.offloadSealSegments(kind, bundle, opts).catch(function () { return { ok: false, error: "store_error" }; });
      }
      if (self.backend === "blocked") return { ok: false, error: "idb_blocked" };
      return self._locked(function () { return _legacyOffloadSealSegments(kind, bundle, opts); }).then(function (r) {
        return r || { ok: false, error: "lock_failed" };
      });
    }).catch(function () { return { ok: false, error: "offload_failed" }; });
  };
  /* ================= R31：段包真实性（Ed25519）公开接口 =================
   * sealIdentity()           → {ok, pub, keyId, createdAt, backend}（按需生成设备密钥）
   * sealTrustKey(pub,label)  → {ok, trusted, keyId}：固定对端公钥（带外核对后登记）
   * sealTrustedKeys()        → {ok, keys:[pub...]}
   * sealSignBundle(bundle)   → {ok, bundle}：用设备密钥为已构造的段包签名（先验完整性） */
  Wallet.prototype._sealSeedOf = function () {
    var self = this;
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store && self._store.sealIdentity) {
        return self._store.sealIdentity().then(function (r) {
          return (r && r.ok && r.key) ? { ok: true, seed: r.key.seed, pub: r.key.pub }
            : (r || { ok: false, error: "identity_failed" });
        });
      }
      if (self.backend === "blocked") return { ok: false, error: "idb_blocked" };
      return self._locked(function () {
        var kr = _legacySealEnsureKey();
        return kr.ok ? { ok: true, seed: kr.key.seed, pub: kr.key.pub } : kr;
      }).then(function (r) { return r || { ok: false, error: "lock_failed" }; });
    }).catch(function () { return { ok: false, error: "identity_failed" }; });
  };
  Wallet.prototype.sealIdentity = function () {
    var self = this;
    var SA = _SA();
    if (!SA) return Promise.resolve({ ok: false, error: "auth_unavailable" });
    return this._sealSeedOf().then(function (r) {
      if (!r || !r.ok) return r || { ok: false, error: "identity_failed" };
      return { ok: true, pub: r.pub, keyId: SA.keyIdOf(r.pub), backend: self.backend || "legacy" };
    });
  };
  Wallet.prototype.sealTrustKey = function (pub, label) {
    var self = this;
    var SA = _SA();
    if (!SA || typeof pub !== "string" || pub.length !== 64 || !SA.isHex(pub)) {
      return Promise.resolve({ ok: false, error: "bad_pub" });
    }
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store && self._store.sealTrustKey) {
        return self._store.sealTrustKey(pub, label).catch(function () { return { ok: false, error: "store_error" }; });
      }
      if (self.backend === "blocked") return { ok: false, error: "idb_blocked" };
      return self._locked(function () {
        var list = _legacySealTrustRead();
        if (list.indexOf(pub) < 0) list.push(pub);
        var raw = JSON.stringify(list);
        try {
          localStorage.setItem(SEALAUTH_TRUST, raw);
          if (localStorage.getItem(SEALAUTH_TRUST) !== raw) throw new Error("readback");
        } catch (e) { return { ok: false, error: "trust_write_failed" }; }
        return { ok: true, trusted: list.length, keyId: SA.keyIdOf(pub) };
      }).then(function (r) { return r || { ok: false, error: "lock_failed" }; });
    }).catch(function () { return { ok: false, error: "trust_failed" }; });
  };
  Wallet.prototype.sealTrustedKeys = function () {
    var self = this;
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store && self._store.sealTrustedKeys) {
        return self._store.sealTrustedKeys().then(function (list) { return { ok: true, keys: list || [] }; });
      }
      if (self.backend === "blocked") return { ok: false, error: "idb_blocked" };
      return { ok: true, keys: _legacySealTrustRead() };
    }).catch(function () { return { ok: false, error: "trust_failed" }; });
  };

  /* ================= R33-2：完整钱包备份与恢复 =================
   * exportWalletBackup()  → {ok, backup}：全部持久化状态的快照。
   *   · idb 后端：Store.fullBackup()（全部 object store 键值 + 计数 + hash128 指纹）。
   *   · legacy 后端：localStorage slot_* 全键快照（同前缀口径，不做结构假设）。
   * importWalletBackup(backup, opts) → {ok, restored, counts|verify}
   *   · idb：restoreFullBackup 清库写回 + 读回计数比对 + 业务校验（余额非负、
   *     幂等回执键数与备份一致）。
   *   · legacy：slot_* 全键写回 + 读回比对。
   * 恢复是覆盖性操作：调用方（页面）须先显式确认；本方法不合并、不清空无关键以外的状态。 */
  /* R34-3：备份口令加密（WebCrypto，浏览器内自包含，无外部依赖）。
     方案：PBKDF2-SHA256（210000 轮，随机 16B 盐）派生 AES-256-GCM 密钥，
     随机 12B IV 加密整个备份 JSON。封装格式 v2：
     { v:2, proto:"casino-wallet-backup-enc", kdf:{algo:"PBKDF2-SHA256", iters, salt(b64)},
       enc:"AES-GCM", iv(b64), data(b64), at }
     未加密格式保持 v1（proto "casino-wallet-backup"），import 侧 decryptWalletBackup 解封装。
     注意：v1 明文备份含设备身份私钥种子（sealAuth store），导出结果带 sensitive 标记，
     调用方必须提示用户不要当普通文件分享；提供口令则整包加密。 */
  var PBKDF2_ITERS = 210000;
  /* R35-4：迭代次数门禁——下限防一击即破，上限防恶意备份用超大 iters 让浏览器长时间
     卡死在密钥派生（DoS）。合法范围约 1 秒 ~ 15 秒（现代浏览器 PBKDF2-SHA256 速度）。 */
  var PBKDF2_ITERS_MIN = 60000;
  var PBKDF2_ITERS_MAX = 600000;
  function _b64(buf) {
    var u = new Uint8Array(buf), s = "";
    for (var i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
    return btoa(s);
  }
  function _unb64(s) {
    var b = atob(String(s)), u = new Uint8Array(b.length);
    for (var i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
    return u;
  }
  function _encBackup(backupJson, passphrase) {
    if (!window.crypto || !window.crypto.subtle || !window.TextEncoder) {
      return Promise.reject(new Error("crypto_unavailable"));
    }
    var salt = window.crypto.getRandomValues(new Uint8Array(16));
    var iv = window.crypto.getRandomValues(new Uint8Array(12));
    var te = new TextEncoder();
    return window.crypto.subtle.importKey("raw", te.encode(String(passphrase)), "PBKDF2", false, ["deriveKey"])
      .then(function (pk) {
        return window.crypto.subtle.deriveKey(
          { name: "PBKDF2", salt: salt, iterations: PBKDF2_ITERS, hash: "SHA-256" },
          pk, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
      })
      .then(function (key) {
        return window.crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, key, te.encode(backupJson));
      })
      .then(function (ct) {
        return {
          v: 2, proto: "casino-wallet-backup-enc", at: Date.now(),
          kdf: { algo: "PBKDF2-SHA256", iters: PBKDF2_ITERS, salt: _b64(salt) },
          enc: "AES-GCM", iv: _b64(iv), data: _b64(ct)
        };
      });
  }
  function _decBackup(env, passphrase) {
    /* R35-4：封装字段严格校验 + 口令合法性（在进入 WebCrypto 之前，fail-closed） */
    if (!env || env.proto !== "casino-wallet-backup-enc" || env.v !== 2 ||
        !env.kdf || env.kdf.algo !== "PBKDF2-SHA256" || env.enc !== "AES-GCM" ||
        !env.iv || !env.data) {
      return Promise.reject(new Error("bad_enc_backup"));
    }
    var iters = +env.kdf.iters;
    if (!isFinite(iters) || iters < PBKDF2_ITERS_MIN || iters > PBKDF2_ITERS_MAX) {
      return Promise.reject(new Error("bad_kdf_iters"));
    }
    /* R35.1-2：口令类型门禁——非字符串（0/false/对象）拒绝；R35-4：空串拒绝 */
    if (typeof passphrase !== "string") {
      return Promise.reject(new Error("invalid_passphrase_type"));
    }
    if (passphrase.length === 0) {
      return Promise.reject(new Error("empty_passphrase"));
    }
    var td = new TextDecoder();
    var te = new TextEncoder();
    return window.crypto.subtle.importKey("raw", te.encode(String(passphrase)), "PBKDF2", false, ["deriveKey"])
      .then(function (pk) {
        return window.crypto.subtle.deriveKey(
          { name: "PBKDF2", salt: _unb64(env.kdf.salt), iterations: iters, hash: "SHA-256" },
          pk, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
      })
      .then(function (key) {
        return window.crypto.subtle.decrypt({ name: "AES-GCM", iv: _unb64(env.iv) }, key, _unb64(env.data));
      })
      .then(function (pt) { return JSON.parse(td.decode(pt)); })
      .catch(function (e) {
        /* GCM 认证失败（错口令或密文被改）与其他错误区分 */
        throw new Error(e && e.name === "OperationError" ? "wrong_passphrase" : "decrypt_failed");
      });
  }
  var LS_PREFIX = "slot_";
  Wallet.prototype.exportWalletBackup = function (opts) {
    var self = this;
    return this.ready.then(function () {
      function finish(fb) {
        /* R35.1-2：口令类型门禁——「传入口令位」的判定按 in 检查：null/0/false/对象/
           空串等一切非「非空字符串」取值都拒绝，绝不静默降级为明文导出
           （用户以为加密了实际没有）。不传 opts 或不带 passphrase 键才是明文导出。 */
        if (opts && "passphrase" in opts) {
          var pp = opts.passphrase;
          if (typeof pp !== "string" || pp.length === 0) {
            return { ok: false, error: (typeof pp !== "string") ? "invalid_passphrase_type" : "empty_passphrase" };
          }
          return _encBackup(JSON.stringify(fb), pp).then(function (env) {
            return { ok: true, backend: (self.backend === "idb" ? "idb" : "legacy"), backup: env, encrypted: true };
          });
        }
        /* 明文导出：含设备身份私钥种子，标记 sensitive 供界面警示 */
        return { ok: true, backend: (self.backend === "idb" ? "idb" : "legacy"), backup: fb, encrypted: false, sensitive: true };
      }
      if (self.backend === "idb" && self._store && self._store.fullBackup) {
        return self._store.fullBackup().then(finish);
      }
      if (self.backend === "blocked") return { ok: false, error: "idb_blocked" };
      /* legacy：全 slot_* 键快照 */
      var rows = [], n = 0;
      try {
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (k && k.indexOf(LS_PREFIX) === 0) {
            rows.push({ k: k, v: localStorage.getItem(k) });
            n++;
          }
        }
      } catch (eR) { return { ok: false, error: "read_failed" }; }
      var SS = _SS();
      var parts = [];
      rows.forEach(function (r) { parts.push(r.k + "|" + String(r.v)); });
      return finish({
        v: 1, proto: "casino-wallet-backup", at: Date.now(),
        stores: { __local__ : { n: n, rows: rows } },
        sha: SS ? SS.hash128(parts.join("|")) : null
      });
    }).catch(function (e) {
      if (e && e.message === "crypto_unavailable") return { ok: false, error: "crypto_unavailable" };
      return { ok: false, error: "backup_failed" };
    });
  };
  /* R34-3：v2 加密封装解封装（解出 v1 明文备份后再走 importWalletBackup） */
  Wallet.prototype.decryptWalletBackup = function (env, passphrase) {
    return _decBackup(env, passphrase).then(function (fb) {
      return { ok: true, backup: fb };
    }).catch(function (e) {
      return { ok: false, error: e && e.message ? e.message : "decrypt_failed" };
    });
  };
  /* R35.1-1：恢复后重建 Legacy 降级独立镜像（以恢复后的 IDB 为权威数据源）。
     背景：恢复较早备份时，R35-3 的 force 镜像刷新只覆盖「单键状态 + PENDING 独立键 +
     余额/奖池/journal」；slot_settle_/slot_arcsettle_/slot_settleseal_/slot_winq_ 这批
     独立降级证据键**不在**单键状态里，恢复后仍是恢复前（可能更新）的记录——一旦 IDB
     故障降级，_legacyEnsure 会把这批「备份之后」的幂等/统计记录合并回来，与恢复出的
     旧账本不一致（重复派彩 / 幽灵统计）。
     重建策略（分清「恢复后的有效历史」与「过期残留」，绝不无脑清光）：
       · settlements 热表（store.listSettlements）→ 重写 slot_settle_ 独立键 + 单键热表；
         删除热表之外的 slot_settle_ 残留键（那些是恢复前写入的）。
       · settlementsArchive（store.listArchivedSettlements，limit 0 = 全量）→ 重写
         slot_arcsettle_ 键；删除归档之外的残留键。
       · settlementSeals（store.exportSettleSeals）→ 重建 slot_settleseal_ 分块
         （_sealChunkState 尊重台账 nextSeq，分块键序号不与外置段冲突），并清掉
         重建集合之外的本地分块；封存台账本身不重建——外置段承诺（Root Marker off>0）
         仍然成立，_sealManSync 会按本地分块自愈段条目。
       · winEvents（store.listWinEvents(game, 0)）→ 重写 slot_winq_ 键；删除队列外残留。
       · journal/PENDING 不在此处动——R35-3 的 _mirrorFrom(snap,{force}) 已经按
         snap.txns 全量重建（先写后清、失败保旧）。
     任一步失败不掩盖恢复成功：结果带 warn 标记（mirror_rebuild_skipped），下次资金
     操作的 _afterIdb 增量镜像会继续收敛。 */
  Wallet.prototype._rebuildLegacyMirrorAfterRestore = function () {
    var self = this;
    var st = this._store;
    var out = { ok: true, settlements: 0, arcSettlements: 0, seals: 0, winEvents: 0 };
    /* R35.3：重建前置标记——先把镜像标记为 rebuilding 再动任何数据。若连标记都写不进
       （配额耗尽），说明 localStorage 已不可写，镜像重建必然失败——直接中止且绝不
       清理任何旧镜像（fail-closed；旧镜像保持恢复前状态，legacy 引导会读到旧标记或
       无标记，与既有兼容语义一致）。 */
    if (!_mvWrite("rebuilding")) {
      return Promise.resolve({ ok: false, reason: "mirror_marker_unwritable" });
    }
    return Promise.all([
      st.listSettlements ? st.listSettlements().catch(function () { return null; }) : Promise.resolve(null),
      st.listArchivedSettlements ? st.listArchivedSettlements(0).catch(function () { return null; }) : Promise.resolve(null),
      st.exportSettleSeals ? st.exportSettleSeals().catch(function () { return null; }) : Promise.resolve(null),
      st.listWinEvents ? st.listWinEvents(self.game, 0).catch(function () { return null; }) : Promise.resolve(null),
      /* R35.2：封存台账一并前置读取——任何一张权威表（含台账）读取失败都整体短路，
         不允许「台账失败但热表/归档已重写」的半更新状态 */
      (st.exportSealManifest && _SS()) ? st.exportSealManifest("settle").catch(function () { return null; }) : Promise.resolve(null)
    ]).then(async function (rs) {
      var hot = rs[0], arc = rs[1], seals = rs[2], we = rs[3];
      var manRes352 = rs[4];
      var fail = null;
      /* P1（R35.2）：任意权威表读取失败（null）→ 不进行任何镜像重建与清理，
         整体返回失败（mirror_rebuild_skipped）——绝不把「部分失败」伪装成成功，
         也不允许「hot 失败但 arc/seals 成功」这类混合半更新状态。空表（[]/{}）
         与读失败（null）严格区分：空表照常清理，读失败原样保留全部旧镜像。
         R35.3：失败路径保持 rebuilding 标记（legacy 引导阻断），不伪装 ready。 */
      if (hot == null || arc == null || seals == null || we == null || manRes352 == null) {
        return { ok: false, reason: "mirror_read_failed",
                 missing: (hot == null ? "settlements," : "") + (arc == null ? "archive," : "") +
                          (seals == null ? "seals," : "") + (we == null ? "winEvents," : "") +
                          (manRes352 == null ? "sealManifest" : "") };
      }
      function put(k, v) {
        try { localStorage.setItem(k, v); if (localStorage.getItem(k) !== v) throw new Error("rb"); }
        catch (eW) { fail = fail || "mirror_write_failed"; }
      }
      /* keep 必须按完整 localStorage 键名（含 prefix+encodeURIComponent）对齐，
         否则刚写入的键会被误判为残留删除（R35.1 测试 d3 曾暴露此 bug） */
      function delKeys(prefix, keepFull) {
        _lsKeys(prefix).forEach(function (k) {
          if (keepFull[k]) return;
          try { localStorage.removeItem(k); } catch (eD) { fail = fail || "mirror_write_failed"; }
        });
      }
      /* ---- settlements 热表：重写独立键 + 删除热表外残留 ---- */
      if (hot) {
        var hotFull = {};
        for (var hk in hot) {
          if (!Object.prototype.hasOwnProperty.call(hot, hk)) continue;
          var fk = SKEY_P + encodeURIComponent(hk);
          hotFull[fk] = 1;
          put(fk, JSON.stringify(hot[hk]));
          out.settlements++;
        }
        delKeys(SKEY_P, hotFull);
        /* 同步差分缓存，避免下次 _commitLegacy 用陈旧 _ssSynced 跳写 */
        self._ssSynced = {};
        for (var hk2 in hot) self._ssSynced[hk2] = JSON.stringify(hot[hk2]);
        /* 单键状态热表同步（_settleHotSplit 语义与 _commitLegacy 一致） */
        try {
          var cur = null;
          try { cur = JSON.parse(localStorage.getItem(STATE_KEY)); } catch (e) {}
          if (cur && cur.v === 2) {
            var merged = (cur.settlements && typeof cur.settlements === "object") ? cur.settlements : {};
            for (var mk in hot) merged[mk] = hot[mk];
            cur.settlements = _settleHotSplit(merged, SETTLE_HOT_MAX).hot;
            localStorage.setItem(STATE_KEY, JSON.stringify(cur));
          }
        } catch (eS) { fail = fail || "mirror_write_failed"; }
      }
      /* R35.3：分层 fail-fast——热表写入失败立即中止（保持 rebuilding 标记），
         绝不继续归档/封存/队列重建，更不做任何 delKeys 清理 */
      if (fail) { out.ok = false; out.reason = fail; return out; }
      /* ---- settlementsArchive：重写归档键 + 删除归档外残留 ----
         P1（R35.2）：arc 为 null（store 不支持/读取失败）绝不清理——空数组与读失败严格区分，
         读失败时旧镜像原样保留（先读取全部权威表，任何一张失败即整体跳过清理）。 */
      if (arc) {
        var arcFull = {};
        for (var ai = 0; ai < arc.length; ai++) {
          var it = arc[ai];
          if (!it || it.skey == null) continue;
          var afk = ARCKEY_P + encodeURIComponent(it.skey);
          arcFull[afk] = 1;
          put(afk, JSON.stringify(it.rec));
          out.arcSettlements++;
        }
        delKeys(ARCKEY_P, arcFull);
      }
      /* R35.3：归档层写失败同样 fail-fast 中止 */
      if (fail) { out.ok = false; out.reason = fail; return out; }
      /* ---- settlementSeals：重建封存分块 + 整体替换本地台账 ----
         P1（R35.2）：恢复后 IDB 的封存台账（sealManifest/sealSegments）已随备份回到
         备份时点——这是权威状态。重建 = 按台账段号逐段重写本地分块（每段一个
         slot_settleseal_<seq-1> 键，保持「分块序号 = 段序号-1」协议不变量），再把
         本地台账（slot_sealman_settle / 页键 / Root Marker）整体替换为 IDB 内容。
         此前 R35.1 的增量式写法有两个缺陷（评审 P1-1）：混合分块（有效+过期指纹）
         不进 writes 被整块误删、进 writes 的混合分块反而留下过期指纹——指纹粒度
         处理在冻结段语义下不可行（段元数据/布隆/链覆盖整个分块），因此采用段协议
         整体采纳：以恢复后台账为准逐段重建，分块与台账精确一致。
         正确性约束：
           · offloaded 段：本地分块保留旧内容不动（记录已外置出 IDB，无权威载荷；
             台账恢复后布隆/摘要回到备份时点，过期指纹查询经台账 miss，无幽灵幂等）；
           · open 段载荷 = 权威记录按段号 s 分组 + 无段号记录并入最靠后 open 段；
           · 两阶段写：分块+台账+Root Marker 全部写入并读回成功才清协议外旧键；
             任一失败整体回滚（undo 链），保留全部旧分块与旧台账（fail-closed）；
           · 台账分页格式与 legacy 相同（同构数据，来自同一 SealSegments 模块）。 */
      if (seals) {
        var SS352 = _SS();
        /* manRes352 已在前置并行读取阶段完成（R35.2：失败已在入口短路），此处必非 null */
        if (!manRes352) fail = fail || "seal_manifest_unavailable";
        else {
          var man352 = manRes352.man;
          var segs352 = (man352 && Array.isArray(man352.segments)) ? man352.segments : [];
          /* 1) 记录按段号 s 分组（无段号记录 = archiveHistory 直写、台账未同步；
             无台账时全部并入单一新 open 段，有台账时并入最靠后 open 段） */
          var byS352 = {}, pend352 = {};
          for (var sk352 in seals) {
            if (!Object.prototype.hasOwnProperty.call(seals, sk352)) continue;
            var rec352 = seals[sk352];
            if (!rec352 || typeof rec352 !== "object") continue;
            var sq352 = (typeof rec352.s === "number" && rec352.s >= 1) ? Math.floor(+rec352.s) : null;
            if (sq352 != null) {
              var g0 = (byS352[sq352] = byS352[sq352] || {});
              g0[sk352] = rec352;
            } else {
              pend352[sk352] = rec352;   /* 值 = 记录本体（不嵌套），并入 open 段时直接 cleanValue */
            }
          }
          /* 1b) IDB 无台账但有封存行（archiveHistory 从未触发台账同步）：
             构造单 open 段台账（seq=1，全部无段号记录并入），写入后本地分块即权威。
             台账缺失 + Root Marker off=0 = 从未外置。注意同步更新 segs352（下游
             分块循环与台账写入都依赖它）。 */
          if (!man352) {
            if (SS352.newManifest) {
              man352 = SS352.newManifest("settle", SEAL_CHUNK_MAX);
              var newSeg352 = { seq: 1, state: "open", count: 0, cap: SEAL_CHUNK_MAX,
                                digest: null, bloom: null, bloomDigest: null,
                                firstT: 0, lastT: 0, prevChain: null, chain: null,
                                createdAt: Date.now(), frozenAt: null };
              man352.segments = [newSeg352];
              man352.nextSeq = 1;
              segs352 = man352.segments;
            } else { man352 = null; }
          }
          var writes352 = {};                     /* 分块键 → 载荷 */
          var openSeqs352 = {};
          for (var si352 = 0; si352 < segs352.length; si352++) {
            var segE352 = segs352[si352];
            if (segE352 && segE352.state === "open") openSeqs352[Math.floor(+segE352.seq)] = 1;
          }
          for (var si2 = 0; si2 < segs352.length; si2++) {
            var se352 = segs352[si2];
            if (!se352 || se352.state === "offloaded") continue;   /* 外置段：本地分块不动 */
            var seqN352 = Math.floor(+se352.seq);
            if (!(seqN352 >= 1)) continue;
            var body352 = {};
            var grp2 = byS352[seqN352] || {};
            for (var gk352 in grp2) {
              if (!Object.prototype.hasOwnProperty.call(grp2, gk352)) continue;
              body352[gk352] = SS352.cleanValue(grp2[gk352]);
            }
            if (openSeqs352[seqN352]) {
              for (var pk352 in pend352) {
                if (!Object.prototype.hasOwnProperty.call(pend352, pk352)) continue;
                body352[pk352] = SS352.cleanValue(pend352[pk352]);
                delete pend352[pk352];
              }
            }
            writes352[SEALKEY_P + (seqN352 - 1)] = JSON.stringify(body352);
          }
          /* 无段号记录仍有剩余且 open 段容量已满 → 顺延开新分块（与 syncSealSegments 行为一致） */
          if (Object.keys(pend352).length && segs352.length) {
            var maxSeqM352 = 0;
            for (var mi352 = 0; mi352 < segs352.length; mi352++) {
              if (segs352[mi352] && +segs352[mi352].seq > maxSeqM352) maxSeqM352 = Math.floor(+segs352[mi352].seq);
            }
            var nextSeqM352 = (man352 && man352.nextSeq > maxSeqM352) ? Math.floor(+man352.nextSeq) : maxSeqM352 + 1;
            var body353 = {};
            for (var pk353 in pend352) {
              if (!Object.prototype.hasOwnProperty.call(pend352, pk353)) continue;
              body353[pk353] = SS352.cleanValue(pend352[pk353]);
            }
            writes352[SEALKEY_P + (nextSeqM352 - 1)] = JSON.stringify(body353);
          }
          /* 2) 台账键替换集：单体/根键 + 页键（分页格式与 legacy 相同） */
          var manWrites352 = {};
          if (man352) {
            if (segs352.length <= SEALPAGE_SEGS) {
              var mono352 = {};
              for (var mk352 in man352) {
                if (!Object.prototype.hasOwnProperty.call(man352, mk352)) continue;
                if (mk352 === "paged" || mk352 === "pages" || mk352 === "segCount") continue;
                mono352[mk352] = man352[mk352];
              }
              mono352.segments = segs352;
              manWrites352[_sealManKey("settle")] = JSON.stringify(mono352);
            } else {
              var root352 = {};
              for (var mk353 in man352) {
                if (!Object.prototype.hasOwnProperty.call(man352, mk353)) continue;
                if (mk353 === "segments" || mk353 === "paged" || mk353 === "pages" || mk353 === "segCount") continue;
                root352[mk353] = man352[mk353];
              }
              var pagesMeta352 = [], pageBodies352 = {};
              for (var p352 = 0; p352 * SEALPAGE_SEGS < segs352.length; p352++) {
                var ch352 = segs352.slice(p352 * SEALPAGE_SEGS, (p352 + 1) * SEALPAGE_SEGS);
                pageBodies352[_sealPageKey("settle", p352)] = JSON.stringify({ p: p352, segs: ch352 });
                pagesMeta352.push({ p: p352, from: +ch352[0].seq, to: +ch352[ch352.length - 1].seq,
                                    n: ch352.length, d: _sealPageDigest(ch352) });
              }
              root352.paged = 2; root352.segCount = segs352.length; root352.pages = pagesMeta352;
              manWrites352[_sealManKey("settle")] = JSON.stringify(root352);
              for (var pbk in pageBodies352) manWrites352[pbk] = pageBodies352[pbk];
            }
          }
          /* 3) 两阶段写（分块 + 台账全部成功才进入清理阶段）：被覆盖键先入 undo */
          var undo352 = {}, touched352 = {};
          for (var wk352 in writes352) touched352[wk352] = 1;
          for (var mk354 in manWrites352) {
            touched352[mk354] = 1;
            touched352[_sealRootKey("settle")] = 1;
          }
          _lsKeys(SEALKEY_P).forEach(function (k352) { touched352[k352] = 1; });
          _lsKeys(_sealManKey("settle") + "_p").forEach(function (k353) { touched352[k353] = 1; });
          for (var tk352 in touched352) {
            try { undo352[tk352] = localStorage.getItem(tk352); } catch (eG352) { undo352[tk352] = null; }
          }
          var allWrites352 = {};
          for (var wa in writes352) allWrites352[wa] = writes352[wa];
          for (var wb in manWrites352) allWrites352[wb] = manWrites352[wb];
          var okAll352 = true;
          for (var wc in allWrites352) {
            try {
              localStorage.setItem(wc, allWrites352[wc]);
              if (localStorage.getItem(wc) !== allWrites352[wc]) throw new Error("rb352");
            } catch (eW352) { okAll352 = false; break; }
          }
          if (okAll352 && man352) {
            /* 4) Root Marker 重算（off = 恢复后台账 offloaded 段计数，只增不减） */
            var offCnt352 = 0;
            for (var oi352 = 0; oi352 < segs352.length; oi352++) {
              if (segs352[oi352] && segs352[oi352].state === "offloaded") offCnt352++;
            }
            var prevOff352 = 0;
            try { var po352 = JSON.parse(undo352[_sealRootKey("settle")]); if (po352 && po352.off > 0) prevOff352 = +po352.off; } catch (eP352) {}
            var rv352 = JSON.stringify({ v: 1, kind: "settle", off: Math.max(prevOff352, offCnt352),
                                         gen: man352.gen || 0, t: Date.now() });
            try {
              localStorage.setItem(_sealRootKey("settle"), rv352);
              if (localStorage.getItem(_sealRootKey("settle")) !== rv352) throw new Error("root352");
            } catch (eR352) { okAll352 = false; }
          }
          if (okAll352) {
            /* 5) 清理：协议外旧分块键（不在恢复后台账 nextSeq 之前的序号）+ 过期页键 */
            var keepChunks352 = {};
            for (var kc in writes352) keepChunks352[kc] = 1;
            for (var si3 = 0; si3 < segs352.length; si3++) {
              var se3 = segs352[si3];
              if (se3 && Math.floor(+se3.seq) >= 1) keepChunks352[SEALKEY_P + (Math.floor(+se3.seq) - 1)] = 1;
            }
            var nextSeqK352 = (man352 && man352.nextSeq > 0) ? Math.floor(+man352.nextSeq) : 1;
            _sealChunkKeys().forEach(function (ck353) {
              if (keepChunks352[ck353]) return;
              var n353 = +ck353.slice(SEALKEY_P.length) || 0;
              if (n353 < nextSeqK352) return;   /* 协议当前范围（含外置段键位）保守保留 */
              try { localStorage.removeItem(ck353); } catch (eD353) {}
            });
            var pageKeep352 = {};
            for (var mk355 in manWrites352) if (mk355.indexOf(_sealManKey("settle") + "_p") === 0) pageKeep352[mk355] = 1;
            _lsKeys(_sealManKey("settle") + "_p").forEach(function (pk355) {
              if (pageKeep352[pk355]) return;
              try { localStorage.removeItem(pk355); } catch (eD354) {}
            });
            out.seals = Object.keys(seals).length;
          }
          if (!okAll352) {
            /* 6) 任一失败：整体回滚到恢复前状态并标记失败（fail-closed） */
            for (var ub352 in undo352) {
              try {
                if (undo352[ub352] === null) localStorage.removeItem(ub352);
                else localStorage.setItem(ub352, undo352[ub352]);
              } catch (eU352) {}
            }
            fail = fail || "mirror_write_failed";
          }
        }
      }
      /* R35.3：封存层失败 fail-fast 中止（保持 rebuilding 标记），不继续队列重建 */
      if (fail) { out.ok = false; out.reason = fail; return out; }
      /* ---- winEvents：重写队列键 + 删除队列外残留 ---- */
      if (we) {
        var qFull = {};
        for (var wi = 0; wi < we.length; wi++) {
          var ev = we[wi];
          if (!ev || !ev.id) continue;
          var qfk = QKEY_P + encodeURIComponent(ev.id);
          qFull[qfk] = 1;
          put(qfk, JSON.stringify(ev));
          out.winEvents++;
        }
        delKeys(QKEY_P, qFull);
        self._qSynced = null;   /* 差分缓存作废，下次 _commitLegacy 全量重写 */
      }
      out.ok = !fail;
      if (fail) out.reason = fail;
      /* R35.3：全部分层重建成功 → 终写 ready 标记（legacy 引导此后放行）。
         标记写入失败 = 配额仍异常 → 整体重建判定失败（镜像内容虽已更新，但
         无 ready 标记时 legacy 会阻断——宁可阻断也不放行未验证状态）。 */
      if (out.ok) {
        if (!_mvWrite("ready")) { out.ok = false; out.reason = "mirror_marker_unwritable"; }
      }
      return out;
    });
  };

  /* R34-1：恢复预校验错误统一映射（store_set_mismatch/sha_mismatch/count_mismatch/
     bad_rows/sha_unavailable 等来自 idb_store 预校验，透传给调用方区分原因） */
  function _mapRestoreError(msg) {
    var m = String(msg || "");
    if (m === "bad_backup" || m === "bad_backup_local" ||
        m.indexOf("store_missing:") === 0 || m.indexOf("store_set_mismatch") === 0 ||
        m.indexOf("count_mismatch:") === 0 || m.indexOf("bad_rows:") === 0 ||
        m.indexOf("bad_count:") === 0 || m.indexOf("sha_") === 0 ||
        m.indexOf("write_failed:") === 0) {
      return { ok: false, error: m };
    }
    return { ok: false, error: "restore_failed", detail: m };
  }
  Wallet.prototype.importWalletBackup = function (backup) {
    var self = this;
    return this.ready.then(function () {
      if (!backup || typeof backup !== "object" || backup.proto !== "casino-wallet-backup" ||
          !backup.stores || typeof backup.stores !== "object") {
        return { ok: false, error: "bad_backup" };
      }
      if (self.backend === "idb" && self._store && self._store.restoreFullBackup) {
        /* R35.4 P1-1：rebuilding 标记前移到 IDB 破坏性恢复事务**之前**。
           此前标记在 _rebuildLegacyMirrorAfterRestore 内才写，若 restoreFullBackup
           已提交但 snapshot()/镜像刷新失败，旧 Legacy 独立镜像仍会被当作有效账本。
           现在：标记写不进 → 直接拒绝恢复（DB 未触碰）；仅当 restoreFullBackup
           确认失败（预校验失败/事务 abort，DB 原库不变）才还原原标记；一旦恢复
           事务提交成功，后续 snapshot/镜像重建的任何失败都保持 rebuilding。 */
        var prevMv354 = null;
        try { prevMv354 = localStorage.getItem(MIRRORVALID_KEY); } catch (eMv0) {}
        if (!_mvWrite("rebuilding")) {
          return { ok: false, error: "mirror_marker_unwritable" };
        }
        var dbCommitted354 = false;
        return self._store.restoreFullBackup(backup).then(function (counts) {
          dbCommitted354 = true;   /* 单事务已提交：此后任何失败都不得还原标记 */
          /* R34-1：预校验（store 双向一致 + sha + 行数）已前置到写库之前，
             写库本身是单事务原子操作（失败 abort 原库不变），此处只剩读回计数复核 */
          var mismatch = [];
          Object.keys(backup.stores).forEach(function (name) {
            var want = (backup.stores[name] && backup.stores[name].n) || 0;
            var got = counts[name];
            if (got !== want) mismatch.push(name + ":" + got + "/" + want);
          });
          if (mismatch.length) return { ok: false, error: "count_mismatch", detail: mismatch, counts: counts };
          /* R35-3：恢复成功必须强制刷新镜像并广播——恢复的快照 seq 低于当前镜像 seq，
             普通快照刷新会被 seq 守卫拒收，balance() 将继续显示恢复前的旧余额。
             snapshot+force 覆盖全部镜像键，notifyOthers 通知其他标签页重读。 */
          return self._store.snapshot().then(function (snap) {
            /* R35.5-1：_mirrorFrom 严格返回关键镜像（余额/SEQ/单键状态/独立 PENDING 键）
               是否全部写入成功。PENDING 独立键写失败时它保留旧证据并返回 false——
               恢复流程必须据此保持 rebuilding 标记、跳过独立镜像重建，绝不进入 ready。 */
            var mirrorOk = self._mirrorFrom(snap, { force: true });
            notifyOthers(self.game, snap);
            /* 业务校验：余额非负（镜像已同步，页面读到的就是恢复后余额） */
            if (snap.credits == null || snap.credits < 0 || (snap.card != null && snap.card < 0)) {
              return { ok: false, error: "balance_invalid", balances: { credits: snap.credits, card: snap.card } };
            }
            if (!mirrorOk) {
              return { ok: true, restored: true, backend: "idb", counts: counts,
                       warn: "mirror_rebuild_skipped", detail: "mirror_from_incomplete",
                       mirrorValid: "rebuilding" };
            }
            /* R35.1-1：以恢复后的 IDB 为权威重建 Legacy 降级独立镜像
               （settle_/arcsettle_/settleseal_/winq_ 独立键不在单键状态里，恢复后仍是
               恢复前的记录——降级时 _legacyEnsure 会把「备份之后」的幂等/统计记录合并回来）。
               失败不掩盖恢复成功：warn 标记，下次增量镜像自愈。 */
            return self._rebuildLegacyMirrorAfterRestore().then(function (rb) {
              var res351 = { ok: true, restored: true, backend: "idb", counts: counts };
              if (rb && rb.ok) res351.mirrorRebuild = rb;
              else {
                res351.warn = "mirror_rebuild_skipped";
                res351.detail = rb && rb.reason ? rb.reason : "rebuild_failed";
              }
              return res351;
            }).catch(function (eRb) {
              return { ok: true, restored: true, backend: "idb", counts: counts,
                       warn: "mirror_rebuild_skipped",
                       detail: eRb && eRb.message ? eRb.message : "rebuild_failed" };
            });
          }).catch(function (eSnap) {
            /* R35.4 P1-1：DB 已回到旧备份，但快照刷新失败 → 保持 rebuilding 标记，
               旧 Legacy 镜像不得被当作有效账本（返回 warn 不掩盖恢复成功） */
            return { ok: true, restored: true, backend: "idb", counts: counts, warn: "mirror_refresh_skipped",
                     detail: eSnap && eSnap.message ? eSnap.message : "", mirrorValid: "rebuilding" };
          });
        }).catch(function (e) {
          /* 仅在确认 DB 恢复事务未提交（预校验失败/事务 abort）时还原原标记；
             还原失败也保持 rebuilding（fail-closed，宁可阻断不可放行）。 */
          if (!dbCommitted354) {
            try {
              if (prevMv354 === null) localStorage.removeItem(MIRRORVALID_KEY);
              else localStorage.setItem(MIRRORVALID_KEY, prevMv354);
            } catch (eMvR) {}
          }
          return _mapRestoreError(e && e.message ? e.message : "");
        });
      }
      if (self.backend === "blocked") return { ok: false, error: "idb_blocked" };
      /* R34-1/R35：legacy 严格快照恢复——与 IDB 同口径的预校验全部前置到破坏性写之前
         （R35-1：行数自洽 + sha 指纹重算 + 键合法性；失败不触碰原库）。
         恢复 = 删除目标端全部备份外 slot_* 键 + 写备份内容，任一步失败整体回滚
         （R35-2：undo 链对备份中目标端没有的新建键记录 v:null，失败时一并删除）。 */
      var src = backup.stores.__local__;
      if (!src || !Array.isArray(src.rows)) return { ok: false, error: "bad_backup_local" };
      /* ---- 预校验（无副作用） ---- */
      var SS35 = _SS();
      var parts35 = [], bkKeys35 = {};
      for (var i0 = 0; i0 < src.rows.length; i0++) {
        var row0 = src.rows[i0];
        if (!row0 || typeof row0.k !== "string" || row0.k.indexOf(LS_PREFIX) !== 0) {
          return { ok: false, error: "bad_key" };
        }
        if (bkKeys35[row0.k]) return { ok: false, error: "duplicate_key:" + row0.k };
        bkKeys35[row0.k] = 1;
        parts35.push(row0.k + "|" + String(row0.v));
      }
      if (typeof src.n !== "number" || src.n < 0 || src.n !== src.rows.length) {
        return { ok: false, error: "count_mismatch" };
      }
      if (!SS35 || !backup.sha) return { ok: false, error: "sha_unavailable" };
      if (SS35.hash128(parts35.join("|")) !== backup.sha) return { ok: false, error: "sha_mismatch" };
      /* ---- 破坏性写（带完整 undo 链） ---- */
      var undo = [], failed = null;
      try {
        /* 目标端现有 slot_* 键全部入 undo（含删除权）；备份键集合先扫出 */
        var lsKeys = [];
        for (var i = 0; i < localStorage.length; i++) {
          var ck = localStorage.key(i);
          if (ck && ck.indexOf(LS_PREFIX) === 0) lsKeys.push(ck);
        }
        lsKeys.forEach(function (ck) {
          try { undo.push({ k: ck, v: localStorage.getItem(ck) }); } catch (eG) { undo.push({ k: ck, v: null }); }
        });
        /* R35-2：备份中目标端没有的键是「新建键」——undo 预记 v:null，
           回滚时 removeItem，杜绝恢复失败后新建键残留 */
        lsKeys.forEach(function (ck) { delete bkKeys35[ck]; });
        Object.keys(bkKeys35).forEach(function (nk) { undo.push({ k: nk, v: null }); });
        /* 删除备份中没有的键 */
        lsKeys.forEach(function (ck) { if (backup.stores.__local__.rows.every(function (r) { return r.k !== ck; })) {
          localStorage.removeItem(ck);
        } });
        /* 写备份内容并逐键读回 */
        for (var i2 = 0; i2 < src.rows.length; i2++) {
          var row = src.rows[i2];
          localStorage.setItem(row.k, String(row.v));
          if (localStorage.getItem(row.k) !== String(row.v)) { failed = "readback_mismatch"; break; }
        }
      } catch (eW) { failed = "write_failed"; }
      if (failed) {
        for (var u = undo.length - 1; u >= 0; u--) {
          try {
            if (undo[u].v === null) localStorage.removeItem(undo[u].k);
            else localStorage.setItem(undo[u].k, undo[u].v);
          } catch (eU) {}
        }
        return { ok: false, error: failed };
      }
      return { ok: true, restored: true, backend: "legacy", restoredKeys: src.rows.length };
    }).catch(function () { return { ok: false, error: "restore_failed" }; });
  };
  Wallet.prototype.sealSignBundle = function (bundle, opts) {
    var self = this;
    var SS = _SS(), SA = _SA();
    if (!SS || !SA) return Promise.resolve({ ok: false, error: "auth_unavailable" });
    var clean = null;
    try { clean = JSON.parse(JSON.stringify(bundle)); } catch (e) { return Promise.resolve({ ok: false, error: "bad_bundle" }); }
    if (clean && typeof clean === "object") delete clean.auth;
    var vr = SS.verifyBundle(clean);
    if (!vr.ok) return Promise.resolve({ ok: false, error: "invalid_bundle", errors: vr.errors });
    return this._sealSeedOf().then(function (k) {
      if (!k || !k.ok) return { ok: false, error: (k && k.error) || "identity_failed" };
      /* R33-3：支持自定义有效期（expMs 毫秒，默认 30 天）；t 取当前时刻 */
      var so = { t: Date.now() };
      if (opts && opts.expMs != null && +opts.expMs > 0) so.exp = so.t + Math.floor(+opts.expMs);
      var sg = SA.signBundle(clean, k.seed, so);
      if (!sg || !sg.ok) return { ok: false, error: "sign_failed", errors: sg && sg.errors };
      return { ok: true, bundle: sg.bundle };
    }).catch(function () { return { ok: false, error: "sign_failed" }; });
  };

  /* P2（R26）：冷表容量观测（IDB 四表计数；legacy 冷流水/归档结算/封存计数） */
  Wallet.prototype.archiveStats = function () {
    var self = this;
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store && self._store.archiveStats) {
        return self._store.archiveStats().catch(function () { return { logArchive: 0, txnsArchive: 0, settlementsArchive: 0, settlementSeals: 0, txnSeals: 0 }; });
      }
      if (self.backend === "blocked") return { logArchive: 0, txnsArchive: 0, settlementsArchive: 0, settlementSeals: 0, txnSeals: 0 };
      var seals = 0;
      _sealChunkKeys().forEach(function (k) {
        try {
          var m = JSON.parse(localStorage.getItem(k));
          if (m && typeof m === "object") seals += Object.keys(m).length;
        } catch (e) {}
      });
      return { logArchive: (_coldLoad().entries || []).length, txnsArchive: 0,
               settlementsArchive: _lsKeys(ARCKEY_P).length, settlementSeals: seals,
               txnSeals: _txnSealCount() };
    }).catch(function () { return { logArchive: 0, txnsArchive: 0, settlementsArchive: 0, settlementSeals: 0, txnSeals: 0 }; });
  };

  /* P2（R25）：按任意 settlement 键查询幂等记录（热表 → 归档 → 封存）——旧结算重放/审计用 */
  Wallet.prototype.settlementByKey = function (skey) {
    var self = this;
    return this.ready.then(function () {
      if (!skey) return null;
      if (self.backend === "idb" && self._store && self._store.getSettlement) {
        return self._store.getSettlement(skey).catch(function () { return null; });
      }
      if (self.backend === "blocked") return null;
      return self._settleGet(skey);
    }).catch(function () { return null; });
  };

  /* P2（R25）：归档 settlements 游标分页读取（IDB 反向游标；legacy 扫描归档键并截断） */
  Wallet.prototype.listArchivedSettlements = function (limit) {
    var self = this;
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store && self._store.listArchivedSettlements) {
        return self._store.listArchivedSettlements(limit).catch(function () { return []; });
      }
      if (self.backend === "blocked") return [];
      var out = [];
      _lsKeys(ARCKEY_P).forEach(function (k) {
        try {
          var skey = decodeURIComponent(k.slice(ARCKEY_P.length));
          var rec = JSON.parse(localStorage.getItem(k));
          if (rec && typeof rec === "object") out.push({ skey: skey, rec: rec });
        } catch (e) {}
      });
      out.sort(function (a, b) { return (+(a.rec.t || 0)) - (+(b.rec.t || 0)); });
      var lim = (limit && +limit > 0) ? Math.floor(+limit) : 0;
      if (lim && out.length > lim) out = out.slice(-lim);
      return out;
    }).catch(function () { return []; });
  };

  /* P2（R24/R27）：统计幂等事件精确回执（IDB winMarks 永久保存）。
     三态返回：found=已统计 / not_found=查询成功且不存在 / unavailable=查询失败无法判断。
     调用方只有拿到 not_found 才能按新事件累计；unavailable 必须保留待处理事件、不 ack。 */
  Wallet.prototype.hasWinMark = function (id) {
    var self = this;
    if (id == null) return Promise.resolve("not_found");
    if (this.backend === "blocked") return Promise.resolve("unavailable");
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store && self._store.hasWinMark) {
        return self._store.hasWinMark(String(id)).then(function (r) {
          return (r === "found" || r === "not_found") ? r : "unavailable";
        });
      }
      /* legacy 后端无永久回执存储：查询语义为明确不存在（压缩段保留证据） */
      return "not_found";
    }).catch(function () { return "unavailable"; });
  };

  Wallet.prototype.putWinMark = function (id) {
    if (id == null) return Promise.resolve(false);
    return this.putWinMarks([id]);
  };

  Wallet.prototype.putWinMarks = function (ids) {
    var self = this;
    ids = (ids || []).filter(function (x) { return x != null; }).map(function (x) { return String(x); });
    if (!ids.length) return Promise.resolve(true);
    return this.ready.then(function () {
      if (self.backend === "idb" && self._store && self._store.putWinMarks) {
        return self._store.putWinMarks(ids).catch(function () { return false; });
      }
      return false;
    }).catch(function () { return false; });
  };

  /* P1（R20）：backend === "blocked"（IDB 升级被旧标签页阻塞）时所有资金/账本操作
     fail-closed，绝不落入 legacy 分支造成双后端并行。返回结构与正常失败语义一致。 */
  (function installBlockedGuards() {
    var DENY = {
      hasWinMark: function () { return "unavailable"; },
      putWinMark: function () { return false; },
      putWinMarks: function () { return false; },
      roundSettlement: function () { return null; },
      recentSettled: function () { return []; },
      listWinEvents: function () { return []; },
      ackWinEvent: function () { return false; },
      archiveHistory: function () { return { ok: false, already: "idb_blocked", logArchived: 0, txnsArchived: 0, settlementsArchived: 0, settlementsSealed: 0 }; },
      archiveStats: function () { return { logArchive: 0, txnsArchive: 0, settlementsArchive: 0, settlementSeals: 0, txnSeals: 0 }; },
      listArchivedLog: function () { return []; },
      getArchivedTxn: function () { return null; },
      settlementByKey: function () { return null; },
      listArchivedSettlements: function () { return []; },
      refresh: function () { return { credits: this.balance(), card: this.cardBalance(), jackpot: null, jpepoch: 0 }; },
      bet: function () { return null; },
      stake: function () { return null; },
      settleTx: function () { return { ok: false, already: "idb_blocked", balance: this.balance() }; },
      refundTx: function () { return { ok: false, already: "idb_blocked", balance: this.balance() }; },
      closeRoundTx: function () { return { ok: false, already: "idb_blocked", balance: this.balance(), closedIds: [] }; },
      adjustTx: function () { return { ok: false, already: "idb_blocked", balance: this.balance() }; },
      adjustOnceTx: function () { return { ok: false, already: "idb_blocked", balance: this.balance() }; },
      setToTx: function () { return { ok: false, already: "idb_blocked", balance: this.balance() }; },
      slotBet: function () { return null; },
      slotRefund: function () { return null; },
      slotSettle: function () { return { ok: false, already: "idb_blocked", balance: this.balance() }; },
      jackpot: function () { return null; },
      jackpotState: function () { return { jackpot: null, jpepoch: 0 }; },
      setJackpot: function () { return Promise.reject(new Error("setJackpot: idb_blocked")); },
      ensureJackpot: function () { return Promise.reject(new Error("ensureJackpot: idb_blocked")); },
      claimBonusSpin: function () { return { ok: false, already: "idb_blocked" }; },
      finishBonusSpin: function () { return { ok: false, already: "idb_blocked" }; },
      recoverTx: function () { return { ok: false, already: "idb_blocked", count: 0, balance: this.balance() }; },
      byId: function () { return null; },
      transferCard: function () { return { ok: false, already: "idb_blocked", credits: this.balance(), card: this.cardBalance() }; }
    };
    Object.keys(DENY).forEach(function (name) {
      var orig = Wallet.prototype[name];
      if (typeof orig !== "function") return;
      Wallet.prototype[name] = function () {
        var self = this, args = arguments;
        return this.ready.then(function () {
          if (self.backend === "blocked") {
            return Promise.resolve().then(function () { return DENY[name].call(self); });
          }
          return orig.apply(self, args);
        });
      };
    });
    var origHb = Wallet.prototype.heartbeat;
    Wallet.prototype.heartbeat = function () {
      if (this.backend === "blocked") return function () {};
      return origHb.apply(this, arguments);
    };
  })();

  /* R35.3：镜像无效（_mirrorBlocked）拒层——恢复时 Legacy 镜像重建失败/未完成后，
     legacy 引导检测 slot_mirrorvalid=rebuilding/invalid，本层保证：
       · 资金变更（下注/结算/退款/设池/转入转出/调整/恢复）一律 fail-closed，
         绝不在与恢复快照不一致的镜像上记账（防幽灵余额/幽灵幂等）；
       · 幂等证据查询（settlementByKey/roundSettlement）返回 null——绝不把旧镜像
         里的结算记录当有效幂等判定（round-C 类过期记录不得复活）；
       · 余额/奖池只读保留（页面可显示但不允许资金操作）。
     与 blocked（IDB 升级占用）的差别：blocked 是双后端互斥问题，mirrorBlocked 是
     数据有效性问题——恢复入口下次成功重建并写 ready 后，新实例即可正常使用。 */
  (function installMirrorBlockedGuards() {
    var DENY = {
      hasWinMark: function () { return "unavailable"; },
      putWinMark: function () { return false; },
      putWinMarks: function () { return false; },
      roundSettlement: function () { return null; },
      recentSettled: function () { return []; },
      listWinEvents: function () { return []; },
      ackWinEvent: function () { return false; },
      archiveHistory: function () { return { ok: false, already: "mirror_invalid", logArchived: 0, txnsArchived: 0, settlementsArchived: 0, settlementsSealed: 0 }; },
      archiveStats: function () { return { logArchive: 0, txnsArchive: 0, settlementsArchive: 0, settlementSeals: 0, txnSeals: 0 }; },
      listArchivedLog: function () { return []; },
      getArchivedTxn: function () { return null; },
      settlementByKey: function () { return null; },
      listArchivedSettlements: function () { return []; },
      bet: function () { return null; },
      stake: function () { return null; },
      settleTx: function () { return { ok: false, already: "mirror_invalid", balance: this.balance() }; },
      refundTx: function () { return { ok: false, already: "mirror_invalid", balance: this.balance() }; },
      closeRoundTx: function () { return { ok: false, already: "mirror_invalid", balance: this.balance(), closedIds: [] }; },
      adjustTx: function () { return { ok: false, already: "mirror_invalid", balance: this.balance() }; },
      adjustOnceTx: function () { return { ok: false, already: "mirror_invalid", balance: this.balance() }; },
      setToTx: function () { return { ok: false, already: "mirror_invalid", balance: this.balance() }; },
      slotBet: function () { return null; },
      slotRefund: function () { return null; },
      slotSettle: function () { return { ok: false, already: "mirror_invalid", balance: this.balance() }; },
      jackpot: function () { return null; },
      jackpotState: function () { return { jackpot: null, jpepoch: 0 }; },
      setJackpot: function () { return Promise.reject(new Error("setJackpot: mirror_invalid")); },
      ensureJackpot: function () { return Promise.reject(new Error("ensureJackpot: mirror_invalid")); },
      claimBonusSpin: function () { return { ok: false, already: "mirror_invalid" }; },
      finishBonusSpin: function () { return { ok: false, already: "mirror_invalid" }; },
      recoverTx: function () { return { ok: false, already: "mirror_invalid", count: 0, balance: this.balance() }; },
      byId: function () { return null; },
      transferCard: function () { return { ok: false, already: "mirror_invalid", credits: this.balance(), card: this.cardBalance() }; }
    };
    Object.keys(DENY).forEach(function (name) {
      var orig = Wallet.prototype[name];
      if (typeof orig !== "function") return;
      Wallet.prototype[name] = function () {
        var self = this, args = arguments;
        return this.ready.then(function () {
          if (self.backend === "legacy" && self._mvCheck()) {
            return Promise.resolve().then(function () { return DENY[name].call(self); });
          }
          return orig.apply(self, args);
        });
      };
    });
    /* setTo 非事务包装（内部走 setToTx，已被上面拒绝层覆盖，但 setTo 自身
       也有独立实现路径——同样拒绝）。注意：与上面拒绝层一致，必须先保存
       arguments——then 回调内的 arguments 不是包装函数的实参（R35.3 测试发现） */
    var origSetTo = Wallet.prototype.setTo;
    Wallet.prototype.setTo = function (target, type) {
      var self = this, args94 = arguments;
      return this.ready.then(function () {
        if (self.backend === "legacy" && self._mvCheck()) {
          return Promise.reject(new Error("setTo: mirror_invalid"));
        }
        return origSetTo.apply(self, args94);
      });
    };
  })();

  CasinoCore.Wallet = Wallet;
})();
