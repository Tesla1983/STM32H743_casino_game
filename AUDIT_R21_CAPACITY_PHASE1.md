# 容量治理第一阶段：PENDING / 未确认统计事件保护（基线 11f8f99）

> 按 `AUDIT_R20_IMPLEMENTATION_PLAN.md` §5 分层方案，先完成「活跃证据层」：当前 PENDING 交易与未 ack 统计事件必须完整保留、任何容量路径不得裁剪或误删。

## 1. 本阶段实施

| 工作项 | 实现 | 验收 |
|---|---|---|
| legacy 流水容量分层 | 新增 `_trimJournal(journal, JCAP)`：保留**全部 PENDING** + 最近 JCAP 条已终结流水，顺序不变；`STATE_KEY` 的 `journal` 与 `pending` 均按此裁剪（不再 `slice(-JCAP)` 把前部 PENDING 挤出 journal） | FI-75a / FI-75a2 |
| 快照重建 PENDING 独立键抗配额失败 | `_mirrorFrom` 全量快照分支改为「先写新 PENDING 键，全部成功后才清理旧键」；写入失败保留旧证据并置 `_mirrorDegraded` | FI-75b |
| 未确认统计事件去重存储 | legacy 未确认 `winEvents` 只存独立键 `slot_winq_*`，不再重复塞进 `STATE_KEY` 单键 JSON；`_legacyEnsure` 仍兼容读取旧档单键 `winEvents` | FI-75c |
| 删除差分健壮性 | `_commitLegacy` 清理 settlement / 队列独立键改为扫描实际存储键（不依赖可能被失败回滚清空的内存差分缓存），避免失败后重试时旧键“复活”或删不掉 | FI-75c2 |
| IDB 未确认事件不裁剪 | `winEvents` 仅由 `ackWinEvent` 精确删除，无数量上限裁剪；`listWinEvents` 全量返回 | FI-75d |

## 2. 新增测试

- **FI-75a**：legacy 260 条已终结流水 + 2 笔位于队列前部的 PENDING → 提交后 `state.journal` 含 2 笔 PENDING + 200 条历史、`pending` 数组 2 条、独立键 2 个。
- **FI-75a2**：重载后 2 笔 PENDING 全部恢复退款（余额 10400），PENDING 键清空。
- **FI-75b**：快照重建 PENDING 键时 `setItem` 配额失败 → 旧 PENDING 键保留、不产生半截新键、标记降级。
- **FI-75c / FI-75c2**：30 条未确认事件仅存独立键且不进单键状态；ack 提交失败保留队列项（30），成功后精确移除（29）。
- **FI-75d**：IDB 25 条未确认事件完整保留，ack 一条后剩 24 条。

## 3. 回归结果

| 套件 | 结果 |
|---|---|
| fault_injection | **132 通过 / 0 失败** |
| e2e_tabs | **43 通过 / 0 失败** |
| wallet_idb | 82 通过 / 0 失败 |
| core / bj_engine / baccarat / fairness | 14 / 36 / 11 / 18 全通过 |
| 五页语法 / 五页加载 / dice 冒烟 | 全通过 |
| Python 自证 / fuzz 4000 | 全通过 |

## 4. 后续阶段（未做，保持边界）

- **历史已结算流水**：IDB `log` / `txns` 与 legacy journal 的归档冷表。
- **settlements 幂等记录**：设计「归档检查点 + 冷表查询」后再迁移，禁止直接删除。
- **`slot_winledger.marks`**：在保证与待处理队列一致的前提下分段压缩。
- **硬件长稳 / 断电 / USB 掉线**：仍为后续专项，未连真实 H743。
