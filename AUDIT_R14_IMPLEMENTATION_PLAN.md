# 第十四轮审计评估与实施计划（基线 0aba6a0）

> 逐条核对：**5 项意见全部属实**。本轮继续收敛「通用钱包接口 ↔ 降级镜像」的一致性与恢复统计口径，不新增功能。

## 1. 真伪核对

| 审计项 | 判定 | 代码证据 |
|---|---|---|
| 通用 `settle/refund/closeRound` 后 pending 镜像不清 | 属实 | `Store.settle`/`Store.refund` 成功结果仅 `{ok, balance}`；`closeRound` 无 `closedIds`；`_afterIdb` 只识别 `txnId/refundedIds` → 旧 PENDING 残留、降级后幽灵退款 |
| `epoch_stale` 后统计/显示仍用 `totalWin` | 属实 | `creditedWin` 缺失；`bonus.paid += totalWin` 仅在 `_so==="ok"` 分支，`statWon += totalWin`/`setWin(totalWin)` 无条件 |
| 恢复 `already settled` 直接信 `pending.win` | 属实 | `bonus.paid += pending.win`（可能含未成功认领的奖池金额） |
| R-6 未真正覆盖 already-settled | 属实 | 预置 `slotSettle(null,900,"fbe2e#5",{jpPay:0})` 无令牌（R13 后已 fail-closed），且未断言结果；`prepareReload` 本身已让页面先恢复过 |
| pending 被 `slice(-200)` 裁剪 | 属实 | `_mirrorFrom` 与 `_commitLegacy` 均截断；>200 在途交易会丢恢复证据 |
| settlements 长期容量 | 属实 | 增量已做，但单键仍随局数增长、写失败被吞 |

## 2. 实施项与验收

| 优先级 | 工作项 | 验收标准 | 状态 |
|---|---|---|---|
| P1 | 通用接口清除 pending 镜像 | `Store.settle/refund` 带 `txnId`；`closeRound` 带**真正关闭的** `closedIds`（`targets.map`）；`_afterIdb` 统一移除 | ✅ |
| P2 | 实际入账金额统一（`creditedWin`） | 完整成功 `= totalWin`；奖池被拒只结普通奖金 `= normalWin`；已结算取权威 `settlement.total`；`bonus.paid / statWon / statMaxWin / setWin` 全部用 `creditedWin` | ✅ |
| P2 | 恢复统计以权威为准 | 恢复 `settled` 分支读 `roundSettlement(bonusId#idx)`（新增 `getRoundSettlement` + `Wallet.roundSettlement`）；恢复 `_pr.settled` 与 `_r2` 重试成功路径同样按实际金额累计 | ✅ |
| P2 | 修正 R-6 | 预置**真实认领 + 持令牌结算**并断言 `r.ok===true`；刷新后断言余额不变、`paid=900`、`idx=6`、`pending=null` | ✅ |
| P2 | PENDING 不裁剪 | 去掉两处 `slice(-200)`；>200 条在途交易全部保留并可在降级 recover 全额退回 | ✅ |
| P2 | settlements 容量行为 | 写失败不再静默：`_mirrorSettlementsToState` 返回布尔并累计 `_settleMirrorFail` + 告警；长期归档方案列为后续专项（不删除幂等键） | ✅（部分：行为可观测；长期存储治理留后续） |

## 3. 新增/修正测试

- **FI-40a/b/c/d**：`bet→settle` / `bet→refund` / `closeRound` 后单键 `pending` 清零；强制 IDB 失败后 legacy `recover` 无幽灵退款（余额 10800 不变）
- **FI-42a/b**：205 条 PENDING 全量保留；降级 `recover` 全部退回（余额恢复 1000）
- **FI-43a/b**：300 次增量镜像键完整；`Storage.setItem` 抛配额异常时返回 `false` + 计数 + 不抛异常
- **R-6pre / R-6（e2e）**：真实认领 + 持令牌入账（`ok:true`）后刷新，命中 `already-settled`，余额不重复、`paid` 补齐、`idx` 推进
- **FI-41a/b（e2e）**：免费转 `pending{win:1500,jp:1000,epoch:旧}` → 奖池 `epoch_stale` 被拒 → 只结算普通奖金 500；`bonus.paid=500`（非 1500）；再刷新不重复累计

## 4. 回归结果

| 套件 | 结果 |
|---|---|
| fault_injection | **84 通过 / 0 失败** |
| e2e_tabs | **22 通过 / 0 失败** |
| wallet_idb | 82 通过 / 0 失败 |
| core / baccarat / blackjack / fairness | 14 / 11 / 36 / 18 全通过 |
| 五页语法 / 五页加载 / dice 冒烟 | 全通过 |
| Python：协议 fuzz 4000 / strict | 全通过 |

## 5. 边界

- 仍为源码 + 浏览器端到端验证，**未连真实 H743 长稳**。
- settlements 长期容量治理（独立幂等存储 / 压缩归档 / 检查点）未在本轮实现——幂等键不可直接裁剪，否则重开重放窗口；当前已做到增量写入 + 写失败可观测，后续按专项设计。
