/* R31 段包真实性认证（Ed25519 / SHA-512）单测：node tools/verify/seal_auth.test.js
 * 覆盖：
 *   1) SHA-512 已知向量与 Node crypto 逐条比对（含 UTF-8/长消息/分块边界）
 *   2) RFC 8032 §7.1 TEST 1/2/3：公钥派生、签名、验签、错消息拒绝
 *   3) 与 Node crypto（ed25519）双向互操作：我们签 → Node 验；Node 签 → 我们验
 *   4) 严格性：错公钥拒绝、篡改签名拒绝、非规范 S 拒绝、非法 hex/长度拒绝
 *   5) 段包认证语义：bundle 签名/验签、篡改任意字段被拒、换公钥被拒、攻击者重签「完整性
 *      仍然通过但需信任锚判定」——即 hash128 只保证完整性，真实性由签名 + 信任锚决定 */
"use strict";
const assert = require("assert");
const fs = require("fs"), path = require("path"), nodeCrypto = require("crypto");

const ROOT = path.join(__dirname, "..", "..");
global.window = global;
for (const f of ["core/seal_auth.js", "core/seal_segments.js"]) {
  new Function(fs.readFileSync(path.join(ROOT, f), "utf8")).call(global);
}
const SA = global.CasinoCore.SealAuth;
const SS = global.CasinoCore.SealSegments;

let pass = 0, fail = 0;
function done(name) { pass++; console.log("OK   " + name); }
function t(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === "function") {
      r.then(() => done(name), e => { fail++; console.log("FAIL " + name + " — " + (e && e.message)); });
    } else done(name);
  }
  catch (e) { fail++; console.log("FAIL " + name + " — " + (e && e.message)); }
}

/* ---------- 1) SHA-512 ---------- */
t("SHA-512 空串/abc 已知向量", () => {
  assert.strictEqual(SA.sha512Hex(""),
    "cf83e1357eefb8bdf1542850d66d8007d620e4050b5715dc83f4a921d36ce9ce47d0d13c5d85f2b0ff8318d2877eec2f63b931bd47417a81a538327af927da3e");
  assert.strictEqual(SA.sha512Hex("abc"), nodeCrypto.createHash("sha512").update("abc").digest("hex"));
});
t("SHA-512 与 Node crypto 一致（长度 0..300 覆盖 111/112/113/128 分块边界）", () => {
  for (let n = 0; n <= 300; n++) {
    const s = "a".repeat(n);
    assert.strictEqual(SA.sha512Hex(s), nodeCrypto.createHash("sha512").update(s).digest("hex"), "len=" + n);
  }
});
t("SHA-512 UTF-8（含 2/3/4 字节与代理对）与 Node 一致", () => {
  for (const s of ["中文测试", "é", "✓", "😀🚀", "混合 中文 ascii Ὀδυσσεύς"]) {
    assert.strictEqual(SA.sha512Hex(s), nodeCrypto.createHash("sha512").update(s, "utf8").digest("hex"), s);
  }
});

/* ---------- 2) RFC 8032 测试向量 ---------- */
const VEC = [
  { sk: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
    pk: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", msg: "",
    sig: "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b" },
  { sk: "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
    pk: "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c", msg: "72",
    sig: "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00" },
  { sk: "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7",
    pk: "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025", msg: "af82",
    sig: "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a" }
];
VEC.forEach((v, i) => {
  t("RFC 8032 TEST " + (i + 1) + "：公钥派生/签名/验签/错消息拒绝", () => {
    assert.strictEqual(SA.pubOf(v.sk), v.pk);
    const m = SA.hexToBytes(v.msg);
    const sig = SA.signMessage(v.sk, m);
    assert.strictEqual(sig, v.sig);
    assert.strictEqual(SA.verifyMessage(v.pk, m, sig), true);
    const bad = new Uint8Array(m.length + 1);
    bad.set(m); bad[m.length] = 1;
    assert.strictEqual(SA.verifyMessage(v.pk, bad, sig), false);
  });
});

