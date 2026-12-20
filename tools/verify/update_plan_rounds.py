# -*- coding: utf-8 -*-
"""更新计划文档：牌局存档迁 IDB + legacy 单键原子写 两项遗留收口。"""
import io
p = "docs/PLAN_IDB_ATOMIC_WALLET.md"
s = io.open(p, encoding="utf-8").read()
old = "- 遗留（后续）：IndexedDB 不可用时回退 localStorage 仍是旧语义（Node 单测覆盖）；牌局存档（手牌/牌靴/座位）未迁入 IDB（计划内边界）。"
new = """- 遗留两项已收口（后续批次）：
  · **牌局存档迁入 IDB**：`rounds` store（DB v2）——百家乐手局/牌靴、21点手局、德州座位快照全部
    `roundPersist` 双写（镜像同步写仍为恢复主源，IDB 后台写为权威备份）；启动恢复前 `roundMerge`
    按 doc.t 取两边更新者回写镜像（镜像丢失/损坏可从 IDB 找回；镜像有而 IDB 无时自动迁入）。
  · **legacy 回退原子化**：余额+卡+流水组装为单键 `slot_wallet_state` 一次 setItem（消除「余额已写、
    流水没写」的半截状态），随后兼容回写旧三键镜像；读取优先权威键、缺失回退旧键（升级兼容）。
    公开 API legacy 分支操作前 `_sync` 重读，跨实例一致性保持。"""
assert old in s
io.open(p, "w", encoding="utf-8", newline="").write(s.replace(old, new))
print("计划文档已更新")
