# -*- coding: utf-8 -*-
"""重写 patch_r5_engines.py 的 bestOf pair：整函数替换不留死代码。"""
import io
p = "tools/verify/patch_r5_engines.py"
s = io.open(p, encoding="utf-8").read()

i = s.find("('''  function bestOf(codes){")
assert i > 0
k_end = s.find("),", s.find("_bestOfOrig"))
assert k_end > i
old_pair = s[i:k_end + 2]

OLD_BODY = """('''  function bestOf(codes){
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
 '''  function bestOf(codes){ return CasinoCore.holdem.bestOf(codes); }'''),"""

s = s[:i] + OLD_BODY + s[k_end + 2:]
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("bestOf pair 已重写")