/* ---------- 3) 与 Node crypto 互操作 ---------- */
t("与 Node crypto(ed25519) 双向互操作", () => {
  for (let r = 0; r < 3; r++) {
    const kp = nodeCrypto.generateKeyPairSync("ed25519");
    const pkcs8 = kp.privateKey.export({ format: "der", type: "pkcs8" });
    const seedHex = Buffer.from(pkcs8).subarray(-32).toString("hex");
    const rawPub = Buffer.from(kp.publicKey.export({ format: "der", type: "spki" })).subarray(-32).toString("hex");
    assert.strictEqual(SA.pubOf(seedHex), rawPub);
    const msg = "casino-seal-bundle-auth|v1|txn|1|" + r + "|bid|digest";
    const ourSig = SA.signMessage(seedHex, msg);
    const pubKey = nodeCrypto.createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(rawPub, "hex")]),
      format: "der", type: "spki" });
    assert.strictEqual(nodeCrypto.verify(null, Buffer.from(msg, "utf8"), pubKey, Buffer.from(ourSig, "hex")), true);
    const nodeSig = nodeCrypto.sign(null, Buffer.from(msg, "utf8"), kp.privateKey).toString("hex");
    assert.strictEqual(SA.verifyMessage(rawPub, msg, nodeSig), true);
  }
});

/* ---------- 4) 严格性 ---------- */
t("严格性：错公钥/篡改签名/非法输入/大小写 hex 一律拒绝", () => {
  const s1 = "1111111111111111111111111111111111111111111111111111111111111111";
  const s2 = "2222222222222222222222222222222222222222222222222222222222222222";
  const p1 = SA.pubOf(s1), p2 = SA.pubOf(s2);
  const sig = SA.signMessage(s1, "m");
  assert.strictEqual(SA.verifyMessage(p1, "m", sig), true);
  assert.strictEqual(SA.verifyMessage(p2, "m", sig), false);
  const bad = (sig[0] === "0" ? "1" : "0") + sig.slice(1);
  assert.strictEqual(SA.verifyMessage(p1, "m", bad), false);
  assert.strictEqual(SA.verifyMessage(p1, "m2", sig), false);
  assert.strictEqual(SA.verifyMessage(p1.toUpperCase(), "m", sig), false, "大写十六进制不接受");
  assert.strictEqual(SA.verifyMessage("zz" + p1.slice(2), "m", sig), false);
  assert.strictEqual(SA.verifyMessage(p1, "m", sig.slice(0, 126)), false);
  assert.strictEqual(SA.pubOf("not-hex"), null);
  assert.strictEqual(SA.keyIdOf(p1), SA.keyIdOf(p1));
  assert.strictEqual(SA.keyIdOf(p1).length, 16);
  assert.notStrictEqual(SA.keyIdOf(p1), SA.keyIdOf(p2));
  /* 非规范 S：把 S 加上 L（若仍 < 2^256）应被拒绝 */
  const L = (BigInt(1) << BigInt(252)) + BigInt("27742317777372353535851937790883648493");
  const sb = SA.hexToBytes(sig.slice(64));
  let S = BigInt(0);
  for (let i = 31; i >= 0; i--) S = (S << BigInt(8)) | BigInt(sb[i]);
  const S2 = S + L;
  if (S2 < (BigInt(1) << BigInt(256))) {
    const b2 = Buffer.alloc(32);
    let x = S2;
    for (let i = 0; i < 32; i++) { b2[i] = Number(x & BigInt(255)); x >>= BigInt(8); }
    const sig2 = sig.slice(0, 64) + b2.toString("hex");
    assert.strictEqual(SA.verifyMessage(p1, "m", sig2), false, "非规范 S 必须拒绝");
  }
});
t("随机种子 / 外部熵校验", () => {
  const seed = SA.randomSeedHex();
  assert.strictEqual(typeof seed, "string");
  assert.strictEqual(seed.length, 64);
  assert.strictEqual(SA.isHex(seed), true);
  assert.notStrictEqual(seed, SA.randomSeedHex());
  assert.strictEqual(SA.seedFromEntropyHex("abc"), null);
  assert.strictEqual(SA.seedFromEntropyHex("z".repeat(64)), null);
  const e = SA.seedFromEntropyHex("0123456789abcdef".repeat(4));
  assert.ok(e && e.pub === SA.pubOf(e.seed) && e.keyId === SA.keyIdOf(e.pub));
});

