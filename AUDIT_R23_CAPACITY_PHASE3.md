# 容量治理第三阶段：统计 marks 分段压缩（基线 378c40b）

> 按 `AUDIT_R20_IMPLEMENTATION_PLAN.md` §5 分层方案，完成「统计幂等标记分段压缩」：热 marks 有界、旧标记入紧凑段仍保持幂等、待处理队列中的 eventId 始终钉在热表。

## 1. 本阶段实施

| 工作项 | 实现 | 验收 |
|---|---|---|
| 热 marks 有界 | `slot_winledger.marks` 仅保留最近 `WIN_HOT_MAX=500` 条 + 待处理队列钉住的 id | FI-77a |
| 旧标记分段归档 | 超出热窗口的 marks 按 `WIN_SEG_SIZE=500` 写入紧凑段 `slot_winledger_seg_<n>`（只存 eventId 数组，不存金额），最多保留 `WIN_SEG_MAX=4` 段，最老段滚动淘汰 | FI-77a |
| 待处理队列 id 钉住 | 压缩前读取 `wallet.listWinEvents(0)`（IDB `winEvents` / legacy `slot_winq_*`）及免费转 `bonus.pending.idx` / `bonus.idx` 对应 eventId，这些 id 永不归档/淘汰 | FI-77a / FI-77b |
| 归档幂等查询 | `applyWinStats` 判重同时查热 marks 与压缩段（`_winMarkArchived`）；归档 id 重放返回 `true` 且不重复累计 | FI-77a / FI-77b |
| 压缩安全与并发 | `compactWinLedger()` 与统计写入共用 `casino_winledger` Web Locks 锁；无 Web Locks fail-closed；多键写入失败按备份回滚，不破坏原账本 | FI-77a |
| 自动触发 | 热 marks 超过 `WIN_HOT_MAX+50` 时异步触发压缩；启动消费队列后也做一次阈值压缩（失败忽略） | 代码路径 |
| 测试钩子 | 暴露 `window.__compactWinLedger(opts)`（支持覆盖阈值用于测试） | FI-77a |

## 2. 新增测试（e2e_tabs 45 通过 / 0 失败）

- **FI-77a**：701 条 marks（`pinEvt` 钉在队列 + 700 条历史）+ `compactWinLedger({hotMax:100, segSize:50, segMax:2})` → 热表 101（含 pinEvt）、2 段共 100 条、淘汰 500；`ev520`（归档段）与 `pinEvt` 重放均幂等（won 保持 777），新事件 `evNew77` 正常累计（won=802，marks=102）。
- **FI-77b**：刷新页面后压缩段仍参与幂等（`ev520` 不重复）；启动消费待处理队列 `pinEvt` 并 ack，won 保持 802、队列清空。

## 3. 回归结果

| 套件 | 结果 |
|---|---|
| fault_injection | **137 通过 / 0 失败** |
| e2e_tabs | **45 通过 / 0 失败** |
| wallet_idb | 82 通过 / 0 失败 |
| core / bj_engine / baccarat / fairness | 14 / 36 / 11 / 18 全通过 |
| 五页语法 / 五页加载 / dice 冒烟 | 全通过 |
| Python 自证 / fuzz 4000 | 全通过 |

## 4. 后续阶段（未做）

- `settlements` 幂等记录归档检查点 + 冷表查询（禁止直接删除）。
- 真实 H743 长稳 / 断电 / USB 掉线专项。
