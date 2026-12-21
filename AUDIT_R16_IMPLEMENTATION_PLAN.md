# 第十六轮审计评估与实施计划（基线 733e5ba）

> 逐条核对：**6 项意见全部属实**（2 项 P1 + 4 项 P2）。本轮收口跨后端并发互斥、legacy 持久化失败语义、统计事件账本与状态枚举。

## 1. 真伪核对

| 审计项 | 判定 | 代码证据 |
|---|---|---|
| P1-A 混合后端认领仍有竞态窗口 | 属实 | IDB 分支先读 localStorage 再调 `store.claimBonusSpin`，legacy 分支在 `_locked` 内「读→写」；无共同跨页锁；FI-44 为顺序模拟 |
| P1-B legacy 持久化失败未闭环 | 属实 | `_commitLegacy` 全部 `try/catch` 吞异常、无返回值；`stake()` 无 `_mirrorDegraded` 门；FI-47c 只让 `slot_pend_` 抛错、STATE_KEY 仍成功；IDB 下注后镜像失败当前注单仍返回 |
| P2-A 统计去重标记写入顺序窗口 | 属实 | 先写 `statSettledIdx` + `saveBonus()` 后 `applyWinStats()`，中间崩溃永久漏计；反向则可能重复计 |
| P2-B legacy `settleTx` 状态大写 | 属实 | `_legacySettleResult` 返回 `already: cur.status`（SETTLED/REFUNDED），页面判 `=== "settled"`；IDB 通用 settle/refund 同为大写 |
| P2-C legacy release 不清独立键 | 属实 | `finishBonusSpin` legacy release 只 `delete st.settlements[key]`，独立键仍在，`_legacyEnsure` 合并复活 |
| P2-D settlements 容量/全量重写 | 属实 | `_commitLegacy` 每次遍历重写全部 settlement 独立键；无归档机制 |

## 2. 实施项与验收

| 优先级 | 工作项 | 验收标准 | 状态 |
|---|---|---|---|
| P1 | 跨后端认领互斥锁 | `withClaimLock(lockName, fn)`：优先 Web Locks（`navigator.locks`，同源跨标签页互斥），不可用降级 localStorage TTL 自旋锁；IDB 与 legacy 分支**同一把锁**覆盖「检查 + 认领 + 镜像写入」；legacy 锁内 `_sync()` 重读独立键 | ✅ |
| P1 | legacy 持久化失败保护 | `_commitLegacy` 返回布尔：先写独立键（差分）→ 再写单键状态；任一步失败回滚本次新写独立键、置 `_mirrorDegraded`、返回 false；`_legacyBet/_legacyStake/_legacySlotBet/_legacySlotRefund/_legacySlotSettle/_legacySettle/_legacyRefund/_legacyAdjust/_legacyAdjustOnce/_legacySetTo` 失败即 `_legacyDiscard()` 并返回失败；`stake` 加降级门；IDB `bet/slotBet` 提交后若镜像降级立即退款 | ✅ |
| P2 | 中奖统计事件账本 | 单键 `slot_winledger = {won, maxwin, marks}` 一次 `setItem` 原子提交；`applyWinStats(amount, eventId)` 以 `bonusId#idx` / 注金交易 id 幂等；正常免费转「先写事件账本再清 pending」；恢复三分支统一走事件去重；`slot_won/slot_maxwin` 兼容镜像与账本启动对齐 | ✅ |
| P2 | `already` 枚举统一小写 | IDB `settle/refund` 与 legacy `_legacySettleResult` 的 `t.status/cur.status` 输出 `.toLowerCase()`（settled/refunded）；页面判定一致 | ✅ |
| P2 | legacy release 删独立键 | release 分支删除 `slot_settle_*` 独立键并清单键 `settlements` 残留 | ✅ |
| P2 | settlements 写入成本 | `_commitLegacy` 改**差分写**：仅写入内容变化的 settlement / pending 独立键，删除已移除键（`_ssSynced/_pendSynced`）；长期归档（独立幂等存储/压缩检查点）仍为后续专项，不裁剪幂等证据 | ✅（增量写入；归档留后续） |

## 3. 新增测试

- **FI-48（e2e）**：两个独立 CDP target（A=IDB，B 强制 `IdbStore.open` 失败→legacy）屏障后并发认领同一 `bonus|fbfi48#3` → **仅一个成功、另一 `claimed`**（实测：IDB `claimed` / legacy 成功）
- **FI-49a/b/c**：legacy 下 pending 独立键写失败 / `STATE_KEY` 写失败 → `bet` 返回 null、余额不变、`_mirrorDegraded`、无残留 pending 独立键
- **FI-51a/b/c**：legacy release 后独立键删除；另一标签页立即重新认领成功
- **FI-52**：legacy `settleTx` 重复结算返回 `already: "settled"`（小写，与 IDB/页面一致）
- **FI-50a/b（e2e）**：统计事件账本多阶段崩溃——(a) 账本已写+marks 命中+pending 未清 → 刷新不重复计（won=600）、paid 补齐；(b) 账本未写 → 恢复补计一次（700），再刷新不重复

## 4. 回归结果

| 套件 | 结果 |
|---|---|
| fault_injection | **100 通过 / 0 失败** |
| e2e_tabs | **28 通过 / 0 失败** |
| wallet_idb | 82 通过 / 0 失败 |
| core / baccarat / blackjack / fairness | 14 / 11 / 36 / 18 全通过 |
| 五页语法 / 五页加载 / dice 冒烟 | 全通过 |
| Python：协议 fuzz 4000 / strict | 全通过 |

## 5. 边界

- 仍为源码 + 浏览器端到端验证，**未连真实 H743 长稳**。
- 付费转中奖统计的崩溃窗口（结算成功→统计事件写入之间）事件账本无法完全消除（无 pending 恢复线索），本轮已把免费转链与恢复路径做到事件级幂等，付费转窗口记录为已知边界。
- settlements 长期容量与 `_standaloneSettlements()` 全量扫描未做归档改造；legacy 为降级路径，不承诺与 IDB 等价跨页原子性。