/* ---------- 5) 段包认证语义 ---------- */
function makeManifestAndBundle() {
  const man = SS.newManifest("txn", 4);
  const recs = {};
  for (let i = 0; i < 4; i++) recs[SS.hash128("r31-" + i)] = { status: "SETTLED", amount: i + 1, t: 1000 + i };
  SS.freezeSegment(man, 1, recs, { createdAt: 1, frozenAt: 2 });
  const b = SS.makeBundle(man, [{ seq: 1, records: recs, createdAt: 1, frozenAt: 2 }]);
  return { man, recs, b };
}
t("段包：makeBundle 未签名 → verifyBundle 完整性通过；signBundle 后 verifyBundle 与 verifyAuth 均通过；auth 不入 bundleDigest", () => {
  const { b } = makeManifestAndBundle();
  assert.strictEqual(SS.verifyBundle(b).ok, true);
  assert.strictEqual(SA.verifyAuth(b).present, false);
  const seed = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const sg = SA.signBundle(b, seed, { t: 12345 });
  assert.strictEqual(sg.ok, true);
  assert.strictEqual(sg.bundle.bundleDigest, b.bundleDigest, "auth 不得改变 bundleDigest");
  assert.strictEqual(sg.bundle.bundleId, b.bundleId);
  assert.strictEqual(SS.verifyBundle(sg.bundle).ok, true);
  const av = SA.verifyAuth(sg.bundle);
  assert.strictEqual(av.ok, true);
  assert.strictEqual(av.pub, SA.pubOf(seed));
  assert.strictEqual(av.keyId, SA.keyIdOf(av.pub));
  assert.strictEqual(SA.verifyAuth(b).present, false);
  /* 原对象未被修改 */
  assert.strictEqual(b.auth, undefined);
});
t("段包：篡改记录/链/签名/公钥/算法 均被 verifyBundle 拒绝（hash128 只保完整性、Ed25519 保真实性）", () => {
  const { b } = makeManifestAndBundle();
  const seed = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const signed = SA.signBundle(b, seed).bundle;
  const clone = o => JSON.parse(JSON.stringify(o));
  // 1) 篡改记录（不动签名）：完整性失败；签名本身仍对「声明的 bundleDigest」有效
  let c = clone(signed);
  const k0 = Object.keys(c.segments[0].records)[0];
  c.segments[0].records[k0].amount = 999;
  let r = SS.verifyBundle(c);
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.indexOf("digest@1") >= 0, "应有 digest 错误: " + r.errors);
  // 1b) 攻击者连 bundleDigest/bundleId 一起重算（试图让完整性重新变绿）→ 签名立即失效
  c = clone(signed);
  const man3 = SS.newManifest("txn", 4);
  const recs3 = clone(signed.segments[0].records);
  recs3[k0].amount = 999;
  SS.freezeSegment(man3, 1, recs3, { createdAt: 1, frozenAt: 2 });
  const tampered = SS.makeBundle(man3, [{ seq: 1, records: recs3, createdAt: 1, frozenAt: 2 }]);
  tampered.auth = clone(signed.auth);           /* 沿用原签名：对新的 digest 不再有效 */
  r = SS.verifyBundle(tampered);
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.indexOf("bundle_digest") < 0, "重算后完整性应通过: " + r.errors);
  assert.ok(r.errors.indexOf("auth_sig_bad") >= 0, "应检出 auth_sig_bad: " + r.errors);
  // 2) 仅篡改签名
  c = clone(signed);
  c.auth.sig = (c.auth.sig[0] === "0" ? "1" : "0") + c.auth.sig.slice(1);
  r = SS.verifyBundle(c);
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.indexOf("auth_sig_bad") >= 0, r.errors.join(","));
  // 3) 换公钥（不改签名）→ keyId / 验签失败
  c = clone(signed);
  c.auth.pub = SA.pubOf("cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc");
  r = SS.verifyBundle(c);
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.indexOf("auth_key_id") >= 0, r.errors.join(","));
  // 4) 算法字段被改
  c = clone(signed);
  c.auth.alg = "hmac-sha128";
  r = SS.verifyBundle(c);
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.indexOf("auth_alg") >= 0, r.errors.join(","));
  // 5) 伪造包：攻击者自己重建整套记录并用自己密钥签名 → 完整性与「它自己签的名」都通过
  //    （真实性判定 = 签名有效 + 公钥可信；未固定的公钥必须由钱包层拒绝）
  const man2 = SS.newManifest("txn", 4);
  const fakeRecs = {};
  for (let i = 0; i < 4; i++) fakeRecs[SS.hash128("fake-" + i)] = { status: "SETTLED", amount: 777, t: 1 };
  SS.freezeSegment(man2, 1, fakeRecs, { createdAt: 1, frozenAt: 2 });
  const forged = SS.makeBundle(man2, [{ seq: 1, records: fakeRecs, createdAt: 1, frozenAt: 2 }]);
  const attackerSeed = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
  const forgedSigned = SA.signBundle(forged, attackerSeed).bundle;
  assert.strictEqual(SS.verifyBundle(forgedSigned).ok, true, "攻击者自洽包完整性通过（hash128 不是签名）");
  const avf = SA.verifyAuth(forgedSigned);
  assert.strictEqual(avf.ok, true);
  assert.strictEqual(avf.pub, SA.pubOf(attackerSeed));
  assert.notStrictEqual(avf.pub, SA.pubOf(seed));
  /* 未签名伪造包也能通过完整性校验 —— 这正是需要 auth 闸门的原因 */
  assert.strictEqual(SS.verifyBundle(forged).ok, true);
});
t("verifyBundle 对损坏的 auth 结构按 auth_unavailable/结构错误拒绝", () => {
  const { b } = makeManifestAndBundle();
  const c = JSON.parse(JSON.stringify(b));
  c.auth = { alg: "ed25519", v: 1, pub: "xx", sig: "yy", keyId: "zz" };
  const r = SS.verifyBundle(c);
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.some(e => e.indexOf("auth_pub") === 0), r.errors.join(","));
});

