/* casino core 单测：node tools/verify/core.test.js */
"use strict";
const assert = require("assert");

/* localStorage 桩 */
function makeLS() {
  const m = new Map();
  global.localStorage = {
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: k => m.delete(k),
  };
}

function loadCore() {
  makeLS();
  global.window = global;               // core 模块挂在 window 上
  const fs = require("fs"), path = require("path");
  const dir = path.join(__dirname, "..", "..", "core");
  for (const f of ["byte_queue.js", "random.js", "wallet.js"]) {
    new Function(fs.readFileSync(path.join(dir, f), "utf8")).call(global);
  }
  const eng = path.join(__dirname, "..", "..", "engines", "sicbo_engine.js");
  new Function(fs.readFileSync(eng, "utf8")).call(global);
  return global.CasinoCore;
}

/* 合成随机源：按给定 16bit 序列出数 */
function queueFrom(u16s) {
  const C = global.CasinoCore;
  const bytes = new Uint8Array(u16s.length * 2);
  u16s.forEach((v, i) => { bytes[2 * i] = v >> 8; bytes[2 * i + 1] = v & 0xff; });
  let p = 0;
  return new C.ByteQueue(async n => {
    if (p >= bytes.length) throw new Error("exhausted");
    const out = bytes.subarray(p, Math.min(bytes.length, p + n));
    p += out.length;
    return out;
  }, { minFetch: 4 });
}

const C = loadCore();
let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log(`OK   ${name}`); pass++; }
  catch (e) { console.log(`FAIL ${name}: ${e.message}`); fail++; }
}

