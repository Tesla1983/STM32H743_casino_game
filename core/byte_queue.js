/* =====================================================================
 *  casino core — ByteQueue：五个游戏共用的随机字节队列
 * ---------------------------------------------------------------------
 *  从 baccarat / blackjack / dice / texas_holdem 四个页面的内联实现
 *  收敛而来。行为逐字一致，只把两处游戏间有差异的参数显式化：
 *    - fetchBytes：字节来源（各游戏注入自己的 fetchBytesSafe）；
 *    - minFetch：单次向桥要一批的最小字节数
 *      （牌类页 1024，骰宝/德州 64 —— 与原实现保持一致）。
 * ===================================================================== */
window.CasinoCore = window.CasinoCore || {};
(function () {
  "use strict";

  function ByteQueue(fetchBytes, opts) {
    opts = opts || {};
    this._fetch = fetchBytes || CasinoCore._defaultFetchBytes || null;
    this._min = opts.minFetch || 1024;
    if (typeof this._fetch !== "function") {
      throw new Error("ByteQueue: 需要 fetchBytes 函数（或预先设置 CasinoCore._defaultFetchBytes）");
    }
    this.buf = new Uint8Array(0);
    this.p = 0;
  }

  /* 保证队列里至少还有 n 字节：不够就向来源要一批（minFetch 起步） */
  ByteQueue.prototype.ensure = async function (n) {
    if (this.buf.length - this.p >= n) return;
    var more = await this._fetch(Math.max(this._min, n));
    var rest = this.buf.subarray(this.p);
    var joined = new Uint8Array(rest.length + more.length);
    joined.set(rest, 0);
    joined.set(more, rest.length);
    this.buf = joined;
    this.p = 0;
  };

  /* 取一个 16bit 大端随机整数 */
  ByteQueue.prototype.u16 = async function () {
    await this.ensure(2);
    var v = (this.buf[this.p] << 8) | this.buf[this.p + 1];
    this.p += 2;
    return v;
  };

  CasinoCore.ByteQueue = ByteQueue;
})();
