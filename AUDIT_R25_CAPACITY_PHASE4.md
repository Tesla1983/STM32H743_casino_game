# 容量治理第四阶段：settlements 归档与旧结算重放查询（R25）

基线：`a150a21`。本阶段延续分层容量方案，处理 `settlements` 幂等记录的热/冷分层、legacy 全量序列化，
以及归档后旧结算重放仍能识别终态。**所有结算幂等证据只迁移、不删除。**

## 1. 实现内容

| 层 | 实现 |
|---|---|
| IDB v7 冷表 | 新增 `settlementsArchive`（out-of-line key，与热表同 key 语义），`clearAll` 同步清理 |
| IDB 归档维护 | `archiveHistory(opts)` 新增 `settleBefore` / `settleRetainMs`（缺省与 `txnBefore` 同口径）；`t < settleBefore` 的 settlements 迁入 `settlementsArchive`，返回 `settlementsArchived` |
| IDB 归档后幂等 | `closeRound` / `adjustOnce` / `slotSettle`（含免费转认领校验）/ `claimBonusSpin` / `finishBonusSpin` / `getRoundSettlement` 全部热表未命中回退冷表，归档后重放返回 `already:"settled"` / `claimed` 而不是重新入账 |
| IDB 游标分页 | `listArchivedSettlements(limit)` 使用反向游标读取最近 N 条后恢复升序，不整表 `getAll` |
| legacy 热表有界 | 新增 `_settleHotSplit`：单键 `STATE_KEY.settlements` 与热独立键 `slot_settle_*` 只保留最近 200 条（活动中的免费转认领固定保留）；超出部分迁入归档独立键 `slot_arcsettle_*`，从热键移除 |
| legacy 幂等查询 | 新增 `_settleGet(skey)`：热表 → 热独立键 → 归档独立键；`closeRoundTx` / `adjustOnceTx` / `slotSettle` / `roundSettlement` / `claimBonusSpin` / `finishBonusSpin` 全部走权威查询；免费转 release 同时清理热键与归档键 |
| legacy 镜像有界 | `_mirrorSettlementsToState` 合并进 `STATE_KEY` 时同样只保留热窗口，避免全量 settlements 反复序列化 |
| 统一查询接口 | 新增 `wallet.settlementByKey(skey)`、`wallet.listArchivedSettlements(limit)`；`blocked` 状态 fail-closed |

## 2. 新增测试（fault_injection 142 / 0）

- **FI-79a**：IDB 205 次 `adjustOnce` + 一次 `closeRound` → 归档 206 条、热表清空；`listArchivedSettlements(50)` 分页正确；`roundSettlement` / `settlementByKey` 可查归档记录；重放 `adjustOnceTx` 与 `closeRoundTx` 返回 `already:"settled"`，余额保持 10255。
- **FI-79b**：legacy 205 次 `adjustOnce` → `STATE_KEY.settlements` 200 条、热键 200、归档键 5；归档分页与查询可用；重放旧 `adjustOnceTx` 返回 `already:"settled"`，余额保持 10205。
- **FI-43a** 调整为验证新契约：单键热表有界 200，独立键仍完整保留 300 条。

## 3. 回归

- fault_injection 142 / 0，e2e_tabs 47 / 0
- wallet_idb 82；core / bj_engine / baccarat / fairness：14 / 36 / 11 / 18
- 五页语法、五页加载、dice 冒烟、Python 自证与协议 fuzz 4000 全通过

## 4. 边界

- 归档冷表仍会随局数增长（IDB `settlementsArchive` / legacy `slot_arcsettle_*`），本阶段只保证热表有界、幂等证据不丢；冷表导出/压缩/生命周期为后续专项。
- 仍未连真实 H743 做长稳 / 断电 / USB 掉线测试。
