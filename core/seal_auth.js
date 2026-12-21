/* =====================================================================
 *  casino core — SealAuth：封存段包的「真实性认证」层（Ed25519）
 * ---------------------------------------------------------------------
 *  R30 审计 P2：hash128 只是**完整性校验**（任何拿到数据的人都能重算），
 *  不是**真实性认证**（无法证明数据来自谁）。本模块补上真实性层：
 *
 *    签名：sig = Ed25519(sk, "casino-seal-bundle-auth|v1|kind|fromSeq|toSeq|bundleId|bundleDigest")
 *    验签：只需公钥 pub（64 hex）——外部验证方无需接触私钥或钱包数据。
 *
 *  信任锚（谁是「自己人」）不在这里决定，由钱包层判定：
 *    - 本机设备密钥（sealIdentity 生成，存于本机钱包存储）；
 *    - 显式固定的对端公钥（sealTrustKey，TOFU/带外核对后登记）。
 *  验签通过 ≠ 可信：verifyAuth 只回答「这个包确实由 pub 对应的私钥签出」。
 *
 *  实现：纯 JS（无外部依赖、同步、可在 Node 与浏览器非安全上下文运行）
 *    - SHA-512：BigInt 实现，K/H 常量由质数平方根/立方根整数运算生成（避免手抄常量出错）
 *    - Ed25519：RFC 8032 §5.1（extended twisted Edwards 坐标、严格 S < L、往返一致性）
 *  测试：tools/verify/seal_auth.test.js（RFC 8032 测试向量 + 与 Node crypto 互操作）
 * ===================================================================== */
