/* 百家乐引擎单测：node tools/verify/baccarat_engine.test.js */
"use strict";
const assert = require("assert");
const fs = require("fs"), path = require("path");
global.window = global;
new Function(fs.readFileSync(path.join(__dirname, "..", "..", "engines", "baccarat_engine.js"), "utf8")).call(global);
const B = global.CasinoCore.baccarat;

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log(`OK   ${name}`); pass++; }
  catch (e) { console.log(`FAIL ${name}: ${e.message}`); fail++; }
}

t("cardVal：A=1，10/J/Q/K=0，其余按牌面", () => {
  assert.strictEqual(B.cardVal("AS"), 1);
  assert.strictEqual(B.cardVal("10H"), 0);
  assert.strictEqual(B.cardVal("JD"), 0);
  assert.strictEqual(B.cardVal("9C"), 9);
});

t("handTotal 取模 10", () => {
  assert.strictEqual(B.handTotal(["9H", "7D"]), 6);   // 16 → 6
  assert.strictEqual(B.handTotal(["AS", "KD"]), 1);   // 1+0
  assert.strictEqual(B.handTotal(["10S", "10H", "10D"]), 0);
});

t("庄家补牌表全分支", () => {
  assert.strictEqual(B.needBankerDraw(5, null), true);
  assert.strictEqual(B.needBankerDraw(6, null), false);
  assert.strictEqual(B.needBankerDraw(1, 9), true);   // 0–2 恒补
  assert.strictEqual(B.needBankerDraw(3, 8), false);  // 3 对 8 不补
  assert.strictEqual(B.needBankerDraw(3, 7), true);
  assert.strictEqual(B.needBankerDraw(4, 1), false);
  assert.strictEqual(B.needBankerDraw(4, 2), true);
  assert.strictEqual(B.needBankerDraw(5, 3), false);
  assert.strictEqual(B.needBankerDraw(5, 4), true);
  assert.strictEqual(B.needBankerDraw(6, 6), true);
  assert.strictEqual(B.needBankerDraw(6, 5), false);
  assert.strictEqual(B.needBankerDraw(7, 3), false);  // 7 恒不补
});

t("对子按牌面判定：10♦+Q♠ 非对子，10♦+10♠ 是对子", () => {
  assert.strictEqual(B.pairOf(["10D", "QS"]), false);
  assert.strictEqual(B.pairOf(["10D", "10S"]), true);
  assert.strictEqual(B.pairOf(["5H", "5C"]), true);
});

t("结算：闲赢 1:1", () => {
  const st = B.settleOf({ p:["9S","KD"], b:["3H","2C"], pt:9, bt:5, cf:0 }, { p:100, b:50, t:0 });
  assert.strictEqual(st.res, "p");
  assert.strictEqual(st.credit, 200);         // 闲注 ×2，庄注输
  assert.strictEqual(st.net, 200 - 150);
});

t("结算：庄赢有佣台 95% 取整", () => {
  const st = B.settleOf({ p:["3S","KD"], b:["9H","5C"], pt:3, bt:9, cf:0 }, { p:0, b:25, t:0 });
  assert.strictEqual(st.res, "b");
  assert.strictEqual(st.bProfit, 24);         // 25×0.95=23.75 → round 24
  assert.strictEqual(st.credit, 49);
});

t("结算：免佣台庄 6 点赢半赔 50%", () => {
  const st = B.settleOf({ p:["3S","KD"], b:["4H","2C"], pt:3, bt:6, cf:1 }, { p:0, b:100, t:0 });
  assert.strictEqual(st.res, "b");
  assert.strictEqual(st.bProfit, 50);
  assert.strictEqual(st.credit, 150);
});

t("结算：和局退闲庄 + 和 8:1", () => {
  const st = B.settleOf({ p:["7S","KD"], b:["7H","2C"], pt:7, bt:7, cf:0 }, { p:50, b:50, t:10 });
  assert.strictEqual(st.res, "t");
  assert.strictEqual(st.credit, 50 + 50 + 90);
});

t("结算：闲对/庄对 11:1", () => {
  const st = B.settleOf({ p:["8S","8D"], b:["9H","2C"], pt:6, bt:1, cf:0 }, { p:20, b:0, t:0, pp:10 });
  assert.strictEqual(st.res, "p");
  assert.strictEqual(st.ppWin, true);
  assert.strictEqual(st.credit, 40 + 10 * 12);
});

t("结算：幸运六两张 12:1 / 三张 20:1", () => {
  const zero = { p:0, b:0, t:0, pp:0, bp:0 };
  const two = B.settleOf({ p:["3S","KD"], b:["4H","2C"], pt:3, bt:6, cf:0 }, Object.assign({ l6:10 }, zero));
  assert.strictEqual(two.l6Rate, 12);
  assert.strictEqual(two.credit, 10 * 13);
  const three = B.settleOf({ p:["3S","KD"], b:["2H","2C","2D"], pt:3, bt:6, cf:0 }, Object.assign({ l6:10 }, zero));
  assert.strictEqual(three.l6Rate, 20);
  assert.strictEqual(three.credit, 10 * 21);
  // 幸运六只在庄赢时成立
  const notB = B.settleOf({ p:["9S","KD"], b:["4H","2C"], pt:9, bt:6, cf:0 }, { l6:10 });
  assert.strictEqual(notB.l6Rate, 0);
});

t("结算：全输 credit=0", () => {
  const st = B.settleOf({ p:["3S","KD"], b:["9H","8C"], pt:3, bt:9, cf:1 }, { p:30, b:0, t:10, pp:5, bp:5, l6:5 });
  assert.strictEqual(st.credit, 0);
});

console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
