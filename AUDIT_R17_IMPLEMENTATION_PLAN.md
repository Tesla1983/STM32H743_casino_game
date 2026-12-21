# 第十七轮审计评估与实施计划（基线 a16ebe6）

> 逐条核对：**6 项意见全部属实**（3 项 P1 + 2 项 P2 + 容量专项）。本轮核心目标：让 legacy 每种资金操作都满足「成功=已持久化，失败=不留虚假完成证据」。

## 1. 真伪核对

| 审计项 | 判定 | 代码证据 |
|---|---|---|
| P1-A legacy 提交失败留下已生效 settlement 幂等键 | 属实 | `_commitLegacy` 失败仅回滚 `_newPend`；settlement 独立键与 `_ssSynced` 未回滚 → adjustOnce 重试被当已结算，余额未增 |
| P1-B localStorage fallback 锁非严格互斥 | 属实 | `withClaimLock` 无 Web Locks 时「写 token→读回」非原子，5s 无续租；IDB 认领镜像写失败未检查仍返回 ok |
| P1-C 失败保护未覆盖全部 legacy 操作 | 属实 | `_legacyCloseRound`/`_legacyTransferCard`/`setJackpot`/`ensureJackpot`/`_legacyRecover` 未检查 commit；IDB `stake` 无降级退款 |
| P2-A 统计事件账本写失败被吞 + 跨页覆盖 | 属实 | `applyWinStats` 同步单键读改写、catch 吞异常仍返回；两页并发会丢事件 |
| P2-B 付费下注统计崩溃窗口 | 属实 | 无 pending 线索；启动无已结算扫描 |
| 容量专项 | 属实 | marks/settlements 无归档（列为后续专项） |

## 2. 实施项与验收

| 优先级 | 工作项 | 验收标准 | 状态 |
|---|---|---|---|
| P1 | legacy 事务式提交回滚 | `_commitLegacy` 记录 undo（每个 settlement/pending 键原值），任一步失败按**逆序**恢复全部键；失败清 `_ssSynced/_pendSynced`（下次重算差分）；成功后才写差分缓存与兼容镜像 | ✅ |
| P1 | 认领锁 fail-closed | `withClaimLock` 仅认可 Web Locks；不可用直接 `lock_failed`（删除伪锁 fallback）；IDB 认领镜像写失败 → `finishBonusSpin release` 释放 IDB 认领并返回 `mirror_failed` | ✅ |
| P1 | 全量资金 API 失败语义 | `_legacyCloseRound`（失败返回持久化余额）、`_legacyTransferCard`（`ok:false, persist_failed`）、`setJackpot`/`ensureJackpot`（失败 reject）、`_legacyRecover`（降级中断不计恢复数）；IDB `stake` 镜像降级立即退款 | ✅ |
| P2 | 统计事件账本跨页安全 + 失败传播 | `applyWinStats` 改 async：`navigator.locks("casino_winledger")` 串行 + 锁内**重读合并**；写失败回滚内存并返回 false；正常免费转/恢复三分支持：统计未成功则保留 pending、不累计 paid、不推进序号 | ✅ |
| P2 | 付费下注统计崩溃恢复 | `Store.listRecentSettled` + `Wallet.recentSettled`；启动恢复尾部扫描最近已结算注单（无 bonus 也运行），按 `eventId=注金交易 id` 幂等补计 | ✅ |

## 3. 新增测试

- **FI-53a/b**：legacy `adjustOnce` 在 settlement 独立键已写、STATE_KEY 写失败 → 独立键回滚、余额 10000；恢复后重试同键真正入账一次（10500）
- **FI-54a/b**：legacy `closeRound` 失败返回持久化余额 9900（非 10200）且无 settlement；`transferCard` 返回 `ok:false/persist_failed`；`setJackpot` reject
- **FI-55**：无 Web Locks（shim 掉 `navigator.locks`）→ 认领 `lock_failed`，不写任何认领记录
- **FI-56**：IDB 认领镜像写失败 → `mirror_failed` 且 IDB 认领已释放，恢复后可重新认领
- **FI-57（e2e）**：两个真实页面并发 `__applyWinStats` → won=230（100+50+80）、marks 含两个事件，不丢事件
- **FI-58a/b（e2e）**：统计账本写入失败（block `slot_winledger`）→ pending 保留、`paid=0`、`won=0`；解除后刷新补计 500 一次
- **FI-59a/b（e2e）**：付费注单已结算、统计未写 → 启动扫描补计 1500 一次；再刷新不重复
- **FI-59a（fault）**：`recentSettled` 返回已结算注单 id/amount

## 4. 回归结果

| 套件 | 结果 |
|---|---|
| fault_injection | **107 通过 / 0 失败** |
| e2e_tabs | **33 通过 / 0 失败** |
| wallet_idb | 82 通过 / 0 失败 |
| core / baccarat / blackjack / fairness | 14 / 11 / 36 / 18 全通过 |
| 五页语法 / 五页加载 / dice 冒烟 | 全通过 |
| Python：协议 fuzz 4000 / strict | 全通过 |

## 5. 边界

- 仍为源码 + 浏览器端到端验证，**未连真实 H743 长稳**。
- 无 Web Locks 的环境（极旧浏览器）免费转不可认领（fail-closed 设计取舍）。
- 统计事件账本仍在 localStorage（单键 + marks 增长）；长期迁入 IDB 事务与归档检查点、settlements 历史归档为后续专项（不裁剪幂等证据）。
