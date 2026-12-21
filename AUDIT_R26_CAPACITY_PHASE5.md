# 容量治理第五阶段：冷表容量上限与幂等封存指纹（R26）

基线：`ffebe0f`。前四阶段已把热表（单键状态 / 热独立键 / winMarks）收进有界窗口，但归档冷表
（IDB `logArchive` / `txnsArchive` / `settlementsArchive`，legacy `slot_wallet_cold` / `slot_arcsettle_*`）
仍随局数无限增长。本阶段给冷表也加上容量上限：**不直接丢弃幂等证据——超限的最老记录压成
128-bit 确定性指纹（只保留判定终态所需的最少字段），查询走「热表 → 冷表 → 封存指纹」三级回退。**

## 1. 实现内容

| 层 | 实现 |
|---|---|
| IDB v8 | 新增 `settlementSeals`（哈希 → `{t,total,type,done}`）、`txnSeals`（哈希 → `{status,game,amount,t}`）两个封存指纹表；`onupgradeneeded` 增量建表，`clearAll` 同步清理 |
| IDB 冷表上限 | `LOG_ARCHIVE_CAP=2000`、`TXN_ARCHIVE_CAP=2000`、`SETTLE_ARCHIVE_CAP=1000`（`archiveHistory(opts)` 可用 `logArchiveCap` / `txnArchiveCap` / `settleArchiveCap` 覆盖）；`logArchive` 超限删最老（流水非幂等证据），`txnsArchive` / `settlementsArchive` 超限把最老记录压成封存指纹后删除整条记录 |
| IDB 三级查询 | 新增 `settleGet(hot, arch, seals, key, cb)` 与 `txnGet(hot, arch, seals, id, expectedGame, cb)`：热表 → 归档冷表 → 封存指纹；`settle` / `refund` / `closeRound` / `slotRefund` / `slotSettle` / `adjustOnce` / `finishBonusSpin` / `claimBonusSpin` / `getTxn` / `getArchivedTxn` / `getRoundSettlement` / `getSettlement` 全部接入，封存后重放仍返回 `already:"settled"` / 终态而非 `missing`；活动中的免费转认领不归档 |
| IDB 维护与观测 | `archiveHistory` 返回 `{logArchived,txnsArchived,settlementsArchived,logEvicted,txnsEvicted,settlementsSealed,txnsSealed}`；新增 `Store.archiveStats()` / `wallet.archiveStats()` 用游标 `count()` 观测五张冷/封存表，不整表加载 |
| legacy 冷流水上限 | `slot_wallet_cold` 保持 `COLD_CAP=500`；每次提交后裁掉的终态流水入冷表，冷表超限时把最老条目压成交易封存指纹（`slot_txnseal_<n>` 分块，默认 300 条/块），不因容量治理丢失幂等 |
| legacy 结算归档上限 | `slot_arcsettle_*` 归档键上限 `SETTLE_ARCHIVE_CAP=300`；提交事务内超限时最老归档记录压成封存指纹（`slot_settleseal_<n>` 分块），删除整条归档键与原记录；封存写入/删除均纳入 undo 日志，配额失败整笔回滚 |
| legacy 三级查询 | `_settleGet` 热表 → 热独立键 → 归档键 → 封存块；`_lookupAny` / `getArchivedTxn` 热 journal → PENDING 独立键 → 冷表 → 交易封存块；`archiveHistory(opts)` 支持 `coldCap` / `settleArchiveCap` / `sealChunkMax` / `txnSealChunkMax` 临时覆盖并在结束后复位 |
| 状态大小写 | 封存指纹中的交易状态统一存大写（`SETTLED`/`REFUNDED`），与冷表记录及页面判定一致 |
| legacy 提交顺序（回归修复） | 修复 CI 暴露的 FI-66 并发偶发（10 笔下注只扣 9 笔）：`_commitLegacy` 改为**先写单键状态、再写 PENDING/settlement/统计独立键**（状态本身已含完整 `journal`/`pending`/热结算，任何跨进程部分可见组合都自洽），避免另一标签页看到「新 PENDING 独立键 + 旧状态（余额未扣）」；同时 `_legacyEnsure` 合并快照缺失的独立 PENDING 时，若余额恰等于该笔 `before` 则按 `before→after` 对齐补扣（覆盖跨页部分可见/崩溃窗口） |

## 2. 新增测试（fault_injection 147 / 0）

- **FI-80a**：IDB 10 笔交易 + 一次 `archiveHistory({logKeep:4,logArchiveCap:5,txnArchiveCap:4})` → 归档 10 笔交易、挤出 6 条压成 `txnSeals`、`logArchive` 保留 5 条且 `logEvicted=12`；最老交易 `getTxn`/`byId`/`getArchivedTxn` 均返回 `sealed:true,status:"SETTLED"`；重放 `settleTx`/`refundTx` 返回 `already:"settled"`，余额不变。
- **FI-80b**：IDB 12 条结算归档、`settleArchiveCap=3` → 归档保留 3 条、封存 9 条；热表清空；`roundSettlement`/`settlementByKey` 对封存键返回 `sealed:true`；重放 `adjustOnceTx`/`closeRoundTx` 均 no-op，余额保持 10012。
- **FI-80c**：legacy 真实结算交易经两轮裁剪进入冷表，再以 `coldCap=5,txnSealChunkMax=50` 触发挤出 → 冷表保留 5 条、`sealed=316`、`slot_txnseal_*` 分块 7 个；封存交易 `byId`/`getArchivedTxn` 返回 `sealed:true,status:"SETTLED"`；重放 `settleTx`/`refundTx` 均 `already:"settled"`；覆盖项提交后复位。
- **FI-80d**：legacy 210 次结算后以 `settleArchiveCap=4,sealChunkMax=2` 维护 → 归档键保留 4 条、封存 6 条、`slot_settleseal_*` 分块 3 个；封存结算重放 `adjustOnceTx`/`closeRoundTx` 均 no-op；再次普通 `archiveHistory({})` 上限复位且统计不变。
- **FI-80e**：legacy 单键状态 `credits=10000`、无 PENDING，但存在独立 PENDING 键（`before=10000,after=9900`）→ 启动合并后余额对齐为 9900，再下注 100 → 状态余额 9800、2 笔 PENDING 金额链一致（`10000→9900→9800`）。


## 3. 回归

- fault_injection 147 / 0；e2e_tabs 47 / 0（FI-66 等待跨进程存储收敛并校验金额链）；wallet_idb 82 / 0；dice 7 / 0；pages_load 五页全过
- core / bj_engine / baccarat / fairness：14 / 36 / 11 / 18
- 五页 JS 语法检查、Python 自证与固件协议 fuzz 由 CI 复核

## 4. 边界

- 封存指纹表（`settlementSeals` / `txnSeals` / `slot_settleseal_*` / `slot_txnseal_*`）按设计永久保留，
  体积随历史局数缓慢增长（每条约百字节），不做淘汰；如需导出/迁移/离线审计仍为后续专项。
- legacy 结算封存写入在资金提交事务内完成（先删归档键后写封存块），配额不足时整笔资金提交失败并回滚，
  保证不出现「账已落、幂等证据丢失」。
- 尚未在本轮做 1 万笔以上长期容量压力测试与 localStorage 配额故障专项；仍未连真实 H743 做长稳 / 断电 / USB 掉线测试。
