# -*- coding: utf-8 -*-
"""slot/holdem 引擎接入：页面删内联实现改薄委托（幂等）。"""
import io

def patch(path, pairs):
    s = io.open(path, encoding="utf-8").read()
    changed = 0
    for old, new in pairs:
        c = s.count(old)
        if c == 1:
            s = s.replace(old, new); changed += 1
        elif c == 0 and new in s:
            pass
        else:
            raise AssertionError((path, old[:70], c))
    io.open(path, "w", encoding="utf-8", newline="").write(s)
    print(path, "changed:", changed)

# ---------------- slot_machine ----------------
SLOT_BLOCK = '''  var WILD = "wild", SCAT = "scatter";
  var SYM_ORDER = ["seven","diamond","bell","bar","cherry","lemon","star","wild","scatter"];

  // 每轮 64 格、各符号数量（总数须=64）。越靠右 7 略多 -> 制造"差一点"的悬念。
  var REEL_COUNTS = [
    {seven:2,diamond:3,bell:4,bar:6,cherry:15,lemon:16,star:14,wild:2,scatter:2},
    {seven:2,diamond:3,bell:5,bar:7,cherry:14,lemon:15,star:13,wild:3,scatter:2},
    {seven:3,diamond:4,bell:5,bar:7,cherry:14,lemon:14,star:12,wild:3,scatter:2},
    {seven:2,diamond:3,bell:5,bar:7,cherry:14,lemon:15,star:14,wild:2,scatter:2},
    {seven:3,diamond:4,bell:6,bar:8,cherry:14,lemon:14,star:12,wild:1,scatter:2}
  ];

  // 确定性地把 COUNTS 铺成 64 格条带（与 Python 端算法一致）
  // 旧实现按 idx 顺序写 (idx*13 + k*7)%64，后写覆盖先写 -> seven/diamond 被 star 整片吃掉。
  // 现改为：先展开成 64 格多重集，再用与 64 互质的步长 31 均匀落位（i*31 mod 64 是全排列），
  // 保证每格恰好落一个符号、无覆盖，实际条带严格等于 REEL_COUNTS。
  function buildReel(counts){
    var bag = [];
    SYM_ORDER.forEach(function(sym){
      var n = counts[sym] || 0;
      for (var i=0;i<n;i++) bag.push(sym);
    });
    var STEP = 31;                       // gcd(31,64)=1 -> 均匀铺满 64 格且不重叠
    var strip = new Array(64);
    for (var i=0;i<64;i++) strip[i] = bag[(i*STEP) % 64];
    return strip;
  }
  var REELS = REEL_COUNTS.map(buildReel);

  // 每条线 = 5 个滚轮各自取哪一行(0=上,1=中,2=下)
  var LINES = [
    [1,1,1,1,1],[0,0,0,0,0],[2,2,2,2,2],
    [0,1,2,1,0],[2,1,0,1,2],
    [0,0,1,2,2],[2,2,1,0,0],
    [1,0,0,0,1],[1,2,2,2,1]
  ];
  var LINES_N = LINES.length;

  // 每条线 3/4/5 连的赔率（× betPerLine）；7 最稀有赔最高。
  // 2026-11 加入「扩展 WILD」后重新标定（赔率整体下调，RTP 拉回 ~93.8%）；与 rtp_sim.py 保持一致。
  var PAY = {
    seven:[31,118,590], diamond:[14,58,295], bell:[11,31,118],
    bar:[7,17,90], cherry:[7,14,58], lemon:[3,11,47], star:[3,11,47]
  };
  var SCAT_PAY = {3:2, 4:9, 5:46};   // × 总 bet
'''

SLOT_DELEGATE = '''  /* =====================================================================
   * 老虎机核心已抽出为 engines/slot_engine.js（CasinoCore.slot，纯函数可测）。
   * 页面只保留别名委托与 UI 相关常量；常量与 rtp_sim.py 逐字一致。
   * ===================================================================== */
  var WILD = CasinoCore.slot.WILD, SCAT = CasinoCore.slot.SCAT;
  var REELS = CasinoCore.slot.REELS;
  var LINES = CasinoCore.slot.LINES;
  var LINES_N = CasinoCore.slot.LINES_N;
  var PAY = CasinoCore.slot.PAY;
  var SCAT_PAY = CasinoCore.slot.SCAT_PAY;
'''