/* ---------- 6) R32：有效期（auth v2） ---------- */
t("v2：t/exp 进签名消息；signBundle 默认 30 天有效期；verifyAuth 返回 v/exp", () => {
  const { b } = makeManifestAndBundle();
  const seed = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const sg = SA.signBundle(b, seed, { t: 1000, exp: 2000 });
  assert.strictEqual(sg.ok, true);
  assert.strictEqual(sg.bundle.auth.v, SA.V2);
  assert.strictEqual(sg.bundle.auth.t, 1000);
  assert.strictEqual(sg.bundle.auth.exp, 2000);
  const av = SA.verifyAuth(sg.bundle);
  assert.strictEqual(av.ok, true);
  assert.strictEqual(av.v, SA.V2);
  assert.strictEqual(av.exp, 2000);
  assert.strictEqual(SS.verifyBundle(sg.bundle).ok, true, "v2 包 verifyBundle 应通过");
  /* 消息前缀 v2 且包含 t/exp：篡改 exp → 验签失败（sig_bad），而不是静默接受 */
  const c = JSON.parse(JSON.stringify(sg.bundle));
  c.auth.exp = 99999999;                       /* 攻击者试图延长有效期 */
  const av2 = SA.verifyAuth(c);
  assert.strictEqual(av2.ok, false);
  assert.ok(av2.errors.indexOf("sig_bad") >= 0, av2.errors.join(","));
  assert.strictEqual(SA.authExpired(c, 1500), false, "authExpired 只看 exp 与 now，不管签名");
  assert.strictEqual(SA.authExpired(sg.bundle, 2500), true);
  assert.strictEqual(SA.authExpired(sg.bundle, 2000), false, "exp==now 未过期");
  assert.strictEqual(SA.authExpired(b, 9999), false, "未签名包不判过期");
  /* exp <= t 的签发请求必须被拒绝 */
  assert.strictEqual(SA.signBundle(b, seed, { t: 1000, exp: 1000 }).errors[0], "bad_exp");
  assert.strictEqual(SA.signBundle(b, seed, { t: 1000, exp: 500 }).errors[0], "bad_exp");
});
t("v1 兼容：旧 v1 包（无 exp）verifyAuth 仍通过；缺 v 或 v=3 被拒", () => {
  const { b } = makeManifestAndBundle();
  const seed = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
  /* 手工构造 v1 包（R31 格式）：v1 消息不含 t/exp */
  const v1msg = SA.MSG_PREFIX + b.kind + "|" + b.fromSeq + "|" + b.toSeq + "|" + b.bundleId + "|" + b.bundleDigest;
  const pub = SA.pubOf(seed);
  const c = JSON.parse(JSON.stringify(b));
  c.auth = { alg: SA.ALG, v: 1, pub: pub, keyId: SA.keyIdOf(pub), sig: SA.signMessage(seed, v1msg), t: 42 };
  assert.strictEqual(SA.verifyAuth(c).ok, true);
  assert.strictEqual(SA.authExpired(c, 999999999999), false, "v1 无 exp 不判过期");
  const bad1 = JSON.parse(JSON.stringify(c)); bad1.auth.v = 3;
  assert.strictEqual(SA.verifyAuth(bad1).ok, false);
  assert.ok(SA.verifyAuth(bad1).errors.indexOf("v") >= 0);
  const bad2 = JSON.parse(JSON.stringify(c)); delete bad2.auth.v;
  assert.strictEqual(SA.verifyAuth(bad2).ok, false);
  const bad3 = JSON.parse(JSON.stringify(c)); bad3.auth.v = 2;   /* v1 签名冒充 v2：v2 要求 exp → 结构性拒绝 */
  const av = SA.verifyAuth(bad3);
  assert.strictEqual(av.ok, false);
  assert.ok(av.errors.indexOf("exp") >= 0 || av.errors.indexOf("sig_bad") >= 0, av.errors.join(","));
  /* 更强的伪造：补上 exp 后沿用 v1 签名 → 消息变为 v2 前缀，签名失配 → sig_bad */
  const bad4 = JSON.parse(JSON.stringify(c)); bad4.auth.v = 2; bad4.auth.exp = 8888888888888;
  const av4 = SA.verifyAuth(bad4);
  assert.strictEqual(av4.ok, false);
  assert.ok(av4.errors.indexOf("sig_bad") >= 0, av4.errors.join(","));
});
t("signBundleExt：外部签名器（含 Node crypto 后端）签出的 v2 包可验；非法输出 fail-closed", () => {
  const { b } = makeManifestAndBundle();
  const kp = nodeCrypto.generateKeyPairSync("ed25519");
  const rawPub = Buffer.from(kp.publicKey.export({ format: "der", type: "spki" })).subarray(-32).toString("hex");
  const signer = {
    pub: rawPub,
    /* R32-3 协议：签名器后端收到摘要 hex（64 字符），先 unhex 成 32B 原始字节再签
       （与 H743 $?SIG 设备端 parse_hex64 后对 32B 签名的口径逐字节一致） */
    sign: (msgHex) => nodeCrypto.sign(null, Buffer.from(msgHex, "hex"), kp.privateKey).toString("hex"),
  };
  return Promise.resolve(SA.signBundleExt(b, signer, { t: 1000 })).then(sg => {
    assert.strictEqual(sg.ok, true, JSON.stringify(sg.errors));
    assert.strictEqual(sg.bundle.auth.pub, rawPub);
    const av = SA.verifyAuth(sg.bundle);
    assert.strictEqual(av.ok, true);
    assert.strictEqual(SS.verifyBundle(sg.bundle).ok, true);
    /* 异步 pub getter 也要支持（H743 签名器走网络/串口） */
    return SA.signBundleExt(b, { pub: async () => rawPub, sign: async (m) => signer.sign(m) }, { t: 1000 });
  }).then(sg2 => {
    assert.strictEqual(sg2.ok, true);
    assert.strictEqual(SA.verifyAuth(sg2.bundle).ok, true);
    /* 非法签名器输出一律 fail-closed */
    return SA.signBundleExt(b, { pub: rawPub, sign: () => "zz" });
  }).then(sg3 => {
    assert.strictEqual(sg3.ok, false);
    assert.ok(sg3.errors.indexOf("sign_failed") >= 0);
    return SA.signBundleExt(b, { pub: "nothex", sign: () => "00".repeat(64) });
  }).then(sg4 => {
    assert.strictEqual(sg4.ok, false);
    assert.ok(sg4.errors.indexOf("bad_signer_pub") >= 0);
    return SA.signBundleExt(b, null);
  }).then(sg5 => {
    assert.strictEqual(sg5.ok, false);
    assert.ok(sg5.errors.indexOf("no_signer") >= 0);
  }).catch(e => { throw e; });
});

setTimeout(() => {
  console.log("\n" + pass + " 通过, " + fail + " 失败");
  process.exitCode = fail ? 1 : 0;
}, 200);
