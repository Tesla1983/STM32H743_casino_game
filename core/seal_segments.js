/* =====================================================================
 *  casino core — SealSegments：永久封存指纹「分段协议 v1」
 * ---------------------------------------------------------------------
 *  背景：交易封存指纹（txnSeals / slot_txnseal_*）与结算封存指纹
 *  （settlementSeals / slot_settleseal_*）是永久幂等回执，随交易量无限增长。
 *  本模块定义它们的确定性分段格式（纯函数、无存储依赖），供 legacy 与
 *  IndexedDB 两个后端共用：
 *
 *   段（segment）
 *     固定容量：每段最多 cap 条记录（哈希 → 极简元数据），seq 从 1 单调递增、
 *     永不复用。段状态：open（可追加）→ frozen（封段，不可变）→ offloaded
 *     （已导出并外置，本地只保留台账元数据）。
 *     封段时计算：
 *       digest = hash128(按哈希升序的规范化记录行)
 *       bloom  = 1024-bit 布隆过滤器（k=2）
 *       chain  = hash128(prevChain | kind | seq | digest)
 *
 *   台账（manifest）
 *     记录全部段的 seq/state/count/cap/digest/bloom/chain，以及
 *     gen（世代号，每次台账提交递增）、nextSeq、headChain（链头检查点）。
 *     台账很小，永久保留；段记录可导出/外置后从本地移除而不丢幂等语义。
 *
 *   段包（bundle）
 *     { proto, v, kind, bundleId, createdAt, gen, fromSeq, toSeq, prevChain,
 *       headChain, recordCount, segments:[{seq,digest,bloom,chain,records,...}],
 *       bundleDigest }
 *     导出 = 取连续已冻结段 + 记录；校验 = 摘要/链/包摘要全量重算；
 *     导入按序号连续合并（幂等；同序号不同摘要即冲突拒绝）。
 *
 *   外置后的查询三态
 *     found（本地命中）/ not_found（本地未命中且外置段布隆过滤器确定不含）/
 *     archived（本地未命中但外置段布隆过滤器可能含有 → 调用方 fail-closed）。
 * ===================================================================== */
