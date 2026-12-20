# -*- coding: utf-8 -*-
"""删除重复的 entropyStrictDenied helper（两份连续，删除第二份）。"""
import io

BLOCK = '''  /* P0-4 strict 熵门：桥处于 strict 且熵源降级（离线快照 / 板子不在线不健康）→ 禁止下注。
     服务端 /rnd 会 503 兜底，这里在 UI 入口前置拦截，不等到取数失败才退款。 */
  function entropyStrictDenied(){
    for (var _gm in _bridgeCache){
      var _gh = _bridgeCache[_gm];
      if (_gh && _gh.st && _gh.st.strict && !(_gh.st.mode === "online" && _gh.st.ok)) return true;
    }
    return false;
  }
'''
DUP = BLOCK + BLOCK
for f in ["dice.html", "baccarat.html", "blackjack.html", "texas_holdem.html"]:
    s = io.open(f, encoding="utf-8").read()
    n = s.count(DUP)
    if n:
        s = s.replace(DUP, BLOCK)
        io.open(f, "w", encoding="utf-8", newline="").write(s)
    print(f, "去重:", n, "剩余:", s.count("function entropyStrictDenied"))

# holdem：重复入口检查 + 重复 i18n 键
p = "texas_holdem.html"
s = io.open(p, encoding="utf-8").read()
old = '''    if (entropyStrictDenied()){ setHint("msg.srcDenied", null, { warn:true, kind:"fail" }); return; }
    if (entropyStrictDenied()){ setHint("msg.srcDenied", null, { warn:true, kind:"fail" }); return; }'''
new = '''    if (entropyStrictDenied()){ setHint("msg.srcDenied", null, { warn:true, kind:"fail" }); return; }'''
if s.count(old) == 1:
    s = s.replace(old, new)
    print("holdem 入口检查去重 OK")
old_zh = '''      "msg.srcDenied":"随机源为 strict 模式且已降级（离线快照/板子离线）——已禁止下注，请切换在线健康熵源",
      "msg.srcDenied":"随机源为 strict 模式且已降级（离线快照/板子离线）——已禁止下注，请切换在线健康熵源",'''
new_zh = '''      "msg.srcDenied":"随机源为 strict 模式且已降级（离线快照/板子离线）——已禁止下注，请切换在线健康熵源",'''
if s.count(old_zh) == 1:
    s = s.replace(old_zh, new_zh)
old_en = '''      "msg.srcDenied":"Entropy source is strict-degraded (offline snapshot / board down) - betting disabled; switch to a healthy online source",
      "msg.srcDenied":"Entropy source is strict-degraded (offline snapshot / board down) - betting disabled; switch to a healthy online source",'''
new_en = '''      "msg.srcDenied":"Entropy source is strict-degraded (offline snapshot / board down) - betting disabled; switch to a healthy online source",'''
if s.count(old_en) == 1:
    s = s.replace(old_en, new_en)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("holdem i18n 剩余重复:", s.count('"msg.srcDenied":"随机源'))
