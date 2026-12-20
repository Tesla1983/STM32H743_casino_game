# -*- coding: utf-8 -*-
"""二阶段钱包迁移：baccarat / blackjack / texas_holdem 接入 core/wallet.js 闭环。"""
import io, sys

def edit(fname, pairs, tag):
    s = io.open(fname, encoding="utf-8").read()
    for old, new, cnt in pairs:
        n = s.count(old)
        assert n == cnt, f"{fname}: {tag} 预期 {cnt} 处，实际 {n} 处：{old[:60]!r}"
        s = s.replace(old, new)
    io.open(fname, "w", encoding="utf-8", newline="").write(s)
    print(f"{fname}: {tag} 完成")

# ---------------- baccarat ----------------
edit("baccarat.html", [
    # 1) script 标签
    ('<script src="core/byte_queue.js"></script>\n<script src="core/random.js"></script>\n',
     '<script src="core/byte_queue.js"></script>\n<script src="core/random.js"></script>\n<script src="core/wallet.js"></script>\n', 1),
    # 2) wallet 初始化
    ("  var brokeFlag = (credits < 1 && cardBalance < 1);",
     "  var brokeFlag = (credits < 1 && cardBalance < 1);\n"
     "  /* 统一钱包：交易流水 + 幂等结算。本页手级恢复（resumeHand / h.settled）是权威，\n"
     "     故不调 wallet.recover()——未结算的手由 resume 逻辑就地补结算或退注。 */\n"
     "  var wallet = new CasinoCore.Wallet(\"baccarat\");", 1),
    # 3) 扣注：登记流水并回写 tx id（先落手局存档引用，防孤儿 PENDING）
    ("    // 扣注\n    credits -= total;\n    statLost += total;\n    statHands += 1;\n    persist();\n    updateHUD();",
     "    // 扣注（统一钱包）：余额以存储为准；流水 id 写进手局存档，结算/退款按 id 幂等收口\n"
     "    var _tx = wallet.bet(total);\n"
     "    if (!_tx){ setHintKey(\"msg.noCredit\", null, true); dealing = false; dealBtn.disabled = false; updateHUD(); return; }\n"
     "    h.tx = _tx.id;\n"
     "    saveHand(h);\n"
     "    credits = wallet.balance();\n"
     "    statLost += total;\n"
     "    statHands += 1;\n"
     "    persist();\n"
     "    updateHUD();", 1),
    # 4) 结算派彩
    ("    if (st.credit > 0){\n      credits += st.credit;",
     "    if (st.credit > 0){\n      credits = (h.tx ? wallet.settleById(h.tx, st.credit) : credits + st.credit);", 1),
    # 5) 刷新恢复退注
    ("      if (h.settled !== true){\n        credits += betSum(h.bet);\n        persist(); updateHUD();\n        setHintKey(\"msg.void\");\n      }",
     "      if (h.settled !== true){\n        credits = (h.tx ? wallet.refundById(h.tx) : credits + betSum(h.bet));\n        persist(); updateHUD();\n        setHintKey(\"msg.void\");\n      }", 1),
], "baccarat wallet")

# ---------------- blackjack ----------------
edit("blackjack.html", [
    # 1) script 标签
    ('<script src="tools/verify/bj_engine.js"></script>\n<script src="core/byte_queue.js"></script>\n<script src="core/random.js"></script>\n',
     '<script src="tools/verify/bj_engine.js"></script>\n<script src="core/byte_queue.js"></script>\n<script src="core/random.js"></script>\n<script src="core/wallet.js"></script>\n', 1),
], "blackjack script")

