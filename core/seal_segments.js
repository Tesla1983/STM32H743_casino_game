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
  var BLOOM_BITS = 1024;
  var BLOOM_WORDS = BLOOM_BITS / 32;
  var BLOOM_HEX_LEN = BLOOM_BITS / 4;
  var DEFAULT_CAP = 300;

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

  /* ---------- 布隆过滤器（1024-bit，k=2，十六进制 256 字符） ---------- */
  function bloomPositions(hash) {
    var w0 = parseInt(String(hash).slice(0, 8), 16) >>> 0;
    var w1 = parseInt(String(hash).slice(8, 16), 16) >>> 0;
    var p1 = w0 & (BLOOM_BITS - 1);
    var p2 = ((w0 >>> 10) ^ w1) & (BLOOM_BITS - 1);
    return [p1, p2];
  }
  function wordsToHex(w) {
    var s = "";
    for (var i = 0; i < w.length; i++) s += ("00000000" + (w[i] >>> 0).toString(16)).slice(-8);
    return s;
  }
  function hexToWords(hex) {
    var w = [];
    for (var i = 0; i < BLOOM_WORDS; i++) w.push(parseInt(hex.slice(i * 8, i * 8 + 8), 16) >>> 0);
    return w;
  }
  function buildBloom(records) {
    var w = [];
    for (var i = 0; i < BLOOM_WORDS; i++) w.push(0);
    var ks = Object.keys(records || {});
    for (var k = 0; k < ks.length; k++) {
      var ps = bloomPositions(ks[k]);
      for (var j = 0; j < 2; j++) {
        var p = ps[j];
        w[p >> 5] = (w[p >> 5] | (1 << (p & 31))) >>> 0;
      }
    }
    return wordsToHex(w);
  }
  function bloomHas(bloomHex, hash) {
    if (!bloomHex || typeof bloomHex !== "string" || bloomHex.length !== BLOOM_HEX_LEN) return false;
    var w = hexToWords(bloomHex);
    var ps = bloomPositions(hash);
    for (var j = 0; j < 2; j++) {
      var p = ps[j];
      if (!(w[p >> 5] & (1 << (p & 31)))) return false;
    }
    return true;
  }
  function bloomUnion(list) {
    var w = [];
    for (var i = 0; i < BLOOM_WORDS; i++) w.push(0);
    var n = 0;
    for (var x = 0; x < (list || []).length; x++) {
      var h = list[x];
      if (!h || typeof h !== "string" || h.length !== BLOOM_HEX_LEN) continue;
      var hw = hexToWords(h);
      for (var j = 0; j < BLOOM_WORDS; j++) w[j] = (w[j] | hw[j]) >>> 0;
      n++;
    }
    return n ? wordsToHex(w) : "";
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
      digest: st.digest, bloom: st.bloom, firstT: st.firstT, lastT: st.lastT,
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
      digest: st.digest, bloom: st.bloom, firstT: st.firstT, lastT: st.lastT,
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
    return { segment: seg, manifest: man };
  }
  /* 台账自检：冻结段（含 offloaded）chain 必须从创世链连续；open 段只能是最后一段且 count<=cap */
  function verifyManifest(man) {
    var errors = [];
    if (!man || typeof man !== "object") return { ok: false, errors: ["not_manifest"] };
    if (man.proto !== PROTO || man.v !== V) errors.push("bad_header");
    var kind = normKind(man.kind);
    if (!kind) errors.push("bad_kind");
    var segs = Array.isArray(man.segments) ? man.segments.slice().sort(function (a, b) { return +a.seq - +b.seq; }) : [];
    var prev = genesis(kind || "txn");
    var seenFrozen = 0, records = 0, offloaded = 0;
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i] || {};
      if (i > 0 && +s.seq !== +segs[i - 1].seq + 1) errors.push("seq_gap@" + s.seq);
      if (+s.count > +s.cap) errors.push("over_cap@" + s.seq);
      records += (+s.count || 0);
      if (s.state === "open") {
        if (i !== segs.length - 1) errors.push("open_not_tail@" + s.seq);
        if (s.chain) errors.push("open_has_chain@" + s.seq);
        continue;
      }
      if (s.state !== "frozen" && s.state !== "offloaded") { errors.push("bad_state@" + s.seq); continue; }
      if (s.prevChain !== prev) errors.push("prev_chain@" + s.seq);
      var want = chainOf(s.prevChain, kind || "txn", s.seq, s.digest);
      if (s.chain !== want) errors.push("chain@" + s.seq);
      prev = s.chain;
      seenFrozen++;
      if (s.state === "offloaded") offloaded++;
    }
    if (man.headChain !== prev) errors.push("head_chain");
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
    if (errors.length) return { ok: false, errors: errors, kind: kind };
    var segs = b.segments;
    var firstSeq = +b.fromSeq, lastSeq = +b.toSeq;
    var expectedPrev = (firstSeq === 1) ? genesis(kind) : b.prevChain;
    if (firstSeq === 1 && b.prevChain !== genesis(kind)) errors.push("bad_genesis_prev");
    var prev = expectedPrev, total = 0, lastChain = null;
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i] || {};
      var seq = +s.seq;
      if (i === 0 && seq !== firstSeq) errors.push("from_seq");
      if (i > 0 && seq !== +segs[i - 1].seq + 1) errors.push("seq_gap@" + seq);
      if (!s.records || typeof s.records !== "object") { errors.push("no_records@" + seq); continue; }
      var recs = cleanRecords(s.records);
      var st = describeRecords(recs);
      if (Object.keys(s.records).length !== st.count) errors.push("record_count@" + seq);
      if (+s.count !== st.count) errors.push("count@" + seq);
      if (s.digest !== st.digest) errors.push("digest@" + seq);
      if (s.bloom !== st.bloom) errors.push("bloom@" + seq);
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
                 firstT: s.firstT, lastT: s.lastT, prevChain: s.prevChain, chain: s.chain,
                 frozenAt: s.frozenAt, records: s.records };
      })
    };
    if (hash128(bundleCanonical(norm)) !== b.bundleDigest) errors.push("bundle_digest");
    return { ok: errors.length === 0, errors: errors, kind: kind, fromSeq: firstSeq, toSeq: lastSeq, count: total };
  }
  /* 外置段并集布隆（查询三态的 archived 判定用） */
  function offloadedBloom(man) {
    var list = [];
    for (var i = 0; i < (man && man.segments || []).length; i++) {
      var s = man.segments[i];
      if (s && s.state === "offloaded" && s.bloom) list.push(s.bloom);
    }
    return bloomUnion(list);
  }

  window.CasinoCore.SealSegments = {
    PROTO: PROTO,
    V: V,
    BLOOM_BITS: BLOOM_BITS,
    DEFAULT_CAP: DEFAULT_CAP,
    hash128: hash128,
    normKind: normKind,
    genesis: genesis,
    chainOf: chainOf,
    cleanValue: cleanValue,
    cleanRecords: cleanRecords,
    digestRecords: digestRecords,
    buildBloom: buildBloom,
    bloomHas: bloomHas,
    bloomUnion: bloomUnion,
    offloadedBloom: offloadedBloom,
    describeRecords: describeRecords,
    newManifest: newManifest,
    findSeg: findSeg,
    maxSeq: maxSeq,
    freezeSegment: freezeSegment,
    openSegment: openSegment,
    verifyManifest: verifyManifest,
    makeBundle: makeBundle,
    verifyBundle: verifyBundle
  };
})();
