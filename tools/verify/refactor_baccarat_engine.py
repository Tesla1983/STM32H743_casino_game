# -*- coding: utf-8 -*-
"""baccarat.html 接入 engines/baccarat_engine.js：删除内联规则实现，改为委托。"""
import io, re

f = "baccarat.html"
s = io.open(f, encoding="utf-8").read()

# 1) script 标签
old = '<script src="core/wallet.js"></script>\n'
assert s.count(old) == 1
s = s.replace(old, old + '<script src="engines/baccarat_engine.js"></script>\n')

# 2) 赔付表 → 别名
old = """  var PAY_B = 95;                // 有佣台：庄赢按 95% 派彩（5% 佣金），整数百分比避免浮点误差
  var PAY_CF_B6 = 50;            // 免佣台：庄以 6 点赢只赔 50%（0.5 : 1），其余庄赢满赔
  var PAY_T = 8;                 // 和 8:1
  var PAY_PAIR = 11;             // 对子 11:1（闲对 / 庄对）
  var PAY_L6_2 = 12;             // 幸运六：庄以 6 点赢且只用两张牌 12:1
  var PAY_L6_3 = 20;             // 幸运六：庄以 6 点赢且补了第三张 20:1"""
assert s.count(old) == 1
s = s.replace(old, """  /* 赔付表收敛到 engines/baccarat_engine.js（规则纯函数，可 Node 单测） */
  var PAY_B = CasinoCore.baccarat.PAY.B;
  var PAY_CF_B6 = CasinoCore.baccarat.PAY.CF_B6;
  var PAY_T = CasinoCore.baccarat.PAY.T;
  var PAY_PAIR = CasinoCore.baccarat.PAY.PAIR;
  var PAY_L6_2 = CasinoCore.baccarat.PAY.L6_2;
  var PAY_L6_3 = CasinoCore.baccarat.PAY.L6_3;""")

# 3) cardVal/handTotal → 别名
old = """  function cardVal(c){
    var r = c.slice(0, -1);
    if (r === "A") return 1;
    if (r === "10" || r === "J" || r === "Q" || r === "K") return 0;
    return parseInt(r, 10);
  }
  function handTotal(cs){
    var s = 0;
    for (var i = 0; i < cs.length; i++) s += cardVal(cs[i]);
    return s % 10;
  }"""
assert s.count(old) == 1
s = s.replace(old, """  var cardVal = CasinoCore.baccarat.cardVal;
  var handTotal = CasinoCore.baccarat.handTotal;""")

# 4) needBankerDraw → 别名
old = """  function needBankerDraw(bt, p3){
    if (p3 == null) return bt <= 5;
    if (bt <= 2) return true;
    if (bt === 3) return p3 !== 8;
    if (bt === 4) return p3 >= 2 && p3 <= 7;
    if (bt === 5) return p3 >= 4 && p3 <= 7;
    if (bt === 6) return p3 === 6 || p3 === 7;
    return false;
  }"""
assert s.count(old) == 1
s = s.replace(old, "  var needBankerDraw = CasinoCore.baccarat.needBankerDraw;")

# 5) pairOf → 别名
old = """  /* 对子 = 头两张牌【点数相同】（10/J/Q/K 都算 0 点，但按牌面点数判对：
     10♦ + Q♠ 不算对子；对子看的是牌面大小，不是 0 点的牌值） */
  function pairOf(cs){
    if (!cs || cs.length < 2) return false;
    return cs[0].slice(0, -1) === cs[1].slice(0, -1);
  }"""
assert s.count(old) == 1
s = s.replace(old, "  var pairOf = CasinoCore.baccarat.pairOf;")

# 6) settleOf → 别名（从函数头到 return 块结束）
m = re.search(
    r"\n  /\* 结算 = 纯函数：只依赖牌面、注额与「发牌那一刻的台面模式快照 h\.cf」。\n"
    r"     所以「刷新后补结算」与「当场结算」必然得到同一个数，可以放心分开执行。 \*/\n"
    r"  function settleOf\(h, bs\)\{\n.*?\n  \}\n",
    s, re.S)
assert m, "settleOf 块未找到"
s = s[:m.start()] + (
    "\n  /* 结算引擎收敛到 engines/baccarat_engine.js：纯函数只依赖牌面点数、注额与\n"
    "     台面快照 h.cf，「刷新后补结算」与「当场结算」必然同一个数。 */\n"
    "  var settleOf = CasinoCore.baccarat.settleOf;\n"
) + s[m.end():]

io.open(f, "w", encoding="utf-8", newline="").write(s)
print("baccarat.html 引擎接入完成")
