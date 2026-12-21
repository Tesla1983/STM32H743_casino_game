# 第二十一轮审计评估与实施计划（基线 b411830）

> 核对：**P1 旧交易对象绕过归档终态属实**；**P2 统计 marks 固定淘汰窗口属实**；**P2 冷表读取 getAll 属实**。本轮优先修复资金安全边界，并为统计幂等建立 IDB 永久精确回执；`settlements` 第四阶段归档与长期压力测试列为下一阶段。

## 1. 真伪核对与实施

| 审计项 | 判定 | 实施 | 状态 |
|---|---|---|---|
| P1 legacy `_lookup`/`_fresh` 查不到热 journal 时回退调用方旧对象，归档后旧 PENDING 可重复结算/退款 | 属实 | 新增 `_lookupAny(id)`：热 journal → PENDING 独立键 → 冷表归档；`_fresh(tx)` 只按 id 查权威存储，查不到返回 `null`（missing），绝不信任调用方对象；`_legacySettleResult`/`_legacyRefundResult` 字符串参数、`_legacySlotRefund`/`_legacySlotSettle`/`_legacyById` 统一走 `_lookupAny` | ✅ |
| P2 统计 marks 固定淘汰窗口（热 500 + 4×500），超 2500 后最老 ID 被删，重放会重复累计 | 属实 | IDB v6 新增 `winMarks` 永久精确回执表；`wallet.hasWinMark` / `putWinMark` / `putWinMarks`；`applyWinStats` 判重查热 marks → 压缩段 → IDB 回执，新事件成功落盘后写回执；`compactWinLedger` 只有确认回执已持久化到 IDB 才允许淘汰最老段，否则保留全部段（legacy/无 IDB 不丢精确证据） | ✅ |
| P2 `listArchivedLog` 使用 `getAll()` 整表加载后再 slice | 属实 | 改为 `openCursor(null, "prev")` 从末尾反向读取最近 limit 条再恢复升序，不整表加载 | ✅ |
| P2 `settlements` 第四阶段归档 / legacy 完整集合序列化 | 属实（下一阶段） | 本轮未改，避免在资金修复窗口内引入结算幂等回归；列入后续专项（热/冷表 + 归档检查点 + 查询契约） | 📋 后续 |
| P2 长期容量压力测试（1 万笔）与归档/压缩配额故障 | 部分已有 | 已有配额故障用例（FI-43b/49/75b/75c2）；1 万笔长压测试列入后续专项 | 📋 后续 |

## 2. 新增测试

- **FI-78a**：A 结算成功，B 持有旧 PENDING 对象；旧交易被挤出热表进入冷表后，B 再次 `settleTx`/`refundTx` 均返回 `already:"settled"`，余额保持 10501（无重复派彩/退款）。
- **FI-78b**：A 已退款并归档，B 旧 PENDING 对象重复 `refundTx`/`settleTx` 返回 `already:"refunded"`；完全未知的旧对象返回 `missing`；余额保持 10001。
- **FI-78c**：归档交易 `byId()` 返回冷表中的真实终态 `SETTLED`。
- **FI-77c（e2e）**：3000 个统计事件压缩后淘汰最老 500 条；重放被淘汰的 `ev0` 由 IDB 永久回执精确判重（won 保持 3000），压缩段/热表 id 同样幂等；新事件正常累计到 3005。
- **FI-77d（e2e）**：刷新后被淘汰的 `ev0` 仍由 IDB 回执判重（won 保持 3005）。

## 3. 回归结果

| 套件 | 结果 |
|---|---|
| fault_injection | **140 通过 / 0 失败** |
| e2e_tabs | **47 通过 / 0 失败** |
| wallet_idb | 82 通过 / 0 失败 |
| core / bj_engine / baccarat / fairness | 14 / 36 / 11 / 18 全通过 |
| 五页语法 / 五页加载 / dice 冒烟 | 全通过 |
| Python 自证 / fuzz 4000 | 全通过 |

## 4. 后续阶段

- `settlements` 第四阶段：热/冷归档表、归档检查点、旧结算重放查询契约；legacy 独立幂等键作为权威来源，减少完整集合反复序列化（禁止删除幂等证据）。
- 长期容量压力测试：1 万笔以上下注/结算/恢复/归档持续运行。
- 真实 H743 长稳 / 断电 / USB 掉线专项（仍未连真机）。
