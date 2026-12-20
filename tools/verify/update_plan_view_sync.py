# -*- coding: utf-8 -*-
"""更新计划文档：视图/事件收口完成。"""
import io
p = "docs/PLAN_IDB_ATOMIC_WALLET.md"
s = io.open(p, encoding="utf-8").read()
old = "- 已知边界：跨标签页同刻操作由 IDB 事务串行化保证账本一致；视图（credits var / HUD）仍依赖 storage 事件刷新，可能有毫秒级显示滞后（下次操作即以账本为准）。\n- 遗留（后续）：IndexedDB 不可用时回退 localStorage 仍是旧语义（Node 单测覆盖）；牌局存档（手牌/牌靴/座位）未迁入 IDB（计划内边界）。"
new = """- 视图与 storage 事件已收口（后续批次）：
  · 镜像回写防回退：每个写事务把账本序号 `accounts["seq"]` +1，镜像同时记 `slot_wallet_seq`；`_mirrorFrom` 遇到更旧快照直接丢弃，杜绝跨标签页「慢快照覆盖新镜像」的显示回退。
  · 视图从权威读：`wallet.refresh()` 只读 IDB accounts（`store.balances()`）刷新镜像并返回余额；页面所有跨页刷新路径（storage 事件 / visibilitychange / 跨页广播）统一先 `refresh()` 再刷 `credits` 视图与 HUD，不再直接信任可能落后的镜像。
  · 跨页广播：`BroadcastChannel("casino_wallet")` 在每次账本提交后广播；页面 `wallet.subscribe` 收到后同样走 `refresh()` 刷视图——storage 事件降级为兜底（镜像写失败/标签冻结丢事件也能补上）。dice 此前缺跨页同步，本次一并补齐。
- 遗留（后续）：IndexedDB 不可用时回退 localStorage 仍是旧语义（Node 单测覆盖）；牌局存档（手牌/牌靴/座位）未迁入 IDB（计划内边界）。"""
assert old in s
io.open(p, "w", encoding="utf-8", newline="").write(s.replace(old, new))
print("计划文档已更新")