patch("slot_machine.html", [
(SLOT_BLOCK, SLOT_DELEGATE),
# gridFrom/expandWilds/evalLine/evaluate 改薄委托
('''  function gridFrom(pos){
    var g = [[],[],[]];
    for (var r=0;r<3;r++){
      for (var i=0;i<5;i++){
        g[r][i] = REELS[i][((pos[i] - (1-r)) % 64 + 64) % 64]; // r=1->pos, r=0->pos-1, r=2->pos+1
      }
    }
    return g;
  }''',
 '''  function gridFrom(pos){ return CasinoCore.slot.gridFrom(pos); }'''),
('''  function evalLine(g, line){
    var target = null, matched = 0;
    for (var i=0;i<5;i++){
      var s = g[line[i]][i];
      if (s === WILD){ matched++; }
      else if (s === SCAT){ break; }    // scatter 不参与 payline，只在任意位置触发免费转
      else if (target === null){ target = s; matched++; }
      else if (s === target){ matched++; }
      else break;
    }
    if (matched >= 3){
      var sym = (target === null) ? "seven" : target;   // 全 wild 按最高赔
      return PAY[sym][matched-3] * betPerLine();
    }
    return 0;
  }''',
 '''  function evalLine(g, line){ return CasinoCore.slot.evalLine(g, line, betPerLine()); }'''),
('''  function expandWilds(g){
    var e = [[],[],[]];
    for (var i=0;i<5;i++){
      var hasWild = (i >= 1 && i <= 3) && (g[1][i] === WILD);
      for (var r2=0;r2<3;r2++){
        e[r2][i] = (hasWild && g[r2][i] !== SCAT) ? WILD : g[r2][i];
      }
    }
    return e;
  }
  function evaluate(pos){
    var g = expandWilds(gridFrom(pos));
    var N = activeLines();              // 只结算前 N 条激活线
    var total = 0, winLines = [];
    for (var li=0; li<N; li++){
      var w = evalLine(g, LINES[li]);
      if (w > 0){ total += w; winLines.push(li); }
    }
    // scatter：任意位置出现 ≥3 个
    var scat = 0;
    for (var r=0;r<3;r++) for (var i=0;i<5;i++) if (g[r][i] === SCAT) scat++;
    var scatWin = 0;
    if (scat >= 3){
      scatWin = (SCAT_PAY[scat] || SCAT_PAY[5]) * betVal();
      total += scatWin;
    }
    return { total: total, winLines: winLines, scat: scat, scatWin: scatWin };
  }''',
 '''  function expandWilds(g){ return CasinoCore.slot.expandWilds(g); }
  function evaluate(pos){
    return CasinoCore.slot.evaluate(pos, {
      betPerLine: betPerLine(), betVal: betVal(), activeLines: activeLines()
    });
  }'''),
('<script src="core/wallet.js"></script>',
 '<script src="core/wallet.js"></script>\n<script src="engines/slot_engine.js"></script>'),
])

# ---------------- texas_holdem ----------------
H_BLOCK = '''  var RANKS = ["2","3","4","5","6","7","8","9","10","J","Q","K","A"];
  var SUITS = ["S","H","C","D"];
  var CARD_RE = /^(10|[2-9]|J|Q|K|A)[SHCD]$/;'''

H_DELEGATE = '''  /* 牌力评估引擎已抽出为 engines/holdem_engine.js（CasinoCore.holdem，纯函数可测） */
  var RANKS = CasinoCore.holdem.RANKS;
  var SUITS = CasinoCore.holdem.SUITS;
  var CARD_RE = CasinoCore.holdem.CARD_RE;'''

patch("texas_holdem.html", [
(H_BLOCK, H_DELEGATE),
('''  function parseCard(code){
    if (!CARD_RE.test(code)) throw new Error("DATA:bad card");
    return { r:RANKS.indexOf(code.slice(0, -1)), s:SUITS.indexOf(code.slice(-1)) };
  }''',
 '''  function parseCard(code){ return CasinoCore.holdem.parseCard(code); }'''),
# eval5 全体函数替换
('''  function eval5(cs){
    var rs = cs.map(function(c){ return c.r; }).sort(function(a, b){ return b - a; });
    var flush = cs.every(function(c){ return c.s === cs[0].s; });
    var counts = {}, uniq = [];
    rs.forEach(function(r){ counts[r] = (counts[r] || 0) + 1; if (uniq.indexOf(r) < 0) uniq.push(r); });
    var groups = Object.keys(counts).map(Number).sort(function(a, b){
      return counts[b] - counts[a] || b - a;
    });
    var straight = -1;
    if (uniq.length === 5){
      if (uniq[0] - uniq[4] === 4) straight = uniq[0];
      else if (uniq[0] === 12 && uniq[1] === 3 && uniq[2] === 2 && uniq[3] === 1 && uniq[4] === 0)
        straight = 3;                                   // A-2-3-4-5
    }
    var g0 = groups[0], g1 = groups[1];
    if (flush && straight >= 0) return [8, straight];
    if (counts[g0] === 4) return [7, g0, g1];
    if (counts[g0] === 3 && counts[g1] === 2) return [6, g0, g1];
    if (flush) return [5].concat(uniq);
    if (straight >= 0) return [4, straight];
    if (counts[g0] === 3) return [3, g0].concat(uniq.filter(function(r){ return r !== g0; }));
    if (counts[g0] === 2 && counts[g1] === 2)
      return [2, Math.max(g0, g1), Math.min(g0, g1)].concat(
        uniq.filter(function(r){ return r !== g0 && r !== g1; }));
    if (counts[g0] === 2) return [1, g0].concat(uniq.filter(function(r){ return r !== g0; }));
    return [0].concat(uniq);
  }
  function cmpScore(a, b){
    var n = Math.max(a.length, b.length);
    for (var i = 0; i < n; i++){ var x = a[i] || 0, y = b[i] || 0; if (x !== y) return x - y; }
    return 0;
  }''',
 '''  function eval5(cs){ return CasinoCore.holdem.eval5(cs); }
  function cmpScore(a, b){ return CasinoCore.holdem.cmpScore(a, b); }'''),
# bestOf 改委托（保留页面注释）
('''  function bestOf(codes){
    var cs = [];
    for (var k = 0; k < codes.length; k++){
      if (!codes[k]) continue;
      try { cs.push(parseCard(codes[k])); } catch(e){ /* 跳过非法牌码 */ }
    }
    var n = cs.length;
    if (n < 5) return null;
    var best = null;
    for (var mask = 0; mask < (1 << n); mask++){
      var bits = 0, five = [];
      for (var i = 0; i < n; i++) if (mask & (1 << i)){ bits++; five.push(cs[i]); }
      if (bits !== 5) continue;
      var s = eval5(five);
      if (!best || cmpScore(s, best) > 0) best = s;
    }
    return best;
  }''',
 '''  function bestOf(codes){ return CasinoCore.holdem.bestOf(codes); }'''),
('<script src="core/round_store.js"></script>',
 '<script src="core/round_store.js"></script>\n<script src="engines/holdem_engine.js"></script>'),
])
