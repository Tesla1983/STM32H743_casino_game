# 第十八轮审计评估与实施计划（基线 5430c63）

> 逐条核对：**5 项意见全部属实**（2 项 P1 + 3 项 P2）。本轮目标：补齐 legacy 事务回滚证据完整性、统一资金 API 成功/失败语义、把统计恢复从固定扫描改为持久化待处理队列、统计账本与 legacy 资金操作统一 fail-closed 互斥。

## 1. 真伪核对

| 审计项 | 判定 | 代码证据 |
|---|---|---|
| P1-1 legacy 回滚丢失 PENDING 独立键 / 删除未入 undo | 属实 | `_commitLegacy._rollback` 先恢复 undo 又无条件删除 `_newPend`；`_lsKeys(PKEY_P)` 清理用裸 `removeItem` 未走 `_del` |
| P1-2 `settle()`/`closeRound()` 隐藏持久化失败 | 属实 | `_legacySettle` 把结果对象压缩为余额；公开 `settle`/`closeRound` 只返回余额；IDB 路径同样压缩；页面据返回值直接推进局数/清存档 |
| P2-3 统计恢复固定扫描 50 条且按 id 排序 | 属实 | `listRecentSettled` 用 `openCursor(null,"prev")` 按主键 id 倒序而非 `closedAt`；启动恢复只取 50 条且无进度持久化 |
| P2-4 统计账本无 Web Locks 退化为无锁读改写 | 属实 | `applyWinStats` 锁不可用/异常时仍执行 `op()` |
| P2-5 legacy 普通资金操作仍用 localStorage 伪锁 | 属实 | `_acquireLock` 为读-写-读回，不具原子性；`slotBet`/`bet`/`settle`/`refund`/`transferCard` 等全部依赖 |

## 2. 实施项与验收

| 优先级 | 工作项 | 验收标准 | 状态 |
|---|---|---|---|
| P1 | `_commitLegacy` undo 完整回滚 | 删除 `_newPend` 无条件清理；PENDING 键清理统一走 `_del()`；回滚后逐键核对与提交前一致，不一致置降级；`_qSynced` 一并复位 | ✅ |
| P1 | 统一资金 API 结果契约 | 新增 `settleTx`（已有，补状态/保证字段）、`refundTx`、`closeRoundTx`、`adjustOnceTx` 返回 `{ok, already, balance, ...}`；旧数值接口在 `persist_failed`/`lock_failed` 时明确 reject；页面改用结果接口，仅在 `ok===true` 或 `already==="settled"` 才推进局数/清牌局快照 | ✅ |
| P2 | legacy 普通资金操作可靠互斥 | `_locked` 改用 Web Locks 共享锁 `casino_wallet_legacy`（exclusive）；无 Web Locks 直接拒绝（返回 undefined，调用方 fail-closed）；移除 localStorage 伪锁 | ✅ |
| P2 | 统计恢复持久化队列 | IDB 升级 v4 新增 `winEvents`（keyPath=id），`settle`/`slotSettle` 同事务写入；legacy 用独立键 `slot_winq_*` 并纳入 `_commitLegacy` 事务；钱包新增 `listWinEvents`/`ackWinEvent`；启动按队列补计，成功后 ack，失败保留重试；`listRecentSettled` 改为按 `closedAt` 倒序 | ✅ |
| P2 | 统计账本 fail-closed | 无 Web Locks 或锁请求异常时 `applyWinStats` 返回 false，不执行无锁读改写 | ✅ |
| P1 | 边界测试 | FI-60 已有 PENDING 键 + STATE_KEY 写失败 → 旧键保持；FI-61 删除 PENDING 键后提交失败 → 删除被撤销；FI-62 API reject/结果接口；FI-63 统计队列同事务写入/ack；e2e 统计积压 >50 条全量补计、无 Web Locks fail-closed、legacy 双页并发 | ✅ |

## 3. 新增/调整测试

- **FI-53 / FI-54 调整**：legacy 持久化失败时数值接口由「返回旧余额」改为 **reject**（`persist_failed` / `lock_failed`），与新契约一致。
- **FI-60**：已有 PENDING 独立键 + 本次提交会重写它 + `STATE_KEY` 写失败 → 重启后旧 PENDING 键内容逐字节一致，余额不变。
- **FI-61**：settle 会删除 PENDING 独立键 + `STATE_KEY` 写失败 → 删除被 undo 撤销，重启后旧 PENDING 键仍存在且交易仍为 PENDING；重试后正常结算并删除。
- **FI-62**：`settleTx`/`refundTx`/`closeRoundTx`/`adjustOnceTx` 成功返回完整结果字段；`settle`/`closeRound`/`refund`/`adjustOnce` 在持久化失败时 reject。
- **FI-63**：`settle`/`slotSettle` 成功同事务写 `winEvents`；`listWinEvents` 返回、`ackWinEvent` 后不再返回；legacy 后端同样落队列并随提交回滚。
- **e2e FI-64**：积压 60 条（>50）已结算注单 → slot 页启动全部补计（won 为总和）且队列清空；再刷新不重复。
- **e2e FI-65**：slot 页屏蔽 `navigator.locks` → `__applyWinStats` 返回 false，账本不被写。
- **e2e FI-66**：两个真实页面并发执行 legacy 资金操作（Web Locks 互斥）→ 余额与流水守恒。

## 4. 本地回归结果

| 套件 | 结果 |
|---|---|
| fault_injection | **114 通过 / 0 失败**（原 107 + 新增 FI-60/61/61b/62a/62b/63a/63b） |
| e2e_tabs | **37 通过 / 0 失败**（原 33 + 新增 FI-64a/64b/65/66） |
| wallet_idb | 82 通过 / 0 失败 |
| core / bj_engine / baccarat / fairness | 14 / 36 / 11 / 18 全通过 |
| 五页语法 / 五页加载 / dice 冒烟 | 全通过 |
| Python：py_compile / fw_protocol_sim 4000 / reseed_audit_test | 全通过 |

## 5. 边界

- 仍为源码 + 浏览器端到端验证，**未连真实 H743 长稳**。
- `winEvents` 队列由 slot 页消费并 ack；其它游戏若调用 `settle` 也会入队，仅在对应页面接入消费前会保留记录（长期归档仍为专项）。
- 统计账本仍在 localStorage（单键 + marks 增长），长期迁入 IDB 与归档检查点为后续专项。
