# -*- coding: utf-8 -*-
"""M4: dice.html 迁移到异步 IDB 钱包。"""
import io

p = "dice.html"
s = io.open(p, encoding="utf-8").read()

def rep(old, new, cnt=1):
    global s
    n = s.count(old)
    assert n == cnt, f"预期 {cnt} 处，实际 {n} 处：{old[:70]!r}"
    s = s.replace(old, new)

# 1) script 标签：idb_store 在 wallet 之前
rep('<script src="core/random.js"></script>\n<script src="core/wallet.js"></script>\n',
    '<script src="core/random.js"></script>\n<script src="core/idb_store.js"></script>\n<script src="core/wallet.js"></script>\n')

# 2) 移除旧 wallet 初始化（挪到 credits 定义之后）
rep('''  /* 统一钱包：交易流水 + 幂等结算。启动只恢复「本游戏 + 已过租约（5s）」的
     遗留 PENDING——绝不碰别的游戏正在进行的牌局，也不碰可能正在另一标签页
     掷骰中的新注金。 */
  var wallet = new CasinoCore.Wallet("dice");
  var _recovered = wallet.recover({ game: "dice", minAgeMs: 5000 });
  if (_recovered) lsSave(LS.credits, wallet.balance());

''', '''  /* 统一钱包在 credits 定义之后初始化（见下方，需传入首次运行播种值） */

''')

# 3) credits 定义后创建 IDB 钱包 + 异步恢复
rep('''  var credits = Math.max(0, Math.floor(lsLoad(LS.credits, START_CREDITS)));''',
'''  var credits = Math.max(0, Math.floor(lsLoad(LS.credits, START_CREDITS)));
  /* 统一钱包（IndexedDB 原子账本 + localStorage 镜像）：
     - 首次运行用页面初值播种（seed）；
     - 启动只恢复「本游戏 + 已过租约（5s）」的遗留 PENDING——绝不碰别的游戏
       正在进行的牌局，也不碰可能正在另一标签页掷骰中的新注金；
     - 就绪后以账本为准同步视图（覆盖崩溃时镜像落后一拍的残留窗口）。 */
  var wallet = new CasinoCore.Wallet("dice", { seed: credits });
  wallet.ready.then(function () {
    credits = wallet.balance();
    if (typeof updateHUD === "function") updateHUD();
    return wallet.recover({ game: "dice", minAgeMs: 5000 });
  }).then(function (rec) {
    if (rec){ credits = wallet.balance(); if (typeof updateHUD === "function") updateHUD(); }
  });''')

# 4) doRoll：补给走 setTo；bet/settle/refund 改 await
rep('''      credits = START_CREDITS;
      lsSave(LS.credits, credits);''',
'''      credits = await wallet.setTo(START_CREDITS, "TOPUP");''')
rep('    var tx = wallet.bet(total);', '    var tx = await wallet.bet(total);')
rep('      credits = wallet.settle(tx, r.payout);   // 幂等结算（含本金返还）',
    '      credits = await wallet.settle(tx, r.payout);   // 幂等结算（含本金返还）')
rep('      credits = wallet.refund(tx);', '      credits = await wallet.refund(tx);')

io.open(p, "w", encoding="utf-8", newline="").write(s)
print("dice.html 迁移完成")
