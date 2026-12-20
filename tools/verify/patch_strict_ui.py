# -*- coding: utf-8 -*-
"""P0-4 页面 UI 熵门：strict 桥降级时五页禁止下注入口（幂等）。"""
import io

HELPER = '''  /* P0-4 strict 熵门：桥处于 strict 且熵源降级（离线快照 / 板子不在线不健康）→ 禁止下注。
     服务端 /rnd 会 503 兜底，这里在 UI 入口前置拦截，不等到取数失败才退款。 */
  function entropyStrictDenied(){
    for (var _gm in _bridgeCache){
      var _gh = _bridgeCache[_gm];
      if (_gh && _gh.st && _gh.st.strict && !(_gh.st.mode === "online" && _gh.st.ok)) return true;
    }
    return false;
  }
  function bridgeBytes(mode, n){'''

def patch(path, pairs):
    s = io.open(path, encoding="utf-8").read()
    changed = 0
    for old, new in pairs:
        c = s.count(old)
        if c == 1:
            s = s.replace(old, new); changed += 1
        elif c == 0 and (new in s or old in s):
            pass  # 幂等
        else:
            raise AssertionError((path, old[:70], c))
    io.open(path, "w", encoding="utf-8", newline="").write(s)
    print(path, "changed:", changed)

DENY_ZH = '"msg.srcDenied":"随机源为 strict 模式且已降级（离线快照/板子离线）——已禁止下注，请切换在线健康熵源",'
DENY_EN = '"msg.srcDenied":"Entropy source is strict-degraded (offline snapshot / board down) - betting disabled; switch to a healthy online source",'

# ---------------- dice ----------------
patch("dice.html", [
('  function bridgeBytes(mode, n){', HELPER),
('''  async function doRoll(){
    if (rolling) return;''',
 '''  async function doRoll(){
    if (rolling) return;
    if (entropyStrictDenied()){ setHintKey("msg.srcDenied", null, true); return; }'''),
('"msg.nobet":"请先下注（最低 {n}）","msg.noCredit":"积分不足",',
 '"msg.nobet":"请先下注（最低 {n}）","msg.noCredit":"积分不足",' + DENY_ZH),
('"msg.nobet":"Place a bet first (min {n})","msg.noCredit":"Not enough credits",',
 '"msg.nobet":"Place a bet first (min {n})","msg.noCredit":"Not enough credits",' + DENY_EN),
])

# ---------------- baccarat ----------------
patch("baccarat.html", [
('  function bridgeBytes(mode, n){', HELPER),
('''  async function doDeal(){
    if (dealing) return;''',
 '''  async function doDeal(){
    if (dealing) return;
    if (entropyStrictDenied()){ setHintKey("msg.srcDenied"); return; }'''),
('"msg.nobet":"请先下注再发牌","msg.cleared":"已清空下注",',
 '"msg.nobet":"请先下注再发牌","msg.cleared":"已清空下注",' + DENY_ZH),
('"msg.nobet":"Place a bet first","msg.cleared":"Bets cleared",',
 '"msg.nobet":"Place a bet first","msg.cleared":"Bets cleared",' + DENY_EN),
])

# ---------------- blackjack ----------------
patch("blackjack.html", [
('  function bridgeBytes(mode, n){', HELPER),
('''  async function deal(){
    if (dealing) return;''',
 '''  async function deal(){
    if (dealing) return;
    if (entropyStrictDenied()){ setHintKey("msg.srcDenied"); return; }'''),
('"msg.nobet":"请先下注再发牌","msg.cleared":"已清空下注",',
 '"msg.nobet":"请先下注再发牌","msg.cleared":"已清空下注",' + DENY_ZH),
('"msg.nobet":"Place a bet first","msg.cleared":"Bet cleared",',
 '"msg.nobet":"Place a bet first","msg.cleared":"Bet cleared",' + DENY_EN),
])

# ---------------- texas_holdem ----------------
patch("texas_holdem.html", [
('  function bridgeBytes(mode, n){', HELPER),
('''  async function startHand(){
    if (G.busy) return;''',
 '''  async function startHand(){
    if (G.busy) return;
    if (entropyStrictDenied()){ setHint("msg.srcDenied", null, { warn:true, kind:"fail" }); return; }'''),
('"msg.srcFail":"随机源取数失败 · 已尝试另一路，本次操作取消、未扣款",',
 '"msg.srcFail":"随机源取数失败 · 已尝试另一路，本次操作取消、未扣款",\n      ' + DENY_ZH),
('"msg.srcFail":"Entropy fetch failed · tried the other source, action cancelled, wallet unchanged",',
 '"msg.srcFail":"Entropy fetch failed · tried the other source, action cancelled, wallet unchanged",\n      ' + DENY_EN),
])

# ---------------- slot（闸门并入 ensureSelectedReady 之后的状态行提示） ----------------
patch("slot_machine.html", [
('  function probeBridge(wantMode, force){', HELPER.replace("function bridgeBytes(mode, n){", "function probeBridge(wantMode, force){")),
('''    if (!await ensureSelectedReady()){
      notifySourceBlocked();
      return;
    }''',
 '''    if (!await ensureSelectedReady()){
      notifySourceBlocked();
      return;
    }
    if (entropyStrictDenied()){        // P0-4：strict 桥已降级（离线快照/板不健康）——禁止旋转
      setSrcMsgKey("src.msg.strictDenied");
      shakeSpin();
      return;
    }'''),
('"src.msg.bothBlock":"两个随机源都未就绪，无法旋转：请双击 start_casino.py 启动离线桥，或接板子运行 trng_server.py（在线桥）",',
 '"src.msg.bothBlock":"两个随机源都未就绪，无法旋转：请双击 start_casino.py 启动离线桥，或接板子运行 trng_server.py（在线桥）",\n      "src.msg.strictDenied":"随机源为 strict 模式且已降级（离线快照/板子离线）——已禁止旋转，请切换在线健康熵源",'),
('"src.msg.bothBlock":"Neither random source is ready - cannot spin. Run start_casino.py to start the offline bridge, or connect the board and run trng_server.py (online bridge).",',
 '"src.msg.bothBlock":"Neither random source is ready - cannot spin. Run start_casino.py to start the offline bridge, or connect the board and run trng_server.py (online bridge).",\n      "src.msg.strictDenied":"Entropy source is strict-degraded (offline snapshot / board down) - spinning disabled; switch to a healthy online source",'),
])
