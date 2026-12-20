# -*- coding: utf-8 -*-
"""批次2 页面接入：blackjack/holdem roundKey 持久化 + closeRound 传参 + baccarat 旧档 adjust。"""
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

def rk():
    return '"rk" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)'

# ---------------- blackjack ----------------
patch("blackjack.html", [
# 声明
('''  var roundTxs = [];
  var roundSettled = false;''',
 '''  var roundTxs = [];
  var roundSettled = false;
  var roundKey = "";             /* P1-1：整局结算登记键（IDB settlements 幂等）——
                                    局开始生成并随快照持久化，崩溃恢复后同 key 不重复派彩 */'''),
# deal 生成（bet.main 检查后）
('''    if (phase === "player" || phase === "dealer"){ setHintKey("msg.inplay"); return; }
    if (bet.main <= 0){ setHintKey("msg.nobet"); return; }''',
 '''    if (phase === "player" || phase === "dealer"){ setHintKey("msg.inplay"); return; }
    if (bet.main <= 0){ setHintKey("msg.nobet"); return; }
    roundKey = %s;   /* 每局唯一结算登记键；随 saveHand 落盘 */
    saveHand();''' % rk()),
# 快照带 roundKey
('''      txs:roundTxs, settled:roundSettled
    });''',
 '''      txs:roundTxs, settled:roundSettled, roundKey:roundKey
    });'''),
# resume 恢复
('''    roundTxs = Array.isArray(raw.txs) ? raw.txs : [];
    roundSettled = raw.settled === true;''',
 '''    roundTxs = Array.isArray(raw.txs) ? raw.txs : [];
    roundSettled = raw.settled === true;
    /* v3 起 roundKey 随局持久化；v1/v2 旧档生成新 key（roundTxs 有 id 时幂等仍由
       交易状态保证；roundTxs 丢失的病态旧档由 closeRound 拒绝非零空收口兜底） */
    roundKey = raw.roundKey || ("rk" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));'''),
# 三处 closeRound 传 roundKey
('credits = await wallet.closeRound(roundTxs, bet.main + insBet);',
 'credits = await wallet.closeRound(roundTxs, bet.main + insBet, roundKey);'),
('credits = await wallet.closeRound(roundTxs, ret);',
 'credits = await wallet.closeRound(roundTxs, ret, roundKey);'),
('if (back > 0){ credits = await wallet.closeRound(roundTxs, back); }',
 'if (back > 0){ credits = await wallet.closeRound(roundTxs, back, roundKey); }'),
])

# ---------------- holdem ----------------
patch("texas_holdem.html", [
# G 定义
('''    heroTxs:[]   /* 统一钱包：本手英雄注金流水 id，取消/结算按 id 幂等收口 */
  };''',
 '''    heroTxs:[],  /* 统一钱包：本手英雄注金流水 id，取消/结算按 id 幂等收口 */
    roundKey:""  /* P1-1：整局结算登记键（IDB settlements 幂等） */
  };'''),
# startHand 生成
('''      G.heroTxs = [];
      var hole = await dealCards(12);''',
 '''      G.heroTxs = [];
      G.roundKey = %s;                       /* 每手唯一结算登记键；随快照落盘 */
      var hole = await dealCards(12);''' % rk()),
# 快照带 roundKey
('''      heroTxs:(G.heroTxs || []).slice()
    };''',
 '''      heroTxs:(G.heroTxs || []).slice(),
      roundKey:G.roundKey || ""
    };'''),
# restore 恢复
('''    G.heroTxs = Array.isArray(d.heroTxs) ? d.heroTxs : [];''',
 '''    G.heroTxs = Array.isArray(d.heroTxs) ? d.heroTxs : [];
    G.roundKey = d.roundKey || "";'''),
# closeRound 传参
('credits = await wallet.closeRound(G.heroTxs, _ret);',
 'credits = await wallet.closeRound(G.heroTxs, _ret, G.roundKey);'),
])

# ---------------- baccarat：旧档无 tx 结算走账本 ----------------
patch("baccarat.html", [
('''    credits = (h.tx ? await wallet.settleById(h.tx, st.credit) : credits + st.credit);''',
 '''    /* P1-2：旧档无交易 id 也不能只改页面视图——走账本 adjust 入账（记流水）。
       防重入由 resumeHand 的 h.settled 标志承担（先收口后落标志）。 */
    credits = (h.tx ? await wallet.settleById(h.tx, st.credit)
                    : await wallet.adjust(st.credit, "LEGACY_SETTLE"));'''),
])
