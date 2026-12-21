# 第十三轮审计评估与实施计划（基线 798792b）

> 审计意见逐条与真实代码核对：**7 项全部属实**，无虚构。本轮不扩功能，只收敛免费转令牌生命周期、降级镜像与恢复统计。

## 1. 真伪核对

| 审计项 | 判定 | 真实代码证据 |
|---|---|---|
| 认领令牌经普通奖金兜底绕过 | 属实 | `claimGate()`：`if (opt.claimTok == null) { afterNoKey(); return; }` 无令牌直接放行；页面 `epoch_stale` 分支用无令牌 `slotSettle` 再 `wallet.adjust(normalWin)` 兜底；legacy 同缺口 |
| 同页双击未覆盖普通下注 | 属实 | `spinning = true` 在 `await wallet.slotBet()` 之后才设置；`myOp` 在 `slotBet` 返回后也未复检 |
| 降级镜像银行卡零值被旧值覆盖 | 属实 | `_mirrorFrom`：`Math.max(0, Math.floor(snap.card \|\| (curState && curState.card) \|\| 0))`，`0` 是真值被 `\|\|` 吞掉 |
| 降级镜像未同步 PENDING 交易 | 属实 | `journal` 沿用旧单键；`snapshot.txns` / `slotBet` 返回体均未写入单键镜像 |
| `settlements` 每次全量镜像 | 属实 | `_afterIdb` 每次写操作后调用 `listSettlements()` 全表扫描 |
| 恢复 `already settled` 不补 `paid` | 属实 | 分支只清 pending、`bonus.idx + 1`，未累加 `pending.win` |
| FI-29 未验 `_legacyEnsure().card` | 属实 | 只断言 `cardBalance()`（镜像键） |

## 2. 实施项与验收

| 优先级 | 工作项 | 验收标准 | 状态 |
|---|---|---|---|
| P1 | 免费转结算令牌 fail-closed | 无令牌免费转结算键 → `claim_required`；已有认领 → `claim_lost`；IDB + legacy 同口径 | ✅ |
| P1 | `claim_lost` 不兜底 | 页面/恢复在 `claim_lost` 时**不结算普通奖金、不清 pending、不推进序号**；`epoch_stale` 重试仍携原令牌 + 原结算键，删 `adjust()` 兜底 | ✅ |
| P1 | 同页双击覆盖普通下注 | `doSpin` 入口同步占用 `_spinBusy`（try/finally 释放）；`slotBet` 返回后复检 op 序号，被取代则原路退款 | ✅ |
| P1 | 镜像卡余额零值 | `snap.card != null` 判定，`0` 视为真实余额覆盖旧值；降级 `_legacyEnsure().card === 0` | ✅ |
| P1 | 镜像 PENDING 交易 | `slotBet` upsert、结算/退款/恢复 remove 维护单键 `pending`；`_legacyEnsure` 并入 journal，降级 `recover` 可退款并回滚奖池份额 | ✅ |
| P2 | settlements 增量镜像 | 结果携带 `skey + settlement`（含 `claimRec`），`_afterIdb` 只并入本次条目，不再全量 `listSettlements()` | ✅ |
| P2 | `settled` 恢复补 `paid` | 用 `pending.win / pending.idx` 补齐 `bonus.paid` 与序号 | ✅ |
| 附带 | 租约判断修正 | 过期判断按**认领记录自身 `ttl`**（`cur.ttl`），而非新调用方传入的 ttl（原实现短租约 A 可被 B 的默认 15s 反复挡住） | ✅ |
| 附带 | `idx=""` 认领键对齐 | `bonusId + (idx === "" ? "" : "#" + idx)`，IDB/legacy 与结算键 `bonus|roundKey` 一致 | ✅ |

## 3. 新增/修正测试

- **FI-33a/b/c**：无认领无令牌 → `claim_required`；已被认领无令牌 → `claim_lost`；拒绝路径余额/奖池零变化
- **FI-34a~g**：A 租约过期 → B 接管（令牌递增）→ A 旧令牌/无令牌均 `claim_lost` → B 持令牌结算成功 → A 再来仍 `claim_lost` → 余额只入账一次
- **FI-35（e2e）**：真实点击两次 spinBtn（下注异步挂起期间）仅 1 次 `slotBet`；结束后锁释放可再转
- **FI-36a/b**：旧单键 `card=111` + IDB 权威 `card=0` → 镜像与 legacy 内存均为 0
- **FI-37a/b/c**：下注 PENDING 进单键镜像 → 强制 IDB 失败 → legacy `recover` 退注 + 回滚奖池份额 → pending 镜像清空
- **FI-38a/b**：`adjustOnce` 结果携 `skey/settlement`；单键 settlements 增量写回
- **FI-21d**：legacy 免费转无令牌 → `claim_required`；FI-21a/b/c 改为持真实令牌验证世代校验
- 测试页加「自动认领」适配层（未显式给 `claimTok` 的免费转调用先 `claimBonusSpin`，模拟真实页面），显式令牌/`__noClaim` 用例保持原样

## 4. 回归结果

| 套件 | 结果 |
|---|---|
| fault_injection（+18 项） | **76 通过 / 0 失败** |
| e2e_tabs（+1 项） | **19 通过 / 0 失败** |
| wallet_idb | 82 通过 / 0 失败 |
| core / baccarat / blackjack / fairness | 14 / 11 / 36 / 18 全通过 |
| 五页语法 / 五页加载冒烟 / dice 冒烟 | 全通过 |
| Python：协议 fuzz / strict / seedpool 锁 | 全通过 |

## 5. 边界

- 本轮仍基于仓库源码与浏览器端到端测试；**未连接真实 H743 做硬件在环或长稳**。
- legacy 为降级后端，不承诺与 IndexedDB 事务同等的跨标签页原子性；镜像只保证「最新有效状态可恢复」。
- `settlements` 历史记录在降级镜像单键中仍随局数增长，长期容量治理（有界保留 + 幂等键不可回收原则）留待后续专项。
