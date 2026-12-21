# 第十五轮审计评估与实施计划（基线 7455ad9）

> 逐条核对：**5 项意见全部属实**。本轮聚焦跨后端/跨标签页的一致性与镜像存储结构，不新增功能。

## 1. 真伪核对

| 审计项 | 判定 | 代码证据 |
|---|---|---|
| 混合 IDB/legacy 后端免费转认领双重所有权 | 属实 | `Wallet.claimBonusSpin` IDB 分支直接返回 `Store.claimBonusSpin`，不写 legacy 镜像；legacy 分支只查 `st.settlements[key]` → 两后端互不知情 |
| settlements 增量镜像非跨页安全 | 属实 | `_mirrorSettlementsToState` 读整个单键 settlements → 合并 → 整个写回；并发读改写会互相覆盖丢条目 |
| 普通下注兜底无法确认入账成功 | 属实 | `settleById` 返回余额数字；页面 `creditedWin = normalWin` 无条件赋值 |
| 恢复补 `bonus.paid` 但未补全局统计 | 属实 | recovery 分支只累加 `bonus.paid`，`statWon/statMaxWin/slot_won/slot_maxwin` 未更新且无去重标记 |
| 配额失败仅计数、PENDING/settlements 仍塞单键 | 属实 | `_mirrorDegraded` 无；`_commitLegacy`/`_mirrorFrom` 多处吞异常；pending 数组全在 STATE_KEY JSON 内 |

## 2. 实施项与验收

| 优先级 | 工作项 | 验收标准 | 状态 |
|---|---|---|---|
| P1 | 混合后端认领互斥 | IDB 认领记录镜像到独立键 `slot_settle_*`；IDB 认领前先检独立键中他页活跃认领/done；`finishBonusSpin` 的 done/release 同步独立键（release 同时清单键记录）；legacy 认领经 `_legacyEnsure` 合并独立键可见 IDB 认领 | ✅ |
| P1 | settlements 独立键 | 每条幂等记录独立持久化 `slot_settle_<encodeURIComponent(key)>`，单键状态合并为兼容尽力而为；`_legacyEnsure` 以独立键覆盖单键；`_commitLegacy` 同步独立键 | ✅ |
| P2 | `settleTx` 结果接口 | `Wallet.settleTx(tx,payout)` 返回 `{ok, already, balance, txnId}`（IDB + legacy `_legacySettleResult`）；页面普通奖金兜底仅在 `ok===true` 或 `already==="settled"` 时记 `creditedWin` | ✅ |
| P2 | 恢复补全局统计（去重一次） | 新增 `applyWinStats()` 统一入口；`bonus.statSettledIdx` 标记已计入的转序号；正常路径与 3 个恢复分支（already-settled / 首轮结算 / epoch_stale 重试）均按权威金额补一次 | ✅ |
| P2 | 独立持久化 + 配额保护 | PENDING 每条独立键 `slot_pend_<id>`（up/remove 同步；快照全量重建）；pending 独立键写失败 → `_mirrorDegraded`，`bet`/`slotBet` 拒绝开启新资金操作；settlements 独立键写失败计数告警 | ✅ |

## 3. 新增测试

- **FI-44a/b**：IDB 认领镜像到独立键；B 页面强制降级 legacy（不同 tabId）认领同序号 → `claimed` 拒绝（无双所有权）
- **FI-45a/b**：两个 roundKey 结算后把单键 settlements 抹空（模拟并发覆盖丢失）→ 降级后独立键仍恢复两条；重放 no-op 余额 50300 不变
- **FI-47a~d**：`settleTx` missing → `ok:false`；成功 → `ok:true + balance 50500 + txnId`；pending 独立键配额异常 → `_mirrorDegraded`；随后 `bet` 返回 null（拒绝新资金操作）
- **FI-46a/b（e2e）**：账本已结算 600、统计未写入 → 刷新后 `bonus.paid=600`、`slot_won=600`、`slot_maxwin=600`；再刷新仍 600（不重复计）
- 端到端 `navWait` 辅助：等待导航路径生效后再求值（消除固定 sleep 的上下文串扰）；FI-46 显式 `slot_seed_done=1` 规避一次性 `wallet_seed.json` 旧统计污染

## 4. 回归结果

| 套件 | 结果 |
|---|---|
| fault_injection | **92 通过 / 0 失败** |
| e2e_tabs | **25 通过 / 0 失败** |
| wallet_idb | 82 通过 / 0 失败 |
| core / baccarat / blackjack / fairness | 14 / 11 / 36 / 18 全通过 |
| 五页语法 / 五页加载 / dice 冒烟 | 全通过 |
| Python：协议 fuzz 4000 / strict | 全通过 |

## 5. 边界

- 仍为源码 + 浏览器端到端验证，**未连真实 H743 长稳**。
- legacy 后端为降级路径，不承诺与 IDB 事务等价的跨页原子性；独立键把「并发覆盖丢条目」风险收敛为「单键兼容镜像可能滞后」，权威恢复来源是独立键。
- 真双标签页不同后端的并发认领在测试中为顺序模拟（先 IDB 认领再 legacy 尝试），跨进程真并发仍受浏览器存储实现约束。
