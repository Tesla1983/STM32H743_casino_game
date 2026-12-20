# -*- coding: utf-8 -*-
import io
p = "docs/PLAN_IDB_ATOMIC_WALLET.md"
s = io.open(p, encoding="utf-8").read()
pairs = [
    ("状态：实施中（2026-12-20）", "状态：已完成（2026-12-20，commit 71a3fff，CI 三 job 全绿）"),
    ("| 1 | `core/idb_store.js` | 浏览器测试：原子操作/并发/幂等/持久性全过 |", "| 1 | `core/idb_store.js` | 浏览器测试：原子操作/并发/幂等/持久性全过 ✅ |"),
    ("| 2 | `core/wallet.js` 异步双后端 | Node `core.test.js`（legacy 路径）全过；`wallet.ready` 镜像重建生效 |", "| 2 | `core/wallet.js` 异步双后端 | Node `core.test.js`（legacy 路径）11 项全过；`wallet.ready` 镜像重建生效 ✅ |"),
    ("| 3 | 浏览器 IDB 测试脚本 ×2 | 本地跑通并进 CI |", "| 3 | 浏览器 IDB 测试脚本 ×2 | 19 项本地跑通并进 CI（19/19）✅ |"),
    ("| 4 | 五游戏调用点 async 迁移 | 五页加载冒烟 + 骰宝功能冒烟 + 页面语法全过 |", "| 4 | 五游戏调用点 async 迁移 | 五页加载冒烟 + 骰宝功能冒烟 7 项 + 五页语法全过 ✅ |"),
    ("| 5 | 文档/提交 | CI 三 job 全绿；本文件勾选 |", "| 5 | 文档/提交 | CI 三 job 全绿（71a3fff）；本文件勾选 ✅ |"),
]
for old, new in pairs:
    s = s.replace(old, new)
s += """
## 五、实施记录与遗留

- 顺带修复：holdem 在上轮钱包迁移中漏了 var wallet = new CasinoCore.Wallet(...)（页面能加载但一有资金动作就 ReferenceError）——本次补建。
- 异步化下的一处语义修正：baccarat.applySettle / blackjack.settleRound 原「先落已结算标志、再动钱」的同步块假设失效（await 引入窗口 → 崩溃会漏派彩）。利用 IDB 账本的幂等收口改为「先原子收口、再落标志」：重放安全且不漏派彩。
- 余额直写旁路全部收口：五页 24 处 credits ±= / lsSave(LS.credits) 改为 wallet.bet/settle/refund/closeRound/adjust/setTo/transferCard；slot.persistWallet 不再写 credits 镜像（由账本维护）。
- 已知边界：跨标签页同刻操作由 IDB 事务串行化保证账本一致；视图（credits var / HUD）仍依赖 storage 事件刷新，可能有毫秒级显示滞后（下次操作即以账本为准）。
- 遗留（后续）：IndexedDB 不可用时回退 localStorage 仍是旧语义（Node 单测覆盖）；牌局存档（手牌/牌靴/座位）未迁入 IDB（计划内边界）。
"""
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("计划文档已更新")
