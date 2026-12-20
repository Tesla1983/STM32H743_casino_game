/* =====================================================================
 *  casino core — random：均匀整数（拒绝采样）与随机字节工具
 * ---------------------------------------------------------------------
 *  rndInt(k, q)：[0, k) 均匀整数。16bit 拒绝采样，丢掉 65536 除不尽的
 *  尾巴，彻底消除取模偏差。512 次上限：随机源恒定吐出被拒绝区间
 *  （如全 0xFFFF）时不再死循环，抛 "DATA:entropy bias"，由各游戏
 *  发牌/投掷流程的 catch 整手退款（不回退 Math.random()）。
 * ===================================================================== */
window.CasinoCore = window.CasinoCore || {};
(function () {
  "use strict";

  var MAX_REJECTS = 512;

  async function rndInt(k, q, maxRejects) {
    if (!(k >= 1)) throw new Error("rndInt: k 必须 >= 1");
    var M = 65536 - (65536 % k);
    var cap = maxRejects || MAX_REJECTS;
    for (var guard = 0; guard < cap; guard++) {
      var v = await q.u16();
      if (v < M) return v % k;
    }
    throw new Error("DATA:entropy bias");
  }

  CasinoCore.rndInt = rndInt;
  CasinoCore.MAX_REJECTS = MAX_REJECTS;
})();