window.CasinoCore = window.CasinoCore || {};
(function () {
  "use strict";

  var PROTO = "casino-seal-seg";
  var V = 1;
  var BLOOM_BITS = 1024;           /* 兼容：R28 旧段固定 1024-bit（k=2） */
  var BLOOM_WORDS = BLOOM_BITS / 32;
  var BLOOM_HEX_LEN = BLOOM_BITS / 4;
  var DEFAULT_CAP = 300;
  /* P1（R29）：布隆过滤器不再固定 1024-bit + 并集，改为「按记录数线性扩容 + 逐段查询」：
     b = 28 bit/记录、k = 19 → 单段满载误判率 ≈ 1.4e-6（不再随段数指数饱和，总误判率 ~ 段数 × p）；
     过滤器 1024-bit 并集在 10 段时误判率约 99.4%，会把正常新结算判成已结算。 */
  var BLOOM_BITS_PER_REC = 28;
  var BLOOM_K = 19;
  var BLOOM_MIN_BITS = 512;
  var BLOOM_ALIGN = 32;
  var MAX_CAP = 4096;              /* 协议允许的单段容量上限 */

  /* R31：真实性认证模块（Ed25519）——完整性用 hash128，真实性用签名；缺失时按 auth_unavailable 处理（fail-closed） */
  function sealAuthMod() {
    return (typeof window !== "undefined" && window.CasinoCore && window.CasinoCore.SealAuth) || null;
  }

  /* 128-bit 确定性指纹（与 wallet.js / idb_store.js 的 settleHash 完全一致） */
  function hash128(s) {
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

  function normKind(k) { return (k === "txn" || k === "settle") ? k : null; }
  function genesis(kind) { return hash128(PROTO + "|v" + V + "|genesis|" + kind); }
  function chainOf(prevChain, kind, seq, digest) {
    return hash128(String(prevChain) + "|" + kind + "|" + seq + "|" + digest);
  }

  /* 记录规范化：JSON 往返（丢弃 undefined 字段）+ 去掉存储内部字段 s，
     保证内存对象与序列化后对象的摘要一致。 */
  function cleanValue(v) {
    var j = null;
    try { j = JSON.parse(JSON.stringify(v == null ? {} : v)); } catch (e) { j = {}; }
    if (!j || typeof j !== "object") j = {};
    delete j.s;
    return j;
  }
  function cleanRecords(records) {
    var out = {};
    if (!records || typeof records !== "object") return out;
    var ks = Object.keys(records);
    for (var i = 0; i < ks.length; i++) out[ks[i]] = cleanValue(records[ks[i]]);
    return out;
  }
  function canonValue(v) {
    var j = cleanValue(v);
    var ks = Object.keys(j).sort();
    var parts = [];
    for (var i = 0; i < ks.length; i++) parts.push(ks[i] + "=" + JSON.stringify(j[ks[i]]));
    return parts.join(",");
  }
  function digestRecords(records) {
    records = records || {};
    var ks = Object.keys(records).sort();
    var lines = [];
    for (var i = 0; i < ks.length; i++) lines.push(ks[i] + ":" + canonValue(records[ks[i]]));
    return hash128(lines.join("\n"));
  }

  /* ---------- 布隆过滤器 ----------
   *  v1（兼容 R28 旧数据）：纯 hex 256 字符 = 1024-bit，k=2，位置取 w0 的低位与 (w0>>>10)^w1
   *  v2（R29）："b2:" + k + ":" + hex，bits = hex.length*4，位置 = (h1 + i*h2) mod bits
   *             bits 按记录数计算：max(512, ceil(n*28 / 32) * 32)，k = 19 */
  function nib(c) { return c <= 57 ? (c - 48) : ((c | 32) - 87); }
  function hex8(s, i) {
    var a = nib(s.charCodeAt(i)), b = nib(s.charCodeAt(i + 1)), c = nib(s.charCodeAt(i + 2)), d = nib(s.charCodeAt(i + 3));
    var e = nib(s.charCodeAt(i + 4)), f = nib(s.charCodeAt(i + 5)), g = nib(s.charCodeAt(i + 6)), h = nib(s.charCodeAt(i + 7));
    return ((a << 28) | (b << 24) | (c << 20) | (d << 16) | (e << 12) | (f << 8) | (g << 4) | h) >>> 0;
  }
  function wordsToHex(w) {
    var s = "";
    for (var i = 0; i < w.length; i++) s += ("00000000" + (w[i] >>> 0).toString(16)).slice(-8);
    return s;
  }
  function zeroWords(bits) {
    var w = [], n = bits / 32;
    for (var i = 0; i < n; i++) w.push(0);
    return w;
  }
  function bloomBitsFor(n) {
    n = Math.max(1, Math.floor(+n || 0));
    var bits = n * BLOOM_BITS_PER_REC;
    if (bits < BLOOM_MIN_BITS) bits = BLOOM_MIN_BITS;
    return Math.ceil(bits / BLOOM_ALIGN) * BLOOM_ALIGN;
  }
  function normHashStr(h) {
    h = String(h);
    return (h.length === 32) ? h : hash128(h);
  }
  function spread(h1, h2, bits, i) { return ((h1 + Math.imul(i, h2)) >>> 0) % bits; }
  function buildBloomV2(records) {
    records = records || {};
    var ks = Object.keys(records);
    var bits = bloomBitsFor(ks.length), w = zeroWords(bits);
    for (var q = 0; q < ks.length; q++) {
      var h = normHashStr(ks[q]);
      var w0 = hex8(h, 0), w1 = hex8(h, 8), w2 = hex8(h, 16), w3 = hex8(h, 24);
      var h1 = (w0 ^ w2) >>> 0, h2 = ((w1 ^ w3) >>> 0) | 1;
      for (var i = 0; i < BLOOM_K; i++) {
        var p = spread(h1, h2, bits, i);
        w[p >> 5] = (w[p >> 5] | (1 << (p & 31))) >>> 0;
      }
    }
    return "b2:" + BLOOM_K + ":" + wordsToHex(w);
  }
  /* 旧格式（仅用于校验历史段包/历史段，不再新建） */
  function buildBloomLegacy(records) {
    var w = zeroWords(BLOOM_BITS);
    var ks = Object.keys(records || {});
    for (var k = 0; k < ks.length; k++) {
      var h = normHashStr(ks[k]);
      var w0 = hex8(h, 0), w1 = hex8(h, 8);
      var p1 = w0 & (BLOOM_BITS - 1);
      var p2 = ((w0 >>> 10) ^ w1) & (BLOOM_BITS - 1);
      w[p1 >> 5] = (w[p1 >> 5] | (1 << (p1 & 31))) >>> 0;
      w[p2 >> 5] = (w[p2 >> 5] | (1 << (p2 & 31))) >>> 0;
    }
    return wordsToHex(w);
  }
  function buildBloom(records) { return buildBloomV2(records); }
  /* 解析格式：{v,k,bits,off} | null（off = hex 起始下标） */
  function bloomMeta(b) {
    if (typeof b !== "string" || b.length < 3) return null;
    if (b.charCodeAt(0) === 98 && b.charCodeAt(1) === 50 && b.charCodeAt(2) === 58) {  /* "b2:" */
      var c = b.indexOf(":", 3);
      if (c < 4) return null;
      var k = 0;
      for (var i = 3; i < c; i++) {
        var d = b.charCodeAt(i) - 48;
        if (d < 0 || d > 9) return null;
        k = k * 10 + d;
      }
      if (k <= 0 || k > 64) return null;
      var hexLen = b.length - (c + 1);
      if (hexLen <= 0 || (hexLen % 8) !== 0) return null;
      return { v: 2, k: k, bits: hexLen * 4, off: c + 1, hexLen: hexLen };
    }
    if (b.length === BLOOM_HEX_LEN) return { v: 1, k: 2, bits: BLOOM_BITS, off: 0, hexLen: BLOOM_HEX_LEN };
    return null;
  }
  /* P1（R30）：严格十六进制字符校验（仅 0-9a-f），避免 'g'/'z' 等字符被 nib() 误解为合法位 */
  function isLowerHex(s, from) {
    for (var i = from || 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
    }
    return true;
  }
  var blCache = (typeof Map !== "undefined") ? new Map() : null;
  var BL_CACHE_MAX = 8192;
  /* 带严格 hex 校验并记忆化解析结果（返回 null 表示非法） */
  function bloomMetaStrict(b) {
    if (typeof b !== "string") return null;
    if (blCache) {
      var hit = blCache.get(b);
      if (hit !== undefined) return hit;
    }
    var m = bloomMeta(b);
    if (m && !isLowerHex(b, m.off)) m = null;
    if (blCache) {
      if (blCache.size >= BL_CACHE_MAX) blCache.clear();
      blCache.set(b, m);
    }
    return m;
  }
  function validBloom(b) { return bloomMetaStrict(b) != null; }
  /* 布隆参数必须与段的 count/cap 预算匹配（v2：k=19、bits = bloomBitsFor(count)；v1 旧格式：k=2、1024-bit） */
  function bloomParamOk(seg) {
    if (!seg || typeof seg !== "object") return false;
    var m = bloomMetaStrict(seg.bloom);
    if (!m) return false;
    var cnt = +seg.count, cap = +seg.cap;
    if (!(cnt >= 0) || !(cap >= 1) || cnt > cap) return false;
    if (m.v === 2) return m.k === BLOOM_K && m.bits === bloomBitsFor(cnt);
    return m.k === 2 && m.bits === BLOOM_BITS;
  }
  /* P1（R30）：每段布隆内容承诺——纳入台账校验、段包校验与外置链承诺，
     布隆数据被局部改位（格式仍合法）时能检出，不再退化为普通 miss */
  /* 有界记忆化：同一布隆串只做一次 128-bit 摘要（V8 字符串哈希远快于 JS 逐字符哈希，
     1000 段台账查询从 ~31ms 降到可接受水平；缓存超限整体清空，避免内存无界增长） */
  var bdCache = (typeof Map !== "undefined") ? new Map() : null;
  var BD_CACHE_MAX = 8192;
  function bloomDigestOf(kind, seq, bloom) {
    var kk = normKind(kind) || String(kind);
    var sq = Math.floor(+seq);
    var b = String(bloom);
    if (bdCache) {
      var hit = bdCache.get(b);
      if (hit && hit.k === kk && hit.s === sq) return hit.d;
    }
    var d = hash128("bloom|" + kk + "|" + sq + "|" + b);
    if (bdCache) {
      if (bdCache.size >= BD_CACHE_MAX) bdCache.clear();
      bdCache.set(b, { k: kk, s: sq, d: d });
    }
    return d;
  }
  /* P1（R30）：外置状态承诺——记录 offloaded 段的 {seq, chain} 摘要；
     任何 offloaded→frozen 的静默降级都会使台账承诺与段状态不一致 → 查询 unavailable */
  function computeOffCommit(man) {
    var kind = normKind(man && man.kind) || "txn";
    var segs = (man && Array.isArray(man.segments)) ? man.segments.slice() : [];
    segs.sort(function (a, b) { return +a.seq - +b.seq; });
    var list = [];
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i];
      if (s && s.state === "offloaded") list.push(Math.floor(+s.seq) + ":" + String(s.chain));
    }
    return { c: list.length, h: hash128("off|" + kind + "|" + list.join(",")) };
  }
  /* 校验台账内全部完整性承诺；返回 {ok, errors}（纯函数，查询/校验路径用） */
  function verifyCommits(man) {
    var errors = [];
    if (!man || typeof man !== "object") return { ok: false, errors: ["not_manifest"] };
    var kind = normKind(man.kind) || "txn";
    var segs = Array.isArray(man.segments) ? man.segments : [];
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i] || {};
      if (s.state !== "frozen" && s.state !== "offloaded") continue;
      if (s.bloomDigest != null && s.bloomDigest !== bloomDigestOf(kind, s.seq, s.bloom)) {
        errors.push("bloom_digest@" + s.seq);
      }
      if (s.state === "offloaded") {
        if (s.bloomDigest == null) errors.push("no_bloom_digest@" + s.seq);
        if (!bloomParamOk(s)) errors.push("bloom_param@" + s.seq);
      }
      if (s.state === "frozen" && (s.offloadedAt != null || s.bundleId != null) &&
          s.restoredAt == null && s.repairedAt == null && s.tampered !== true) {
        errors.push("state_downgraded@" + s.seq);
      }
    }
    var want = computeOffCommit(man);
    if (man.offCommit != null) {
      if (!man.offCommit || +man.offCommit.c !== want.c || man.offCommit.h !== want.h) errors.push("off_commit");
    } else if (want.c > 0) {
      errors.push("no_off_commit");
    }
    return { ok: errors.length === 0, errors: errors };
  }
  /* 补齐/固化承诺（写入路径调用）：缺失字段补齐；已存在但与当前数据不一致 → 不覆盖，标 degraded（保持 fail-closed） */
  function stampCommits(man, opts) {
    if (!man || typeof man !== "object") return false;
    var kind = normKind(man.kind);
    if (!kind) return false;
    var ok = true;
    var segs = Array.isArray(man.segments) ? man.segments : [];
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i];
      if (!s || (s.state !== "frozen" && s.state !== "offloaded")) continue;
      if (typeof s.bloom !== "string") continue;
      var want = bloomDigestOf(kind, s.seq, s.bloom);
      if (s.bloomDigest == null) s.bloomDigest = want;
      else if (s.bloomDigest !== want) ok = false;
    }
    var cur = computeOffCommit(man);
    if (man.offCommit == null) man.offCommit = cur;
    else if (+man.offCommit.c !== cur.c || man.offCommit.h !== cur.h) ok = false;
    if (!ok && !(opts && opts.noDegrade)) man.degraded = true;
    return ok;
  }
  /* 标准外置迁移：置 offloaded + 记录外置元数据 + 固化布隆承诺与外置状态承诺 */
  function markOffloaded(man, seq, meta) {
    var kind = normKind(man && man.kind);
    if (!kind) return null;
    var s = findSeg(man, seq);
    if (!s) return null;
    meta = meta || {};
    s.state = "offloaded";
    if (meta.at != null) s.offloadedAt = +meta.at;
    else if (s.offloadedAt == null) s.offloadedAt = Date.now();
    if (meta.bundleId != null) s.bundleId = meta.bundleId;
    if (typeof s.bloom === "string") s.bloomDigest = bloomDigestOf(kind, s.seq, s.bloom);
    man.offCommit = computeOffCommit(man);
    return s;
  }
  function hexBitAt(str, off, p) {
    /* 位 p 所在 32-bit 字 = p>>>5，字内字节序大端：字符下标 = 字*8 + 7 - (b>>>2) */
    var ci = ((p >>> 5) << 3) + 7 - ((p & 31) >>> 2);
    var ch = str.charCodeAt(off + ci);
    return (nib(ch) >>> (p & 3)) & 1;
  }
  function bloomHasV1(bloom, hash) {
    var h = normHashStr(hash);
    var w0 = hex8(h, 0), w1 = hex8(h, 8);
    var p1 = w0 & (BLOOM_BITS - 1);
    var p2 = ((w0 >>> 10) ^ w1) & (BLOOM_BITS - 1);
    return !!(hexBitAt(bloom, 0, p1) && hexBitAt(bloom, 0, p2));
  }
  function bloomHasV2(bloom, off, bits, k, hash) {
    var h = normHashStr(hash);
    var w0 = hex8(h, 0), w1 = hex8(h, 8), w2 = hex8(h, 16), w3 = hex8(h, 24);
    var h1 = (w0 ^ w2) >>> 0, h2 = ((w1 ^ w3) >>> 0) | 1;
    for (var i = 0; i < k; i++) {
      if (!hexBitAt(bloom, off, spread(h1, h2, bits, i))) return false;
    }
    return true;
  }
  function bloomHas(bloom, hash) {
    if (typeof bloom !== "string" || bloom.length < 3) return false;
    if (bloom.charCodeAt(0) === 98 && bloom.charCodeAt(1) === 50 && bloom.charCodeAt(2) === 58) {
      var c = bloom.indexOf(":", 3);
      if (c < 4) return false;
      var k = 0;
      for (var i = 3; i < c; i++) {
        var d = bloom.charCodeAt(i) - 48;
        if (d < 0 || d > 9) return false;
        k = k * 10 + d;
      }
      var hexLen = bloom.length - (c + 1);
      if (k <= 0 || k > 64 || hexLen <= 0 || (hexLen % 8) !== 0) return false;
      return bloomHasV2(bloom, c + 1, hexLen * 4, k, hash);
    }
    if (bloom.length === BLOOM_HEX_LEN) return bloomHasV1(bloom, hash);
    return false;
  }
  /* 并集布隆（仅作兼容/粗筛工具；资金判定必须用 offloadedHit 逐段查询，绝不能用并集判定） */
  function bloomUnion(list) {
    list = list || [];
    var chosen = null, buf = null;
    for (var i = 0; i < list.length; i++) {
      var m = bloomMeta(list[i]);
      if (!m) continue;
      if (!chosen) { chosen = m; buf = zeroWords(m.bits); }
      if (m.bits !== chosen.bits || m.k !== chosen.k) continue;
      var hex = list[i], off = m.off;
      for (var w = 0; w < buf.length; w++) {
        buf[w] = (buf[w] | hex8(hex, off + w * 8)) >>> 0;
      }
    }
    if (!chosen) return "";
    return (chosen.v === 2 ? ("b2:" + chosen.k + ":") : "") + wordsToHex(buf);
  }

  /* 记录集摘要 + 布隆 + 时间范围（与插入顺序无关） */
  function describeRecords(records) {
    records = cleanRecords(records);
    var ks = Object.keys(records);
    var firstT = 0, lastT = 0, hasT = false;
    for (var i = 0; i < ks.length; i++) {
      var v = records[ks[i]] || {};
      var t = +(v.t != null ? v.t : (v.closedAt != null ? v.closedAt : 0)) || 0;
      if (!hasT || t < firstT) firstT = t;
      if (!hasT || t > lastT) lastT = t;
      hasT = true;
    }
    return { count: ks.length, digest: digestRecords(records), bloom: buildBloom(records),
             firstT: ks.length ? firstT : 0, lastT: ks.length ? lastT : 0 };
  }

  /* ---------- 台账 ---------- */
  function newManifest(kind, cap) {
    kind = normKind(kind) || "txn";
    cap = Math.max(1, Math.floor(cap != null ? +cap : DEFAULT_CAP));
    return { proto: PROTO, v: V, kind: kind, cap: cap, gen: 0, nextSeq: 1,
             headChain: genesis(kind), segments: [], updatedAt: 0 };
  }
  function findSeg(man, seq) {
    if (!man || !man.segments) return null;
    for (var i = 0; i < man.segments.length; i++) {
      if (man.segments[i] && +man.segments[i].seq === +seq) return man.segments[i];
    }
    return null;
  }
  function sortSegments(man) {
    man.segments.sort(function (a, b) { return +a.seq - +b.seq; });
    return man;
  }
  function maxSeq(man) {
    var m = 0;
    for (var i = 0; i < (man.segments || []).length; i++) {
      if (man.segments[i] && +man.segments[i].seq > m) m = +man.segments[i].seq;
    }
    return m;
  }
  /* 以当前台账链头封段：生成不可变段头并推进 headChain / gen / nextSeq */
  function freezeSegment(man, seq, records, opts) {
    opts = opts || {};
    seq = Math.floor(+seq);
    var recs = cleanRecords(records);
    var st = describeRecords(recs);
    var prev = (man.headChain && typeof man.headChain === "string") ? man.headChain : genesis(man.kind);
    var now = Date.now();
    var seg = {
      seq: seq, state: "frozen", count: st.count, cap: man.cap,
      digest: st.digest, bloom: st.bloom, bloomDigest: bloomDigestOf(man.kind, seq, st.bloom),
      firstT: st.firstT, lastT: st.lastT,
      prevChain: prev, chain: chainOf(prev, man.kind, seq, st.digest),
      createdAt: opts.createdAt != null ? +opts.createdAt : now,
      frozenAt: opts.frozenAt != null ? +opts.frozenAt : now
    };
    var old = findSeg(man, seq);
    if (old) {
      for (var k in old) if (Object.prototype.hasOwnProperty.call(old, k)) delete old[k];
      for (var k2 in seg) old[k2] = seg[k2];
      seg = old;
    } else {
      man.segments.push(seg);
    }
    sortSegments(man);
    man.headChain = seg.chain;
    if (man.nextSeq <= seq) man.nextSeq = seq + 1;
    man.gen = (man.gen || 0) + 1;
    man.updatedAt = now;
    if (man.offCommit == null) man.offCommit = computeOffCommit(man);
    return { segment: seg, manifest: man };
  }
  /* 新建/更新可写段（open：无 chain，未进入检查点链） */
  function openSegment(man, seq, records, opts) {
    opts = opts || {};
    seq = Math.floor(+seq);
    var recs = cleanRecords(records);
    var st = describeRecords(recs);
    var now = Date.now();
    var seg = {
      seq: seq, state: "open", count: st.count, cap: man.cap,
      digest: st.digest, bloom: st.bloom, bloomDigest: bloomDigestOf(man.kind, seq, st.bloom),
      firstT: st.firstT, lastT: st.lastT,
      prevChain: null, chain: null,
      createdAt: opts.createdAt != null ? +opts.createdAt : now,
      frozenAt: null
    };
    var old = findSeg(man, seq);
    if (old) {
      for (var k in old) if (Object.prototype.hasOwnProperty.call(old, k)) delete old[k];
      for (var k2 in seg) old[k2] = seg[k2];
      seg = old;
    } else {
      man.segments.push(seg);
    }
    sortSegments(man);
    if (man.nextSeq <= seq) man.nextSeq = seq + 1;
    man.gen = (man.gen || 0) + 1;
    man.updatedAt = now;
    if (man.offCommit == null) man.offCommit = computeOffCommit(man);
    return { segment: seg, manifest: man };
  }
  /* 台账自检：冻结段（含 offloaded）chain 必须从创世链连续；open 段只能是最后一段且 count<=cap */
  function verifyManifest(man) {
    var errors = [];
    if (!man || typeof man !== "object") return { ok: false, errors: ["not_manifest"] };
    if (man.proto !== PROTO || man.v !== V) errors.push("bad_header");
    var kind = normKind(man.kind);
    if (!kind) errors.push("bad_kind");
    if (!(man.cap >= 1) || Math.floor(man.cap) !== +man.cap || +man.cap > MAX_CAP) errors.push("bad_cap");
    var segs = Array.isArray(man.segments) ? man.segments.slice().sort(function (a, b) { return +a.seq - +b.seq; }) : [];
    var prev = genesis(kind || "txn");
    var seenFrozen = 0, records = 0, offloaded = 0;
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i] || {};
      if (!(+s.seq >= 1) || Math.floor(+s.seq) !== +s.seq) errors.push("bad_seq@" + s.seq);
      if (i > 0 && +s.seq !== +segs[i - 1].seq + 1) errors.push("seq_gap@" + s.seq);
      if (!(+s.cap >= 1) || Math.floor(+s.cap) !== +s.cap || +s.cap > MAX_CAP) errors.push("bad_cap@" + s.seq);
      if (!(+s.count >= 0) || Math.floor(+s.count) !== +s.count) errors.push("bad_count@" + s.seq);
      if (+s.count > +s.cap) errors.push("over_cap@" + s.seq);
      records += (+s.count || 0);
      if (s.state === "open") {
        if (i !== segs.length - 1) errors.push("open_not_tail@" + s.seq);
        if (s.chain) errors.push("open_has_chain@" + s.seq);
        continue;
      }
      if (s.state !== "frozen" && s.state !== "offloaded") { errors.push("bad_state@" + s.seq); continue; }
      if (s.tampered === true) errors.push("tampered@" + s.seq);
      if (!validBloom(s.bloom)) errors.push("bad_bloom@" + s.seq);
      if (s.prevChain !== prev) errors.push("prev_chain@" + s.seq);
      var want = chainOf(s.prevChain, kind || "txn", s.seq, s.digest);
      if (s.chain !== want) errors.push("chain@" + s.seq);
      prev = s.chain;
      seenFrozen++;
      if (s.state === "offloaded") offloaded++;
    }
    if (man.headChain !== prev) errors.push("head_chain");
    /* P1（R30）：布隆承诺 / 外置状态承诺 / 状态降级检测 */
    var vc0 = verifyCommits(man);
    for (var vcI = 0; vcI < vc0.errors.length; vcI++) errors.push(vc0.errors[vcI]);
    return { ok: errors.length === 0, errors: errors, frozen: seenFrozen, offloaded: offloaded, records: records };
  }

  /* ---------- 段包（bundle） ---------- */
  /* 记录键顺序规范化（保证包摘要与序列化/键序无关） */
  function sortedRecords(records) {
    var src = cleanRecords(records);
    var out = {};
    var ks = Object.keys(src).sort();
    for (var i = 0; i < ks.length; i++) out[ks[i]] = src[ks[i]];
    return out;
  }
  function bundleCanonical(b) {
    var segs = [];
    for (var i = 0; i < b.segments.length; i++) {
      var s = b.segments[i];
      segs.push({ seq: s.seq, count: s.count, cap: s.cap, digest: s.digest, bloom: s.bloom,
                  bloomDigest: s.bloomDigest,
                  firstT: s.firstT, lastT: s.lastT, prevChain: s.prevChain, chain: s.chain,
                  frozenAt: s.frozenAt, records: sortedRecords(s.records) });
    }
    return JSON.stringify({ proto: b.proto, v: b.v, kind: b.kind, createdAt: b.createdAt, gen: b.gen,
                            fromSeq: b.fromSeq, toSeq: b.toSeq, prevChain: b.prevChain,
                            headChain: b.headChain, recordCount: b.recordCount, segments: segs });
  }
  /* 由台账 + [{seq, records, createdAt, frozenAt}] 组装段包；摘要与台账不一致时返回 null */
  function makeBundle(man, segList) {
    if (!man || !Array.isArray(segList) || !segList.length) return null;
    var kind = normKind(man.kind);
    if (!kind) return null;
    segList = segList.slice().sort(function (a, b) { return +a.seq - +b.seq; });
    var segs = [], total = 0;
    var firstSeq = +segList[0].seq;
    var prevEntry = findSeg(man, firstSeq - 1);
    var prevChain = (firstSeq === 1) ? genesis(kind) : (prevEntry && prevEntry.chain ? prevEntry.chain : genesis(kind));
    for (var i = 0; i < segList.length; i++) {
      var item = segList[i], seq = Math.floor(+item.seq);
      var recs = cleanRecords(item.records);
      var st = describeRecords(recs);
      var chain = chainOf(prevChain, kind, seq, st.digest);
      /* 已登记段必须与台账摘要/链一致，绝不导出被篡改或未封存的记录 */
      var e = findSeg(man, seq);
      if (e) {
        if (e.digest !== st.digest || e.chain !== chain) return null;
      }
      var cap = e && e.cap ? e.cap : man.cap;
      var seg = { seq: seq, count: st.count, cap: cap, digest: st.digest, bloom: st.bloom,
                  bloomDigest: bloomDigestOf(kind, seq, st.bloom),
                  firstT: st.firstT, lastT: st.lastT, prevChain: prevChain, chain: chain,
                  frozenAt: item.frozenAt != null ? +item.frozenAt : (e && e.frozenAt ? +e.frozenAt : Date.now()),
                  records: recs };
      segs.push(seg);
      total += st.count;
      prevChain = chain;
    }
    var b = {
      proto: PROTO, v: V, kind: kind, gen: (man.gen || 0), createdAt: Date.now(),
      fromSeq: segs[0].seq, toSeq: segs[segs.length - 1].seq,
      prevChain: segs[0].prevChain, headChain: segs[segs.length - 1].chain,
      recordCount: total, segments: segs
    };
    b.bundleId = hash128(PROTO + "|bundle|" + kind + "|" + b.fromSeq + "|" + b.toSeq + "|" + b.headChain + "|" + total);
    b.bundleDigest = hash128(bundleCanonical(b));
    return b;
  }
  function verifyBundle(b) {
    var errors = [];
    if (!b || typeof b !== "object") return { ok: false, errors: ["not_object"] };
    if (b.proto !== PROTO || b.v !== V) errors.push("bad_header");
    var kind = normKind(b.kind);
    if (!kind) errors.push("bad_kind");
    if (!Array.isArray(b.segments) || !b.segments.length) errors.push("no_segments");
    else if (b.segments.length > 100000) errors.push("too_many_segments");
    if (errors.length) return { ok: false, errors: errors, kind: kind };
    var segs = b.segments;
    var firstSeq = +b.fromSeq, lastSeq = +b.toSeq;
    if (!(firstSeq >= 1) || Math.floor(firstSeq) !== firstSeq ||
        !(lastSeq >= 1) || Math.floor(lastSeq) !== lastSeq || lastSeq < firstSeq) errors.push("bad_range");
    var expectedPrev = (firstSeq === 1) ? genesis(kind) : b.prevChain;
    if (firstSeq === 1 && b.prevChain !== genesis(kind)) errors.push("bad_genesis_prev");
    var prev = expectedPrev, total = 0, lastChain = null;
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i] || {};
      var seq = +s.seq, cap = +s.cap, cnt = +s.count;
      if (!(seq >= 1) || Math.floor(seq) !== seq) errors.push("bad_seq@" + s.seq);
      if (!(cap >= 1) || Math.floor(cap) !== cap || cap > MAX_CAP) errors.push("bad_cap@" + s.seq);
      if (!(cnt >= 0) || Math.floor(cnt) !== cnt) errors.push("bad_count@" + s.seq);
      if (cnt > cap) errors.push("over_cap@" + s.seq);
      if (i === 0 && seq !== firstSeq) errors.push("from_seq");
      if (i > 0 && seq !== +segs[i - 1].seq + 1) errors.push("seq_gap@" + seq);
      if (!s.records || typeof s.records !== "object") { errors.push("no_records@" + seq); continue; }
      var recs = cleanRecords(s.records);
      var st = describeRecords(recs);
      if (Object.keys(s.records).length !== st.count) errors.push("record_count@" + seq);
      if (Object.keys(s.records).length > cap) errors.push("records_over_cap@" + seq);
      if (cnt !== st.count) errors.push("count@" + seq);
      if (s.digest !== st.digest) errors.push("digest@" + seq);
      if (s.bloom !== st.bloom) {
        /* 兼容 R28 旧格式（1024-bit/k=2）段包：只接受逐位重算一致的旧格式过滤器 */
        var legacyOk = (typeof s.bloom === "string" && s.bloom.length === BLOOM_HEX_LEN && s.bloom === buildBloomLegacy(recs));
        if (!legacyOk) errors.push("bloom@" + seq);
      }
      if (s.bloomDigest != null && s.bloomDigest !== bloomDigestOf(kind, seq, s.bloom)) errors.push("bloom_digest@" + seq);
      if (+s.firstT !== st.firstT || +s.lastT !== st.lastT) errors.push("range@" + seq);
      if (s.prevChain !== prev) errors.push("prev_chain@" + seq);
      var want = chainOf(prev, kind, seq, st.digest);
      if (s.chain !== want) errors.push("chain@" + seq);
      prev = s.chain;
      lastChain = s.chain;
      total += st.count;
    }
    if (+segs[segs.length - 1].seq !== lastSeq) errors.push("to_seq");
    if (b.headChain !== lastChain) errors.push("head_chain");
    if (+b.recordCount !== total) errors.push("total_count");
    var wantId = hash128(PROTO + "|bundle|" + kind + "|" + firstSeq + "|" + lastSeq + "|" + b.headChain + "|" + total);
    if (b.bundleId !== wantId) errors.push("bundle_id");
    /* 包摘要：用规范化重建（忽略未知附加字段） */
    var norm = {
      proto: b.proto, v: b.v, kind: b.kind, createdAt: b.createdAt, gen: b.gen,
      fromSeq: b.fromSeq, toSeq: b.toSeq, prevChain: b.prevChain, headChain: b.headChain,
      recordCount: b.recordCount,
      segments: segs.map(function (s) {
        return { seq: s.seq, count: s.count, cap: s.cap, digest: s.digest, bloom: s.bloom,
                 bloomDigest: s.bloomDigest,
                 firstT: s.firstT, lastT: s.lastT, prevChain: s.prevChain, chain: s.chain,
                 frozenAt: s.frozenAt, records: s.records };
      })
    };
    if (hash128(bundleCanonical(norm)) !== b.bundleDigest) errors.push("bundle_digest");
    /* R31：真实性认证。auth 不纳入 bundleDigest（否则签名会递归依赖自身），但一旦存在就必须
       结构合法且验签通过——hash128 可被任何人重算，只有 Ed25519 签名能证明「谁签的」。
       注意：验签通过 ≠ 可信，信任锚（本机密钥/已固定公钥）由钱包层在导入/外置时判定。 */
    if (b.auth != null) {
      var SA0 = sealAuthMod();
      if (!SA0) errors.push("auth_unavailable");
      else {
        var av = SA0.verifyAuth(b);
        if (!av.ok) {
          var ae = av.errors || ["bad"];
          for (var ai = 0; ai < ae.length; ai++) errors.push("auth_" + ae[ai]);
        }
      }
    }
    return { ok: errors.length === 0, errors: errors, kind: kind, fromSeq: firstSeq, toSeq: lastSeq, count: total };
  }
  /* R31：段包真实性（验签只证明来源公钥；可信判定由调用方按信任锚完成） */
  function verifyBundleAuth(b) {
    var SA = sealAuthMod();
    if (!SA) return { ok: false, errors: ["auth_unavailable"], present: !!(b && b.auth) };
    return SA.verifyAuth(b);
  }
  /* 外置段并集布隆（兼容工具，禁止用于资金判定——请用 offloadedHit 逐段查询） */
  function offloadedBloom(man) {
    var list = [];
    for (var i = 0; i < (man && man.segments || []).length; i++) {
      var s = man.segments[i];
      if (s && s.state === "offloaded" && s.bloom) list.push(s.bloom);
    }
    return bloomUnion(list);
  }
  /* P1（R30）：外置段查询三态——逐段查询（每个段自身布隆按记录数定尺，误判率 ≈ 段数 × 1.4e-6）：
   *   hit（可能已外置 → 调用方 fail-closed，语义为 possible_archived，非精确确认）/
   *   miss（确定未外置）/ unavailable（台账或段布隆损坏、外置状态异常，禁止当作 miss）。
   *   完整性检查：严格 hex、布隆参数与 count 匹配、bloomDigest 承诺、外置状态承诺 offCommit。 */
  function offloadedHit(man, hash) {
    if (man == null) return { state: "miss", checked: 0 };
    if (typeof man !== "object" || man.proto !== PROTO || man.v !== V ||
        !normKind(man.kind) || !Array.isArray(man.segments)) {
      return { state: "unavailable", error: "bad_manifest", checked: 0 };
    }
    /* 台账曾经损坏后由本地数据自愈重建：外置段证据无法凭空恢复 → 永远 fail-closed */
    if (man.degraded === true) return { state: "unavailable", error: "degraded_manifest", checked: 0 };
    var kind = man.kind;
    var offs = [];
    for (var i = 0; i < man.segments.length; i++) {
      var s = man.segments[i];
      if (!s) continue;
      if (s.state === "offloaded") offs.push(s);
      else if (s.state === "frozen" && (s.offloadedAt != null || s.bundleId != null) &&
               s.restoredAt == null && s.repairedAt == null && s.tampered !== true) {
        return { state: "unavailable", error: "state_downgraded", seq: s.seq, checked: 0 };
      }
    }
    var want = computeOffCommit(man);
    if (man.offCommit != null) {
      if (!man.offCommit || +man.offCommit.c !== want.c || man.offCommit.h !== want.h) {
        return { state: "unavailable", error: "off_state_mismatch", checked: 0 };
      }
    } else if (want.c > 0) {
      return { state: "unavailable", error: "no_off_commit", checked: 0 };
    }
    if (!offs.length) return { state: "miss", checked: 0 };
    var checked = 0;
    for (var j = 0; j < offs.length; j++) {
      var sg = offs[j];
      if (!validBloom(sg.bloom)) return { state: "unavailable", error: "bad_bloom", seq: sg.seq, checked: checked };
      if (sg.bloomDigest == null) return { state: "unavailable", error: "no_bloom_digest", seq: sg.seq, checked: checked };
      if (sg.bloomDigest !== bloomDigestOf(kind, sg.seq, sg.bloom)) {
        return { state: "unavailable", error: "bloom_corrupt", seq: sg.seq, checked: checked };
      }
      if (!bloomParamOk(sg)) return { state: "unavailable", error: "bloom_param", seq: sg.seq, checked: checked };
      checked++;
      if (bloomHas(sg.bloom, hash)) return { state: "hit", seq: sg.seq, checked: checked };
    }
    return { state: "miss", checked: checked };
  }
  /* P2（R30）：段包内精确确认某哈希（布隆只是「可能存在」；导入包后可据此精确确认 archived） */
  function bundleFind(bundle, hash) {
    if (!bundle || !Array.isArray(bundle.segments)) return { found: false, error: "bad_bundle" };
    var h = normHashStr(hash);
    for (var i = 0; i < bundle.segments.length; i++) {
      var recs = (bundle.segments[i] && bundle.segments[i].records) || {};
      if (Object.prototype.hasOwnProperty.call(recs, h)) {
        return { found: true, seq: +bundle.segments[i].seq, record: cleanValue(recs[h]) };
      }
    }
    return { found: false };
  }

  window.CasinoCore.SealSegments = {
    PROTO: PROTO,
    V: V,
    BLOOM_BITS: BLOOM_BITS,
    BLOOM_BITS_PER_REC: BLOOM_BITS_PER_REC,
    BLOOM_K: BLOOM_K,
    MAX_CAP: MAX_CAP,
    DEFAULT_CAP: DEFAULT_CAP,
    hash128: hash128,
    normKind: normKind,
    genesis: genesis,
    chainOf: chainOf,
    cleanValue: cleanValue,
    cleanRecords: cleanRecords,
    digestRecords: digestRecords,
    buildBloom: buildBloom,
    buildBloomLegacy: buildBloomLegacy,
    bloomMeta: bloomMeta,
    validBloom: validBloom,
    bloomParamOk: bloomParamOk,
    bloomDigestOf: bloomDigestOf,
    computeOffCommit: computeOffCommit,
    verifyCommits: verifyCommits,
    stampCommits: stampCommits,
    markOffloaded: markOffloaded,
    bundleFind: bundleFind,
    bloomHas: bloomHas,
    bloomUnion: bloomUnion,
    offloadedBloom: offloadedBloom,
    offloadedHit: offloadedHit,
    describeRecords: describeRecords,
    newManifest: newManifest,
    findSeg: findSeg,
    maxSeq: maxSeq,
    freezeSegment: freezeSegment,
    openSegment: openSegment,
    verifyManifest: verifyManifest,
    makeBundle: makeBundle,
    verifyBundle: verifyBundle,
    verifyBundleAuth: verifyBundleAuth
  };
})();