# blackjack 其余替换需要知道 credits 定义位置
s = io.open("blackjack.html", encoding="utf-8").read()
import re
m = re.search(r"\n  var credits = [^\n]*\n", s)
assert m, "blackjack credits 定义未找到"
edit("blackjack.html", [
    (m.group(0),
     m.group(0) +
     "  /* 统一钱包：一轮一册（roundTxs）。筹码逐个下注时已扣走注金，deal 时登记流水；\n"
     "     保险/加倍/分牌实扣走 wallet.bet；结算/取消/刷新退款统一 closeRound 收口（ret 已含本金返还）。\n"
     "     快照级 roundSettled 标志保证收口只做一次（与百家乐 applySettle 同口径）。 */\n"
     "  var wallet = new CasinoCore.Wallet(\"blackjack\");\n"
     "  var roundTxs = [];\n"
     "  var roundSettled = false;\n", 1),
    # startNewRound 重置轮册
    ("    playerHands = [];\n    dealerCards = [];\n    activeHand = 0;\n    holeHidden = true;\n    insBet = 0;\n  }",
     "    playerHands = [];\n    dealerCards = [];\n    activeHand = 0;\n    holeHidden = true;\n    insBet = 0;\n"
     "    roundTxs = []; roundSettled = false;\n  }", 1),
    # deal：登记主注流水（在 startNewRound(); dealing = true; 之后）
    ("    startNewRound();\n    dealing = true;",
     "    startNewRound();\n"
     "    /* 统一钱包：主注金已在逐筹码下注时扣走，此处登记 PENDING 流水供结算收口 */\n"
     "    var _stakeTx = wallet.stake(bet.main);\n"
     "    roundTxs = _stakeTx ? [_stakeTx.id] : [];\n"
     "    roundSettled = false;\n"
     "    dealing = true;", 1),
    # 发牌异常退款（catch）
    ("    }catch(e){\n      // 随机源不可用等异常：主注与保险注一并原额退回，清掉本手快照后恢复下注态\n      credits += bet.main + insBet;\n      lsSave(LS.credits, credits);\n      bet.main = 0; insBet = 0;",
     "    }catch(e){\n      // 随机源不可用等异常：本轮全部注金流水一次性收口退回，清掉本手快照后恢复下注态\n"
     "      credits = wallet.closeRound(roundTxs, bet.main + insBet);\n"
     "      bet.main = 0; insBet = 0;", 1),
    # 保险扣款
    ("        if (buy){\n          credits -= amt; lsSave(LS.credits, credits);\n          insBet = amt;",
     "        if (buy){\n"
     "          var _it = wallet.bet(amt);\n"
     "          if (_it) roundTxs.push(_it.id);\n"
     "          credits = wallet.balance();\n"
     "          insBet = amt;", 1),
    # 加倍扣款
    ("    credits -= h.bet;\n    lsSave(LS.credits, credits);\n    h.bet *= 2;\n    h.doubled = true;",
     "    var _dt = wallet.bet(h.bet);\n"
     "    if (_dt) roundTxs.push(_dt.id);\n"
     "    credits = wallet.balance();\n"
     "    h.bet *= 2;\n    h.doubled = true;", 1),
    # 分牌扣款
    ("    credits -= h.bet;\n    lsSave(LS.credits, credits);\n    playSfx(\"chip\");\n    updateHUD();\n    var c2 = h.cards.pop();",
     "    var _sp = wallet.bet(h.bet);\n"
     "    if (_sp) roundTxs.push(_sp.id);\n"
     "    credits = wallet.balance();\n"
     "    playSfx(\"chip\");\n    updateHUD();\n    var c2 = h.cards.pop();", 1),
    # 结算收口
    ("    credits += ret;\n    var totalNet = net + insNet;",
     "    /* 统一钱包收口：ret 已含本金返还。先落幂等标志再动钱（与百家乐同口径：同一同步块） */\n"
     "    roundSettled = true; saveHand();\n"
     "    credits = wallet.closeRound(roundTxs, ret);\n"
     "    var totalNet = net + insNet;", 1),
    # 快照持久化
    ("        v:1, phase:phase, bet:bet.main, insBet:insBet,\n        playerHands:playerHands, activeHand:activeHand,\n        dealerCards:dealerCards, holeHidden:holeHidden\n      }",
     "        v:2, phase:phase, bet:bet.main, insBet:insBet,\n        playerHands:playerHands, activeHand:activeHand,\n        dealerCards:dealerCards, holeHidden:holeHidden,\n        txs:roundTxs, settled:roundSettled\n      }", 1),
    ("      if (!raw || raw.v !== 1 || !Array.isArray(raw.playerHands)) return null;",
     "      if (!raw || (raw.v !== 1 && raw.v !== 2) || !Array.isArray(raw.playerHands)) return null;", 1),
    # resumeHand 恢复轮册
    ("    bet.main = Math.max(0, Math.floor(raw.bet || 0));\n    insBet = Math.max(0, Math.floor(raw.insBet || 0));",
     "    bet.main = Math.max(0, Math.floor(raw.bet || 0));\n    insBet = Math.max(0, Math.floor(raw.insBet || 0));\n"
     "    roundTxs = Array.isArray(raw.txs) ? raw.txs : [];\n"
     "    roundSettled = raw.settled === true;", 1),
    # resume bet 未成型退款
    ("      var back = bet.main + insBet;\n      if (back > 0){ credits += back; lsSave(LS.credits, credits); }\n      bet.main = 0; insBet = 0; updateHUD();",
     "      var back = bet.main + insBet;\n      if (back > 0){ credits = wallet.closeRound(roundTxs, back); }\n"
     "      bet.main = 0; insBet = 0; updateHUD();", 1),
    # resume dealer/settle 幂等守卫
    ("    } else {\n      // dealer/settle：直接按快照结算\n      settleRound();\n    }",
     "    } else {\n      // dealer/settle：直接按快照结算（已收口过则跳过，防重复派彩）\n      if (!roundSettled) settleRound();\n    }", 1),
], "blackjack wallet")

