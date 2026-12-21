# 第十九轮审计评估与实施计划（基线 f6e6582）

> 逐条核对：**6 项意见全部属实**（3 项 P1 + 3 项 P2）。本轮目标：把 IDB 与 legacy 两套后端的资金 API 失败语义彻底统一，修复老虎机「下注失败仍旋转 / 退款失败当成功」的资金闭环缺口，并收口统计队列范围与 v3→v4 升级回填。

## 1. 真伪核对

| 审计项 | 判定 | 代码证据 |
|---|---|---|
| P1-1 legacy `slotBet()` 失败对象为真值 → 页面继续旋转 | 属实 | `_legacySlotBet` 余额不足/持久化失败返回 `{ok:false}`；公共 legacy 分支只判 `r === undefined`；页面只判 `if (!_bt)`，随后 `spinTx=undefined` 进入无流水本地加钱分支 |
| P1-2 legacy `slotRefund()` 失败对象为真值 | 属实 | IDB 分支 `r.ok ? r : null`，legacy 分支未归一；页面 `if (_rf)` 把失败当退款完成，跳过兜底 |
| P1-3 `adjust()`/`setTo()` 隐藏持久化/锁失败 | 属实 | `_legacyAdjust`/`_legacySetTo` 失败返回旧余额；`_locked` 失败也返回余额；页面据此继续清空牌局/统计；`recover()` 锁失败返回 0 |
| P2-4 legacy `ensureJackpot()` 未加锁未重读 | 属实 | 直接 `_legacyEnsure()` 后 `_commitLegacy()`，旧页缓存的 `_st` 会整体覆盖另一页刚提交的下注 |
| P2-5 `winEvents` 积累无消费者的其它游戏事件 | 属实 | IDB `settle`/`slotSettle` 与 legacy `_legacySettleResult`/`_legacySlotSettle` 对所有游戏正派彩入队，仅 slot 页消费 |
| P2-6 v3→v4 未回填历史已结算注单 | 属实 | `onupgradeneeded` 仅建 `winEvents` 表，未扫描旧 `txns`；新恢复路径已不再以 `recentSettled` 为主 |

## 2. 实施项与验收

| 优先级 | 工作项 | 验收标准 | 状态 |
|---|---|---|---|
| P1 | `slotBet()` 双后端统一契约 | 成功 `{ok:true,txn,...}`；余额不足/持久化失败/锁失败一律 `null`；页面校验 `ok===true && txn.id` 才继续旋转 | ✅ |
| P1 | `slotRefund()` 双后端统一契约 | 仅 `ok===true` 返回对象，失败返回 `null`；页面失败进入兜底且兜底失败不虚回滚视图 | ✅ |
| P1 | `adjustTx()`/`setToTx()`/`recoverTx()` | 结果对象 `{ok,already,balance,...}`；旧数值接口在 `persist_failed`/`lock_failed` 时 reject；页面 `setTo` 改结果接口，未确认成功不清牌局/统计 | ✅ |
| P2 | `ensureJackpot()` legacy 加锁重读 | legacy 走 `_locked` + `_sync()`，锁内检查缺失才 seed；失败 reject | ✅ |
| P2 | 统计队列限定 slot | IDB/legacy 仅 `game==="slot"` 正派彩写 `winEvents`/`slot_winq_*`；其它游戏不产生永久积压 | ✅ |
| P2 | v3→v4 历史回填 | 升级时扫描旧 `txns`，将 `game==="slot" && status==="SETTLED" && payout>0` 补入 `winEvents`；事件账本按交易 id 幂等去重 | ✅ |
| P1 | 边界测试 | FI-67/68/69/70/71/72 覆盖钱包契约、页面守卫、并发初始化、队列范围、升级回填 | ✅ |

## 3. 新增/调整测试

- **FI-67a/b**：legacy 余额不足 / `STATE_KEY` 写失败 → `slotBet()` 返回 `null`、余额与流水不变、无残留 PENDING。
- **FI-67c（e2e）**：页面收到旧式失败对象 → 不启动旋转（按钮未禁用）、余额/中奖统计不变。
- **FI-68a/b/c**：legacy 独立键删除失败 / `STATE_KEY` 写失败 → `slotRefund()` 返回 `null`、PENDING 键保留；故障解除后重试成功并回滚奖池。
- **FI-69a/b/c**：`adjustTx`/`setToTx` 成功字段；持久化失败与无 Web Locks 时旧接口 reject、结果对象 `persist_failed`/`lock_failed`；`recoverTx` 区分未执行。
- **FI-70（e2e）**：双页面 legacy，旧页缓存 `_st` 后另一页下注，再 `ensureJackpot()` 不覆盖（余额 9900、奖池 1250001、1 条 PENDING）。
- **FI-71a/b**：dice 结算不入 `winEvents` / 不写 `slot_winq_*`，仅 slot 入队。
- **FI-72（e2e）**：手工建 v3 库（含已统计/未统计 slot 注单与 dice 注单）→ 升级 v4 后只补计未统计项，不重复、不计 dice。
- 调整 **FI-60**：`adjust` 在 `STATE_KEY` 写失败时改为断言 reject（与新失败语义一致）。

## 4. 本地回归结果

| 套件 | 结果 |
|---|---|
| fault_injection | **124 通过 / 0 失败**（原 114 + 新增 FI-67a/b、FI-68a/b/c、FI-69a/b/c、FI-71a/b） |
| e2e_tabs | **40 通过 / 0 失败**（原 37 + 新增 FI-67c、FI-70、FI-72） |
| wallet_idb | 82 通过 / 0 失败 |
| core / bj_engine / baccarat / fairness | 14 / 36 / 11 / 18 全通过 |
| 五页语法 / 五页加载 / dice 冒烟 | 全通过 |
| Python：py_compile / fw_protocol_sim 4000 / reseed_audit_test | 全通过 |

## 5. 边界

- 仍为源码 + 浏览器端到端验证，**未连真实 H743 长稳**。
- 统计账本仍在 localStorage（单键 + marks 增长）；`winEvents` 仅服务老虎机，其它游戏不产生事件；settlements/winledger 长期归档仍为专项。
- 无 Web Locks 的环境下 legacy 资金操作、`recover` 与免费转认领一律 fail-closed（设计取舍）。
