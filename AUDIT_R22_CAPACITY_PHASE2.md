# 容量治理第二阶段：历史已结算流水归档冷表（基线 b21f96c）

> 按 `AUDIT_R20_IMPLEMENTATION_PLAN.md` §5 分层方案，完成「历史已结算流水」冷表归档；PENDING 与未确认统计事件保持永不归档。

## 1. 本阶段实施

| 工作项 | 实现 | 验收 |
|---|---|---|
| IDB v5 冷表 | 新增 `logArchive`（autoIncrement）与 `txnsArchive`（keyPath=id）；`clearAll` 同步清理 | FI-76b |
| IDB 归档维护 | `Store.archiveHistory(opts)` 单事务：`log` 只保留最近 `logKeep`（默认 200）条，其余迁入 `logArchive`；终态交易（SETTLED/REFUNDED）`closedAt/t < txnBefore`（默认 7 天前）迁入 `txnsArchive`；**PENDING 永不归档** | FI-76b |
| IDB 归档后幂等回退 | `getTxn` 热表未命中回退 `txnsArchive`；`settle`/`refund`/`closeRound`/`slotRefund`/`slotSettle` 热表未命中查冷表，返回原终态（`already: settled/refunded`）而非 `missing` | FI-76b2 |
| IDB 自动维护 | `_afterIdb` 每 100 次写操作异步触发一次默认归档维护（不阻塞当前操作、失败忽略） | FI-76b |
| legacy 冷表 | 每次提交裁出的已终结历史流水（超过 `JCAP=200` 的部分）在提交成功后写入独立冷表键 `slot_wallet_cold`（有界滚动 500 条）；PENDING 永不进冷表；冷表写失败不阻断资金提交 | FI-76a / FI-76a2 |
| 钱包统一接口 | 新增 `archiveHistory(opts)`、`listArchivedLog(limit)`、`getArchivedTxn(id)`；`blocked` 状态 fail-closed | FI-76a/b |

## 2. 新增测试

- **FI-76a**：legacy 260 条已终结流水 + 1 笔 PENDING → 提交后裁出的 60 条进入冷表（`s76-0..s76-59`），PENDING 不在冷表且仍在热状态。
- **FI-76a2**：legacy `getArchivedTxn("s76-0")` 返回 SETTLED 归档记录。
- **FI-76b**：IDB 205 笔已结算 + 1 笔 PENDING → 冷表 212 条 log、热表 200 条 log；终态交易全部迁出，热表仅剩 1 条 PENDING。
- **FI-76b2**：归档交易 `byId` 可查（冷表回退）；重复 `settleTx`/`refundTx`/`closeRoundTx` 返回 `already:"settled"` 而非 `missing`。
- **FI-76b3**：归档后 PENDING 仍可正常退款；205 条未确认统计事件完整保留。

## 3. 回归结果

| 套件 | 结果 |
|---|---|
| fault_injection | **137 通过 / 0 失败** |
| e2e_tabs | **43 通过 / 0 失败** |
| wallet_idb | 82 通过 / 0 失败 |
| core / bj_engine / baccarat / fairness | 14 / 36 / 11 / 18 全通过 |
| 五页语法 / 五页加载 / dice 冒烟 | 全通过 |
| Python 自证 / fuzz 4000 | 全通过 |

## 4. 后续阶段（未做）

- `settlements` 幂等记录归档检查点 + 冷表查询（禁止直接删除）。
- `slot_winledger.marks` 与待处理队列一致后的分段压缩。
- 真实 H743 长稳 / 断电 / USB 掉线专项。