# ---------------- texas_holdem ----------------
edit("texas_holdem.html", [
    ('<script src="core/byte_queue.js"></script>\n<script src="core/random.js"></script>\n',
     '<script src="core/byte_queue.js"></script>\n<script src="core/random.js"></script>\n<script src="core/wallet.js"></script>\n', 1),
    # G 定义加 heroTxs
    ('    seats:[], deck:[], handNo:0, timer:null, dealErr:null, started:false\n  };',
     '    seats:[], deck:[], handNo:0, timer:null, dealErr:null, started:false,\n'
     '    heroTxs:[]   /* 统一钱包：本手英雄注金流水 id，取消/结算按 id 幂等收口 */\n  };', 1),
    # applyAction 英雄扣款
    ("    s.stack -= putIn; s.bet = newBet; s.total += putIn; G.pot += putIn;\n    if (s.hero){ credits -= putIn; saveCredits(); s.stack = credits; }",
     "    if (s.hero){\n"
     "      var _t = wallet.bet(putIn);\n"
     "      if (!_t){ cancelHand(\"msg.srcFail\"); return; }   // 跨页把余额抽走等极端情形：整手取消退款\n"
     "      G.heroTxs.push(_t.id);\n"
     "      credits = wallet.balance();\n"
     "      saveCredits(); s.stack = credits;\n"
     "    }\n"
     "    s.stack -= putIn; s.bet = newBet; s.total += putIn; G.pot += putIn;", 1),
    # postBlind 英雄扣款
    ("    s.stack -= put; s.bet += put; s.total += put; G.pot += put;\n    if (s.hero){ credits -= put; saveCredits(); s.stack = credits; }",
     "    if (s.hero){\n"
     "      var _b = wallet.bet(put);\n"
     "      if (!_b){ cancelHand(\"msg.srcFail\"); return; }\n"
     "      G.heroTxs.push(_b.id);\n"
     "      credits = wallet.balance();\n"
     "      saveCredits(); s.stack = credits;\n"
     "    }\n"
     "    s.stack -= put; s.bet += put; s.total += put; G.pot += put;", 1),
    # startHand 重置轮册
    ("      G.board = []; G.pot = 0; G.highBet = 0; G.minRaise = BLINDS.bb; G.dealErr = null;\n      var hole = await dealCards(12);",
     "      G.board = []; G.pot = 0; G.highBet = 0; G.minRaise = BLINDS.bb; G.dealErr = null;\n"
     "      G.heroTxs = [];\n"
     "      var hole = await dealCards(12);", 1),
    # cancelHand 整手退款
    ("    G.seats.forEach(function(s){\n      var back = Math.max(0, s.total || 0);\n      if (back > 0){\n        s.stack += back;\n        if (s.hero){ credits += back; saveCredits(); s.stack = credits; }   // 退还全局钱包\n      }",
     "    /* 统一钱包：本手全部注金流水逐笔退款（幂等；无 id 的旧档走下方 stack 回补兜底） */\n"
     "    var _ids = G.heroTxs || [];\n"
     "    for (var _i = 0; _i < _ids.length; _i++) credits = wallet.refundById(_ids[_i]);\n"
     "    saveCredits();\n"
     "    G.seats.forEach(function(s){\n      var back = Math.max(0, s.total || 0);\n      if (back > 0){\n        s.stack += back;\n        if (s.hero){ s.stack = credits; }   // 退还全局钱包\n      }", 1),
    # 摊牌：唯一未弃牌者收池
    ("        awards[w.idx] = G.pot; w.stack += G.pot; w.won = true; if (w.hero){ credits += G.pot; saveCredits(); }",
     "        awards[w.idx] = G.pot; w.stack += G.pot; w.won = true; if (w.hero){ _heroAward += G.pot; }", 1),
    # 摊牌：零投入退款
    ("          if (back > 0){ s.stack += back; if (s.hero){ credits += back; saveCredits(); s.stack = credits; } }",
     "          if (back > 0){ s.stack += back; if (s.hero){ _heroBack += back; s.stack = credits; } }", 1),
    # 摊牌：多路派彩
    ("      G.seats.forEach(function(s){ if (awards[s.idx] > 0){ s.stack += awards[s.idx]; if (s.hero){ credits += awards[s.idx]; saveCredits(); } } });",
     "      G.seats.forEach(function(s){ if (awards[s.idx] > 0){ s.stack += awards[s.idx]; if (s.hero){ _heroAward += awards[s.idx]; } } });", 1),
    # 摊牌入口声明累加器（settle 函数里 phase 赋值后）
    ("    G.phase = \"showdown\"; G.busy = true; G.showdown = true;",
     "    G.phase = \"showdown\"; G.busy = true; G.showdown = true;\n"
     "    var _heroAward = 0, _heroBack = 0;      /* 统一钱包：本手英雄应收（含本金返还）/ 退款额 */", 1),
    # 守恒断言前统一收口
    ("    // 守恒断言：派彩总额必须等于结算前底池（退款兜底除外，其原额退还另行处理）\n    var paid = 0; G.seats.forEach(function(s){ paid += awards[s.idx]; });",
     "    /* 统一钱包收口：本手全部注金流水一次结清（award/退款已含本金返还；全输也收口成 SETTLED） */\n"
     "    var _ret = _heroAward + _heroBack;\n"
     "    credits = wallet.closeRound(G.heroTxs, _ret);\n"
     "    var _hs = G.seats[heroIdx()];\n"
     "    if (_hs && _ret > 0) _hs.stack = credits;\n"
     "    saveCredits();\n"
     "    // 守恒断言：派彩总额必须等于结算前底池（退款兜底除外，其原额退还另行处理）\n"
     "    var paid = 0; G.seats.forEach(function(s){ paid += awards[s.idx]; });", 1),
    # 快照持久化 heroTxs
    ("      result:_lastResult || null\n    };",
     "      result:_lastResult || null,\n      heroTxs:(G.heroTxs || []).slice()\n    };", 1),
    # restoreGame 恢复 heroTxs
    ("    G.dealErr = null; G.started = true;\n    _lastResult = d.result || null;",
     "    G.dealErr = null; G.started = true;\n"
     "    G.heroTxs = Array.isArray(d.heroTxs) ? d.heroTxs : [];\n"
     "    _lastResult = d.result || null;", 1),
], "holdem wallet")

print("全部替换完成")