/* ---------- rndInt：消除取模偏差 ---------- */
t("rndInt 基本范围与均匀性", async () => {});
(async () => {
  // 基本范围
  {
    const q = queueFrom([100, 200, 300, 10]);
    assert.strictEqual(await C.rndInt(6, q), 100 % 6);
    assert.strictEqual(await C.rndInt(6, q), 200 % 6);
    assert.ok((await C.rndInt(6, q)) < 6);
  }
  console.log("OK   rndInt 基本范围");
  pass++;

  // 拒绝采样：M 以上全被拒
  {
    const q = queueFrom([65535, 65535, 3]);   // k=6 时 M=65532，前两个被拒
    assert.strictEqual(await C.rndInt(6, q), 3);
    console.log("OK   rndInt 拒绝采样生效");
    pass++;
  }

  // 512 上限抛错
  {
    const q = queueFrom(new Array(600).fill(65535));
    await assert.rejects(() => C.rndInt(6, q), /entropy bias/);
    console.log("OK   rndInt 512 次上限抛 DATA:entropy bias");
    pass++;
  }

  /* ---------- ByteQueue ---------- */
  {
    makeLS();
    const C2 = loadCore();
    let fetches = 0;
    const q = new C2.ByteQueue(async n => { fetches++; return new Uint8Array(Math.max(n, 0)).fill(7); }, { minFetch: 64 });
    assert.strictEqual(await q.u16(), 0x0707);
    assert.strictEqual(fetches, 1);
    assert.ok(fetches >= 1);
    console.log("OK   ByteQueue minFetch 生效");
    pass++;

    // 构造时缺 fetch 报错
    assert.throws(() => new C2.ByteQueue(), /fetchBytes/);
    console.log("OK   ByteQueue 缺来源时报错");
    pass++;
  }

  /* ---------- Wallet ---------- */
  {
    makeLS();
    const C3 = loadCore();
    localStorage.setItem("slot_credits", "1000");
    const w = new C3.Wallet("dice");

    // 恢复：无流水
    assert.strictEqual(w.recover(), 0);

    // 下注
    const tx = w.bet(200);
    assert.ok(tx && tx.status === "PENDING");
    assert.strictEqual(w.balance(), 800);

    // 余额不足拒绝
    assert.strictEqual(w.bet(5000), null);

    // 结算
    assert.strictEqual(w.settle(tx, 400), 1200);
    assert.strictEqual(tx.status, "SETTLED");
    // 幂等：重复结算不动
    assert.strictEqual(w.settle(tx, 400), 1200);

    // 已 SETTLED 的交易不能退款
    assert.strictEqual(w.refund(tx), 1200);

    // PENDING 退款
    const tx2 = w.bet(100);
    assert.strictEqual(w.balance(), 1100);
    assert.strictEqual(w.refund(tx2), 1200);
    assert.strictEqual(w.balance(), 1200);

    // 崩溃恢复：留下 PENDING，新实例 recover 退款
    const tx3 = w.bet(300);
    assert.strictEqual(w.balance(), 900);
    const w2 = new C3.Wallet("dice");
    assert.strictEqual(w2.recover(), 1);
    assert.strictEqual(w2.balance(), 1200);
    // w 的内存副本仍是 PENDING（各实例独立解析），以流水文件为准
    const j = JSON.parse(localStorage.getItem("slot_wallet_journal"));
    assert.ok(j.some(x => x.id === tx3.id && x.status === "REFUNDED"));

    console.log("OK   Wallet 全生命周期 + 幂等 + 崩溃恢复");
    pass++;
  }

  /* ---------- Wallet.stake / closeRound / byId（21点·德州模型） ---------- */
  {
    makeLS();
    const C4 = loadCore();
    localStorage.setItem("slot_credits", "5000");
    const w = new C4.Wallet("blackjack");

    // stake：只登记不动余额（注金已由页面先行扣走）
    const s1 = w.stake(100);
    assert.strictEqual(w.balance(), 5000);
    assert.strictEqual(s1.status, "PENDING");
    assert.strictEqual(s1.before, s1.after);
    // 实扣（保险/加倍/分牌）
    const s2 = w.bet(50);
    assert.strictEqual(w.balance(), 4950);
    // byId
    assert.strictEqual(w.byId(s1.id).amount, 100);
    assert.strictEqual(w.byId("nonexistent"), null);
    // closeRound：全部收口 + 总返还入账
    assert.strictEqual(w.closeRound([s1.id, s2.id], 220), 5170);
    assert.strictEqual(w.byId(s1.id).status, "SETTLED");
    assert.strictEqual(w.byId(s2.id).status, "SETTLED");
    // 全输收口：返还 0 也置 SETTLED，不留 PENDING
    const s3 = w.stake(80);
    assert.strictEqual(w.closeRound([s3.id], 0), 5170);
    assert.strictEqual(w.byId(s3.id).status, "SETTLED");

    console.log("OK   Wallet stake/closeRound/byId（先扣后登记模型）");
    pass++;
  }

  /* ---------- Wallet 安全回归（评审二轮 P0） ---------- */
  {
    makeLS();
    const C5 = loadCore();
    localStorage.setItem("slot_credits", "10000");

    // 1) recover 作用域：百家乐手局 PENDING 不被骰宝 recover 误退
    const wB = new C5.Wallet("baccarat");
    const txB = wB.bet(500);                       // 百家乐手局中
    const wD = new C5.Wallet("dice");
    assert.strictEqual(wD.recover({ game: "dice" }), 0, "dice recover 不得退 baccarat 的注");
    assert.strictEqual(wD.balance(), 9500);
    const jB = JSON.parse(localStorage.getItem("slot_wallet_journal"));
    assert.strictEqual(jB.find(x => x.id === txB.id).status, "PENDING");

    // 2) 租约：本游戏但太新的 PENDING（可能另一标签页进行中）不误退
    assert.strictEqual(wD.recover({ game: "dice", minAgeMs: 60000 }), 0);
    const wD2 = new C5.Wallet("dice");
    const txD = wD2.bet(100);
    assert.strictEqual(new C5.Wallet("dice").recover({ game: "dice", minAgeMs: 60000 }), 0);
    // 过期后（把 t 拨老）可退
    const jD = JSON.parse(localStorage.getItem("slot_wallet_journal"));
    jD.find(x => x.id === txD.id).t = Date.now() - 120000;
    localStorage.setItem("slot_wallet_journal", JSON.stringify(jD));
    assert.strictEqual(new C5.Wallet("dice").recover({ game: "dice", minAgeMs: 60000 }), 1);
    assert.strictEqual(wD2.balance(), 9500);

    // 3) 跨实例一致性：别的实例刚写的流水，本实例立即可见并可结算
    const wA = new C5.Wallet("holdem");
    const wB2 = new C5.Wallet("holdem");
    const txH = wA.bet(300);                       // A 实例下注
    assert.strictEqual(wB2.byId(txH.id).status, "PENDING"); // B 实例重读后立即可见
    assert.strictEqual(wB2.settleById(txH.id, 450), 9650);
    // A 持有的旧对象再来结算：幂等不重复入账
    assert.strictEqual(wA.settle(txH, 450), 9650);

    // 4) closeRound 整局幂等：重复调用不重复入账
    localStorage.setItem("slot_credits", "5000");
    const wC = new C5.Wallet("blackjack");
    const s1 = wC.stake(100), s2 = wC.bet(50);
    assert.strictEqual(wC.balance(), 4950);
    assert.strictEqual(wC.closeRound([s1.id, s2.id], 220), 5170);
    assert.strictEqual(wC.closeRound([s1.id, s2.id], 220), 5170, "重复 closeRound 不得再加钱");
    // 全输（返还 0）也必须置 SETTLED
    const s3 = wC.stake(80);
    assert.strictEqual(wC.closeRound([s3.id], 0), 5170);
    assert.strictEqual(wC.byId(s3.id).status, "SETTLED");
    assert.strictEqual(wC.closeRound([s3.id], 0), 5170, "全输关闭后重复调用仍幂等");

    // 5) 零返还 settle 关闭 PENDING（百家乐全输路径）
    const wZ = new C5.Wallet("baccarat");
    const tz = wZ.bet(200);
    wZ.settleById(tz.id, 0);
    assert.strictEqual(wZ.byId(tz.id).status, "SETTLED");
    assert.strictEqual(wZ.balance(), 4970);

    console.log("OK   Wallet 安全回归：recover 作用域/租约、跨实例同步、closeRound 幂等、零返还关闭");
    pass++;
  }

  /* ---------- sicbo 引擎（对照原实现语义） ---------- */
  {
    const S = C.sicbo;
    // 1,2,3 = 和6，小/双中，单输
    let r = S.settleOf([1, 2, 3], { small: 10, odd: 5 });
    assert.strictEqual(r.sum, 6); assert.strictEqual(r.payout, 20);
    r = S.settleOf([1, 2, 3], { small: 10, even: 5 });
    assert.strictEqual(r.payout, 20 + 10);
    // 围骰：大小单双通吃，围骰 30:1，f4 三颗 3:1
    r = S.settleOf([4, 4, 4], { large: 10, even: 5, triple: 2, f4: 3 });
    assert.strictEqual(r.triple, true);
    assert.strictEqual(r.payout, 2 * 31 + 3 * 4);          // 62 + 12 = 74
    // 和4 50:1；和17 50:1；和5 30:1；和16 30:1
    assert.strictEqual(S.settleOf([1, 1, 2], { sum4: 1 }).payout, 51);
    assert.strictEqual(S.settleOf([6, 6, 5], { sum17: 1 }).payout, 51);
    assert.strictEqual(S.settleOf([1, 1, 3], { sum5: 1 }).payout, 31);
    assert.strictEqual(S.settleOf([6, 6, 4], { sum16: 1 }).payout, 31);
    // 全输
    assert.strictEqual(S.settleOf([1, 2, 3], {}).payout, 0);
    console.log("OK   sicbo 引擎赔率边界（含和4/17=50、和5/16=30）");
    pass++;
  }

  console.log(`\n${pass} 通过, ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error("SUITE ERROR:", e); process.exit(1); });