window.CasinoCore = window.CasinoCore || {};
(function () {
  "use strict";

  var ALG = "ed25519";
  /* R32：auth v1（无有效期）/ v2（t 与 exp 都进签名消息）。V = 默认签发版本。 */
  var AV1 = 1, AV2 = 2, AV = AV2;
  var MSG_PREFIX = "casino-seal-bundle-auth|v1|";
  var MSG_PREFIX_V2 = "casino-seal-bundle-auth|v2|";
  /* R32：默认有效期 30 天；t/exp 由签名覆盖，攻击者无法延长（改 exp 即 sig_bad）。
     时间新鲜度本身由钱包层判定（expired_auth fail-closed），verifyAuth 只验签名。 */
  var DEFAULT_EXP_MS = 30 * 24 * 3600 * 1000;

  var B0 = BigInt(0), B1 = BigInt(1), B2 = BigInt(2), B3 = BigInt(3);
  var B4 = BigInt(4), B5 = BigInt(5), B6 = BigInt(6), B7 = BigInt(7);
  var B8 = BigInt(8), B19 = BigInt(19), B64 = BigInt(64), B192 = BigInt(192), B255 = BigInt(255);
  var M64 = (B1 << B64) - B1;

  /* ---------- 整数 N 次方根（Newton 迭代，结果精确向下取整） ---------- */
  function iroot(n, k) {
    if (n < B2) return n;
    var kk = BigInt(k), kk1 = kk - B1;
    var bits = n.toString(2).length;
    var x = B1 << BigInt(Math.ceil(bits / k));
    for (;;) {
      var nx = (kk1 * x + n / powInt(x, kk1)) / kk;
      if (nx >= x) break;
      x = nx;
    }
    while (powInt(x + B1, kk) <= n) x = x + B1;
    while (powInt(x, kk) > n) x = x - B1;
    return x;
  }
  function powInt(b, e) {
    var r = B1;
    while (e > B0) {
      if (e & B1) r = r * b;
      b = b * b;
      e >>= B1;
    }
    return r;
  }
  function primes(n) {
    var out = [], x = 2;
    while (out.length < n) {
      var isP = true;
      for (var i = 2; i * i <= x; i++) if (x % i === 0) { isP = false; break; }
      if (isP) out.push(x);
      x++;
    }
    return out;
  }

  /* ---------- SHA-512 ---------- */
  /* K[i] = frac(cbrt(p_i)) * 2^64 = floor(cbrt(p_i) * 2^64) - floor(cbrt(p_i)) * 2^64
     H[i] = frac(sqrt(p_i)) * 2^64 = floor(sqrt(p_i) * 2^64) - floor(sqrt(p_i)) * 2^64 */
  var K512 = null, H512 = null;
  function initSHA512() {
    if (K512) return;
    var ps = primes(80);
    K512 = [];
    for (var i = 0; i < 80; i++) {
      var p = BigInt(ps[i]);
      K512.push(iroot(p << B192, 3) - (iroot(p, 3) << B64));
    }
    H512 = [];
    for (var j = 0; j < 8; j++) {
      var q = BigInt(ps[j]);
      H512.push(iroot(q << BigInt(128), 2) - (iroot(q, 2) << B64));
    }
  }
  function rotr(x, n) { return ((x >> n) | (x << (B64 - n))) & M64; }
  function sha512Bytes(bytes) {
    initSHA512();
    var l = bytes.length;
    var total = Math.ceil((l + 17) / 128) * 128;
    var buf = new Uint8Array(total);
    buf.set(bytes);
    buf[l] = 0x80;
    var bitLen = BigInt(l) * B8;
    for (var i = 0; i < 16; i++) buf[total - 1 - i] = Number((bitLen >> BigInt(8 * i)) & B255);
    var h0 = H512[0], h1 = H512[1], h2 = H512[2], h3 = H512[3],
        h4 = H512[4], h5 = H512[5], h6 = H512[6], h7 = H512[7];
    var w = new Array(80);
    for (var off = 0; off < total; off += 128) {
      var t, v, j;
      for (t = 0; t < 16; t++) {
        v = B0;
        for (j = 0; j < 8; j++) v = (v << B8) | BigInt(buf[off + t * 8 + j]);
        w[t] = v;
      }
      for (t = 16; t < 80; t++) {
        var x = w[t - 15], y = w[t - 2];
        var s0 = rotr(x, B1) ^ rotr(x, B8) ^ (x >> B7);
        var s1 = rotr(y, B19) ^ rotr(y, BigInt(61)) ^ (y >> B6);
        w[t] = (w[t - 16] + s0 + w[t - 7] + s1) & M64;
      }
      var a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (t = 0; t < 80; t++) {
        var S1 = rotr(e, BigInt(14)) ^ rotr(e, BigInt(18)) ^ rotr(e, BigInt(41));
        var ch = (e & f) ^ ((~e & M64) & g);
        var t1 = (h + S1 + ch + K512[t] + w[t]) & M64;
        var S0 = rotr(a, BigInt(28)) ^ rotr(a, BigInt(34)) ^ rotr(a, BigInt(39));
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) & M64;
        h = g; g = f; f = e; e = (d + t1) & M64;
        d = c; c = b; b = a; a = (t1 + t2) & M64;
      }
      h0 = (h0 + a) & M64; h1 = (h1 + b) & M64; h2 = (h2 + c) & M64; h3 = (h3 + d) & M64;
      h4 = (h4 + e) & M64; h5 = (h5 + f) & M64; h6 = (h6 + g) & M64; h7 = (h7 + h) & M64;
    }
    var out = new Uint8Array(64);
    var hs = [h0, h1, h2, h3, h4, h5, h6, h7];
    for (var q = 0; q < 8; q++) {
      var hv = hs[q];
      for (var k = 0; k < 8; k++) out[q * 8 + k] = Number((hv >> BigInt(56 - 8 * k)) & B255);
    }
    return out;
  }

  /* ---------- 字节/十六进制/字符串工具 ---------- */
  var HEXC = "0123456789abcdef";
  function isHex(s) {
    if (typeof s !== "string") return false;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
    }
    return true;
  }
  function hexToBytes(h) {
    var out = new Uint8Array(h.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
    return out;
  }
  function bytesToHex(b) {
    var s = "";
    for (var i = 0; i < b.length; i++) s += HEXC.charAt((b[i] >> 4) & 15) + HEXC.charAt(b[i] & 15);
    return s;
  }
  function utf8Bytes(str) {
    str = String(str);
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) { out.push(0xC0 | (c >> 6), 0x80 | (c & 63)); }
      else {
        if (c >= 0xD800 && c <= 0xDBFF && i + 1 < str.length) {
          var c2 = str.charCodeAt(i + 1);
          if (c2 >= 0xDC00 && c2 <= 0xDFFF) {
            var cp = 0x10000 + ((c - 0xD800) << 10) + (c2 - 0xDC00);
            out.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
            i++; continue;
          }
        }
        out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      }
    }
    return new Uint8Array(out);
  }
  function concatBytes(list) {
    var n = 0, i;
    for (i = 0; i < list.length; i++) n += list[i].length;
    var out = new Uint8Array(n), p = 0;
    for (i = 0; i < list.length; i++) { out.set(list[i], p); p += list[i].length; }
    return out;
  }
  function leToBigInt(b) {
    var v = B0;
    for (var i = b.length - 1; i >= 0; i--) v = (v << B8) | BigInt(b[i]);
    return v;
  }
  function bigIntToLe32(n) {
    var out = new Uint8Array(32);
    for (var i = 0; i < 32; i++) { out[i] = Number(n & B255); n >>= B8; }
    return out;
  }
  function sha512Hex(str) { return bytesToHex(sha512Bytes(utf8Bytes(str))); }

  /* ---------- Ed25519 曲线运算（RFC 8032） ---------- */
  var P = (B1 << B255) - B19;
  var L = (B1 << BigInt(252)) + BigInt("27742317777372353535851937790883648493");
  function modp(x) { x = x % P; if (x < B0) x += P; return x; }
  function powp(b, e) {
    var r = B1; b = modp(b);
    while (e > B0) { if (e & B1) r = (r * b) % P; b = (b * b) % P; e >>= B1; }
    return r;
  }
  var D = modp(BigInt(-121665) * powp(BigInt(121666), P - B2));
  var SQRT_M1 = powp(B2, (P - B1) >> B2);
  function recoverX(y, sign) {
    var y2 = (y * y) % P;
    var u = modp(y2 - B1);
    var v = modp(D * y2 + B1);
    var v3 = (((v * v) % P) * v) % P;
    var v7 = (((v3 * v3) % P) * v) % P;
    var x = (((u * v3) % P) * powp((u * v7) % P, (P - B5) >> B3)) % P;
    if ((v * ((x * x) % P)) % P !== u) x = (x * SQRT_M1) % P;
    if ((v * ((x * x) % P)) % P !== u) return null;
    if (x === B0 && sign === 1) return null;
    if (Number(x & B1) !== sign) x = modp(-x);
    return x;
  }
  var BY = modp(B4 * powp(B5, P - B2));
  var BASE = null;
  function basePoint() {
    if (BASE) return BASE;
    var bx = recoverX(BY, 0);
    BASE = { X: bx, Y: BY, Z: B1, T: modp(bx * BY) };
    return BASE;
  }
  function ptAdd(A, B) {
    var a1 = modp((A.Y - A.X) * (B.Y - B.X));                     /* A */
    var b1 = modp((A.Y + A.X) * (B.Y + B.X));                     /* B */
    var c1 = modp((((A.T * B.T) % P) * B2) % P * D % P);          /* C = 2*d*T1*T2 */
    var d1 = modp(((A.Z * B.Z) % P) * B2);                        /* D = 2*Z1*Z2 */
    var E = modp(b1 - a1), F = modp(d1 - c1), G = modp(d1 + c1), H = modp(b1 + a1);
    return { X: modp(E * F), Y: modp(G * H), T: modp(E * H), Z: modp(F * G) };
  }
  function ptDouble(A) {
    var a = modp(A.X * A.X), b = modp(A.Y * A.Y);
    var c = modp(((A.Z * A.Z) % P) * B2);
    var H = modp(a + b);
    var sx = modp(A.X + A.Y);
    var E = modp(H - modp(sx * sx));
    var G = modp(a - b);
    var F = modp(c + G);
    return { X: modp(E * F), Y: modp(G * H), T: modp(E * H), Z: modp(F * G) };
  }
  var IDENT = { X: B0, Y: B1, Z: B1, T: B0 };
  function ptMul(pt, e) {
    var R = IDENT, Q = pt;
    while (e > B0) {
      if (e & B1) R = ptAdd(R, Q);
      Q = ptDouble(Q);
      e >>= B1;
    }
    return R;
  }
  function ptEncode(pt) {
    var zinv = powp(pt.Z, P - B2);
    var x = modp(pt.X * zinv), y = modp(pt.Y * zinv);
    var out = bigIntToLe32(y);
    if (x & B1) out[31] |= 0x80;
    return out;
  }
  function ptDecode(b) {
    if (!b || b.length !== 32) return null;
    var y = leToBigInt(b) & ((B1 << B255) - B1);
    if (y >= P) return null;
    var sign = (b[31] >> 7) & 1;
    var x = recoverX(y, sign);
    if (x === null) return null;
    return { X: x, Y: y, Z: B1, T: modp(x * y) };
  }
  function ptEq(A, B) {
    return modp(A.X * B.Z) === modp(B.X * A.Z) && modp(A.Y * B.Z) === modp(B.Y * A.Z);
  }
  function modL(n) { return n % L; }
  function clampBytes(h32) {
    var a = new Uint8Array(h32);
    a[0] &= 248;
    a[31] &= 127;
    a[31] |= 64;
    return a;
  }

  /* ---------- 密钥 / 签名 ---------- */
  function pubOf(seedHex) {
    if (typeof seedHex !== "string" || seedHex.length !== 64 || !isHex(seedHex)) return null;
    var seed = hexToBytes(seedHex);
    var h = sha512Bytes(seed);
    var a = clampBytes(h.subarray(0, 32));
    var A = ptEncode(ptMul(basePoint(), leToBigInt(a)));
    return bytesToHex(A);
  }
  function keyIdOf(pubHex) {
    if (typeof pubHex !== "string" || pubHex.length !== 64 || !isHex(pubHex)) return null;
    return bytesToHex(sha512Bytes(hexToBytes(pubHex)).subarray(0, 8));
  }
  function signMessage(seedHex, msg) {
    if (typeof seedHex !== "string" || seedHex.length !== 64 || !isHex(seedHex)) return null;
    var seed = hexToBytes(seedHex);
    var h = sha512Bytes(seed);
    var a = clampBytes(h.subarray(0, 32));
    var prefix = h.subarray(32, 64);
    var m = (msg instanceof Uint8Array) ? msg : utf8Bytes(msg);
    var A = ptEncode(ptMul(basePoint(), leToBigInt(a)));
    var r = modL(leToBigInt(sha512Bytes(concatBytes([prefix, m]))));
    var R = ptEncode(ptMul(basePoint(), r));
    var k = modL(leToBigInt(sha512Bytes(concatBytes([R, A, m]))));
    var S = (r + k * leToBigInt(a)) % L;
    return bytesToHex(concatBytes([R, bigIntToLe32(S)]));
  }
  function verifyMessage(pubHex, msg, sigHex) {
    if (typeof pubHex !== "string" || pubHex.length !== 64 || !isHex(pubHex)) return false;
    if (typeof sigHex !== "string" || sigHex.length !== 128 || !isHex(sigHex)) return false;
    var pub = hexToBytes(pubHex), sig = hexToBytes(sigHex);
    var m = (msg instanceof Uint8Array) ? msg : utf8Bytes(msg);
    var S = leToBigInt(sig.subarray(32, 64));
    if (S >= L) return false;                     /* 严格：拒绝非规范 S（RFC 8032 §5.1.7） */
    var R = ptDecode(sig.subarray(0, 32));
    var A = ptDecode(pub);
    if (!R || !A) return false;
    var k = modL(leToBigInt(sha512Bytes(concatBytes([sig.subarray(0, 32), pub, m]))));
    var lhs = ptMul(basePoint(), S);
    var rhs = ptAdd(R, ptMul(A, k));
    return ptEq(lhs, rhs);
  }
  function randomSeedHex() {
    try {
      var c = (typeof crypto !== "undefined") ? crypto
            : ((typeof window !== "undefined" && window.crypto) ? window.crypto : null);
      if (!c || !c.getRandomValues) return null;   /* 无 CSPRNG → 拒绝生成（绝不退回 Math.random） */
      var b = new Uint8Array(32);
      c.getRandomValues(b);
      return bytesToHex(b);
    } catch (e) { return null; }
  }
  function seedFromEntropyHex(hex) {
    /* 外部熵（如 H743 TRNG 产出、口令+盐派生）→ 合法 32 字节种子；非法返回 null */
    if (typeof hex !== "string" || hex.length !== 64 || !isHex(hex)) return null;
    var pub = pubOf(hex);
    return pub ? { seed: hex, pub: pub, keyId: keyIdOf(pub) } : null;
  }

  /* ---------- 段包认证 ---------- */
  /* v2：t 与 exp 一并进签名消息（exp 是绝对过期时间戳，签名后不可篡改/延长）。
     v1：保持原消息不变（兼容旧包验签）。 */
  function authMessage(b) {
    if (!b || typeof b !== "object") return null;
    var base = String(b.kind) + "|" + String(b.fromSeq) + "|" + String(b.toSeq) +
      "|" + String(b.bundleId) + "|" + String(b.bundleDigest);
    if (b.auth && typeof b.auth === "object" && b.auth.v === AV2) {
      return MSG_PREFIX_V2 + base + "|" + String(b.auth.t) + "|" + String(b.auth.exp);
    }
    return MSG_PREFIX + base;
  }
  /* 由种子为段包签名：返回新对象（不改原对象），auth 不入 bundleDigest 规范化串。
     opts: { t（签发时刻，默认 now）、exp（绝对过期时间戳，默认 t+30 天，须 > t） }
     R32-3：v2 签「SHA-512(authMessage) 前 32 字节」摘要（H743 签名器行缓冲 199B
     装不下 276 字符的 hex 消息；Ed25519 对消息长度不敏感，签摘要与签原文验证等价）。
     v1 保持原文签名不变（兼容旧包验签）。 */
  function authDigest(b) {
    var msg = authMessage(b);
    if (!msg) return null;
    return bytesToHex(sha512Bytes(utf8Bytes(msg)).subarray(0, 32));
  }
  function signBundle(b, seedHex, opts) {
    if (!b || typeof b !== "object") return { ok: false, errors: ["no_bundle"] };
    var pub = pubOf(seedHex);
    if (!pub) return { ok: false, errors: ["bad_seed"] };
    var t = (opts && opts.t != null) ? +opts.t : Date.now();
    var exp = (opts && opts.exp != null) ? +opts.exp : (t + DEFAULT_EXP_MS);
    if (!isFinite(t) || t < 0) return { ok: false, errors: ["bad_t"] };
    if (!isFinite(exp) || exp <= t) return { ok: false, errors: ["bad_exp"] };
    var clone;
    try { clone = JSON.parse(JSON.stringify(b)); } catch (e) { return { ok: false, errors: ["not_serializable"] }; }
    clone.auth = { alg: ALG, v: AV, pub: pub, keyId: keyIdOf(pub), t: t, exp: exp };
    var dg = authDigest(clone);
    if (!dg) return { ok: false, errors: ["no_bundle"] };
    /* 签原始 32B 摘要字节（与 H743 $?SIG 协议一致：设备 parse_hex64 后签 32B），
       不能传字符串——signMessage 对字符串按 UTF-8 文本（64B）签名，口径会错位 */
    var sig = signMessage(seedHex, hexToBytes(dg));
    if (!sig) return { ok: false, errors: ["sign_failed"] };
    clone.auth.sig = sig;
    return { ok: true, bundle: clone };
  }
  /* R32：外部签名器版 signBundle（H743 真机签名器：私钥不出设备）。
     signer = { pub: string 或 () => string/Promise<string>,
                sign: (msgHex) => string/Promise<string> }。
     返回 Promise<{ok, bundle|errors}>；签名器缺字段/返回非法一律 fail-closed。 */
  function signBundleExt(b, signer, opts) {
    if (!b || typeof b !== "object") return Promise.resolve({ ok: false, errors: ["no_bundle"] });
    if (!signer || typeof signer.sign !== "function") {
      return Promise.resolve({ ok: false, errors: ["no_signer"] });
    }
    var t = (opts && opts.t != null) ? +opts.t : Date.now();
    var exp = (opts && opts.exp != null) ? +opts.exp : (t + DEFAULT_EXP_MS);
    if (!isFinite(t) || t < 0) return Promise.resolve({ ok: false, errors: ["bad_t"] });
    if (!isFinite(exp) || exp <= t) return Promise.resolve({ ok: false, errors: ["bad_exp"] });
    var pub;
    try { pub = (typeof signer.pub === "function") ? signer.pub() : signer.pub; } catch (eP) { pub = null; }
    return Promise.resolve(pub).then(function (p) {
      if (typeof p !== "string" || p.length !== 64 || !isHex(p)) return { ok: false, errors: ["bad_signer_pub"] };
      var clone;
      try { clone = JSON.parse(JSON.stringify(b)); } catch (e) { return { ok: false, errors: ["not_serializable"] }; }
      clone.auth = { alg: ALG, v: AV, pub: p, keyId: keyIdOf(p), t: t, exp: exp };
      /* R32-3：发给外部签名器的是 authDigest（32B 摘要 hex）——H743 $?SIG 协议只收 64 hex。
         signer.sign 收到的字符串即摘要 hex（64 字符）；约定签名器后端对 hex 字符串
         先 unhex 成 32B 原始字节再签名（设备端 parse_hex64 后对 32B 签名），
         与 signBundle 内部签 hexToBytes(dg) 的口径逐字节一致。 */
      var dg = authDigest(clone);
      if (!dg) return { ok: false, errors: ["no_bundle"] };
      var r;
      try { r = signer.sign(dg); } catch (eS) { r = null; }
      return Promise.resolve(r).then(function (sig) {
        if (typeof sig !== "string" || sig.length !== 128 || !isHex(sig)) {
          return { ok: false, errors: ["sign_failed"] };
        }
        clone.auth.sig = sig;
        return { ok: true, bundle: clone };
      });
    });
  }
  /* 验签：只回答「确由 auth.pub 对应私钥签出」；可信与否由调用方按信任锚判定 */
  function verifyAuth(b) {
    var errors = [];
    if (!b || typeof b !== "object") return { ok: false, errors: ["no_bundle"], present: false };
    var a = b.auth;
    if (a == null) return { ok: false, errors: ["missing"], present: false };
    if (typeof a !== "object") return { ok: false, errors: ["bad_auth"], present: true };
    if (a.alg !== ALG) errors.push("alg");
    if (a.v !== AV1 && a.v !== AV2) errors.push("v");
    var pubOk = (typeof a.pub === "string" && a.pub.length === 64 && isHex(a.pub));
    if (!pubOk) errors.push("pub");
    if (typeof a.sig !== "string" || a.sig.length !== 128 || !isHex(a.sig)) errors.push("sig");
    if (pubOk && a.keyId !== keyIdOf(a.pub)) errors.push("key_id");
    var v2 = (a.v === AV2);
    if (v2) {
      /* v2：t/exp 在签名消息里，二者必须存在且为有限数字 */
      if (!(typeof a.t === "number" && isFinite(a.t))) errors.push("t");
      if (!(typeof a.exp === "number" && isFinite(a.exp))) errors.push("exp");
    } else if (a.t != null && !(typeof a.t === "number" && isFinite(a.t))) {
      errors.push("t");
    }
    if (errors.length) return { ok: false, errors: errors, present: true };
    /* v2 验「authDigest」的原始 32B 摘要字节（与签名/设备协议同口径）；
       v1 验原文消息文本（兼容旧包）。 */
    var signed = v2 ? hexToBytes(authDigest(b)) : authMessage(b);
    if (!signed) return { ok: false, errors: ["no_bundle"], present: true };
    if (!verifyMessage(a.pub, signed, a.sig)) errors.push("sig_bad");
    return { ok: errors.length === 0, errors: errors, present: true,
             alg: a.alg, v: a.v, pub: a.pub, keyId: a.keyId, exp: v2 ? a.exp : null };
  }
  /* R32：新鲜度判定（钱包层闸门用）。v2 且 exp 已过 → 过期（fail-closed）。 */
  function authExpired(b, now) {
    var a = (b && typeof b === "object") ? b.auth : null;
    if (!a || typeof a !== "object" || a.v !== AV2) return false;
    var n = (now != null) ? +now : Date.now();
    return !(typeof a.exp === "number" && isFinite(a.exp) && a.exp >= n);
  }
  function trustedOf(pubHex, list) {
    if (!Array.isArray(list)) return false;
    for (var i = 0; i < list.length; i++) if (list[i] === pubHex) return true;
    return false;
  }

  window.CasinoCore.SealAuth = {
    ALG: ALG,
    V: AV,
    V1: AV1,
    V2: AV2,
    MSG_PREFIX: MSG_PREFIX,
    MSG_PREFIX_V2: MSG_PREFIX_V2,
    DEFAULT_EXP_MS: DEFAULT_EXP_MS,
    sha512Hex: sha512Hex,
    isHex: isHex,
    hexToBytes: hexToBytes,
    bytesToHex: bytesToHex,
    randomSeedHex: randomSeedHex,
    seedFromEntropyHex: seedFromEntropyHex,
    pubOf: pubOf,
    keyIdOf: keyIdOf,
    signMessage: signMessage,
    verifyMessage: verifyMessage,
    authMessage: authMessage,
    authDigest: authDigest,
    signBundle: signBundle,
    signBundleExt: signBundleExt,
    verifyAuth: verifyAuth,
    authExpired: authExpired,
    trustedOf: trustedOf
  };
})();
