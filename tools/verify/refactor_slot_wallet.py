# -*- coding: utf-8 -*-
"""slot_machine.html 接入 core/wallet.js（评审二轮 P0：老虎机钱包迁移）。"""
import io

f = "slot_machine.html"
s = io.open(f, encoding="utf-8").read()


def rep(old, new, cnt=1):
    global s
    n = s.count(old)
    assert n == cnt, f"预期 {cnt} 处，实际 {n} 处：{old[:70]!r}"
    s = s.replace(old, new)


# 1) script 标签
rep('<script>\n', '<script src="core/wallet.js"></script>\n<script>\n')

# 2) wallet 初始化（credits 定义之后）
rep(
    """    return Math.max(0, Math.floor(v));
  })();
""",
    """    return Math.max(0, Math.floor(v));
  })();
  /* 统一钱包：交易流水 + 幂等结算。启动只恢复「本游戏 + 已过租约（8s）」的
     遗留 PENDING（崩溃/刷新遗留的注金退回），绝不碰别的游戏的牌局。 */
  var wallet = new CasinoCore.Wallet("slot");
  (function(){
    var rec = wallet.recover({ game: "slot", minAgeMs: 8000 });
    if (rec) credits = wallet.balance();
  })();
""",
)

# 3) doSpin：下注扣款 → wallet.bet
rep(
    """    var hasClick = false;          // 本次是否响了 kaching（正常下注启动）
    var wager = 0;                 // 本局实际下注额（退款时按此原样退回，不重读档位）
    var jpAdded = 0;               // 本局实际注入奖金池的额度（退款时按此等额扣回）""",
    """    var hasClick = false;          // 本次是否响了 kaching（正常下注启动）
    var wager = 0;                 // 本局实际下注额（退款时按此原样退回，不重读档位）
    var jpAdded = 0;               // 本局实际注入奖金池的额度（退款时按此等额扣回）
    var spinTx = null;             // 统一钱包：本局注金流水（免费转为 null）""",
)
rep(
    """      wager = betVal();
      credits -= wager;
      jpAdded = addToJackpot(wager);   // 每笔投注按比例注入奖金池（返回实际注入量）""",
    """      wager = betVal();
      /* 统一钱包：注金走流水（PENDING）；跨页竞争导致余额不足时按原提示路径返回 */
      var _bt = wallet.bet(wager);
      if (!_bt){
        shakeSpin();
        showNotEnoughDialog(betVal(), credits);
        return;
      }
      spinTx = _bt;
      credits = wallet.balance();
      jpAdded = addToJackpot(wager);   // 每笔投注按比例注入奖金池（返回实际注入量）""",
)

# 4) 取数失败退款
rep(
    """      if (!isFree){
        credits += wager;          // 退还本局下注额""",
    """      if (!isFree){
        credits = (spinTx ? wallet.refundById(spinTx.id) : credits + wager);  // 退还本局下注额（幂等）""",
)

# 5) 派彩：非免费转无条件关闭本局交易（全输 totalWin=0 也必须 SETTLED）
rep(
    """      if (totalWin > 0){
        credits += totalWin;
        statWon += totalWin;""",
    """      /* 统一钱包：非免费转无论输赢都必须关闭本局交易（含 totalWin=0 全输） */
      if (!isFree){
        credits = (spinTx ? wallet.settleById(spinTx.id, totalWin) : credits + totalWin);
      } else if (totalWin > 0){
        credits += totalWin;                    // 免费转无注金，直接入账
      }
      if (totalWin > 0){
        statWon += totalWin;""",
)

# 6) 猜大小（gamble）：押上 → 猜中 2 倍 / 猜错输光，都走流水收口
rep(
    """    var win  = (choice === card.side);
    credits -= stake;                              // 先把本轮奖金押上
    if (win){
      credits += stake * 2;                        // 猜中翻倍
      pendingGamble = stake * 2;
      gambleRound++;
    } else {
      pendingGamble = 0;
    }""",
    """    var win  = (choice === card.side);
    /* 统一钱包：押上 → 立刻按结果收口（猜中 2 倍 / 猜错 0——输也必须有终态） */
    var _gt = wallet.bet(stake);
    if (_gt){
      credits = wallet.settleById(_gt.id, win ? stake * 2 : 0);
    } else {
      credits -= stake;
      if (win) credits += stake * 2;
    }
    if (win){
      pendingGamble = stake * 2;
      gambleRound++;
    } else {
      pendingGamble = 0;
    }""",
)

io.open(f, "w", encoding="utf-8", newline="").write(s)
print("slot_machine.html 钱包迁移完成")
