# 第六轮审计 · 可行性评估与实施计划

审计基准：`master · f7703c0f`（第五轮落地提交）
本文档：逐条核对审计报告的**真伪**，评估可行性，排出优先级与验收标准，并记录落地结果。
**本文件为工程评估，不构成任何博彩监管或安全认证。**

---

## 0. 核对结论总表

审计共 9 项技术意见。**逐条与真实代码比对，全部属实，无虚构问题。**

| # | 意见 | 真伪 | 代码证据 |
|---|------|------|---------|
| 1 | slot `recover()` 不回滚奖池贡献 | ✅ 属实 | `Store.prototype.recover` 只写 `accounts.credits`，未读 `t.jpAdded`、未碰 `accounts.jackpot` |
| 2 | RoundStore `clear()` 墓碑失败仍删镜像 | ✅ 属实 | `round_store.js` `.catch` 分支 `console.warn` 后仍 `ldel(key)` |
| 3 | 免费转链未持久化 + 结算无幂等键 | ✅ 属实 | `freeSpinsLeft` 是内存变量（`var freeSpinsLeft = 0`）；免转结算 `slotSettle(null, …, null, …)` |
| 4 | 页面把非法牌型 `null → [0]` 继续结算 | ✅ 属实 | `texas_holdem.html` `results[s.idx] = bestOf(…) \|\| [0]` |
| 5 | `nextRev` 非跨标签页全局单调 | ✅ 属实 | `_lastRev` 是页面实例私有变量，同毫秒两页可撞 |
| 6 | 迁移键持久化未等 IDB 提交 | ✅ 属实 | `blackjack.saveHand`/`baccarat.saveHand` 不返回 Promise |
| 7 | 页面结算未复用引擎口径 | ✅ 属实 | 页面自算 `lineWin*FREE_MULT`，未调 `slotRound.spinOnce` |
| 8 | 奖池注入额未取整、退款留残差 | ✅ 属实 | `slotBet` 用 `amount*rate`（小数），`slotRefund` 用 `Math.floor(t.jpAdded)` |
| 9 | 免费转无唯一结算标识 | ✅ 属实 | 同 #3 |

---

## 1. P1 问题（资金/状态一致性）

### P1-1 崩溃恢复未回滚奖池贡献（Task #73）

**故障路径**（与 R5「幽灵投注喂池」同类，入口不同）：

```
slotBet() 单事务：credits −1000 / jackpot +15 / txn PENDING
        ↓ 浏览器崩溃
recover() 通用退款：credits +1000（jackpot 保持 +15）
        ↓
余额恢复 ✓  奖池永久多 +15 ✗（守恒破坏）
```

**评估**：可行。`recover()` 已是单 readwrite 事务，在同一事务里追加 `jackpot` 回滚即可，**不得**跨事务调 `slotRefund()`（那会重新打开崩溃窗口）。

**实施**：
- `Store.recover()` 事务加入 `accounts.jackpot` 读写；遍历 PENDING 时累加 `t.jpAdded`，一次性写回 `jackpot = max(0, jp0 - Σ jpAdded)`。
- 保持 `count/balance` 语义兼容；额外返回 `jackpot`（调用方按需镜像）。

**验收**：新增测试——`slotBet()` 后**不**调 `slotRefund()`，直接 `recover()`，断言①余额恢复②奖池回滚③该交易终态唯一（`REFUNDED`，不可再 `slotSettle`/`slotRefund`）。

### P1-2 墓碑失败路径仍删本地存档（Task #74）

**故障路径**：IDB 墓碑 `saveRound` 失败 → `catch` 仍 `ldel(key)` → 镜像丢失；IDB 旧档仍在 → 下次启动 `merge()` 见 IDB 有档、镜像无 → **已结束牌局复活**。

**评估**：可行。改为**保底本地墓碑**：IDB 失败时把 `{closed:true,…}` 同步写进 localStorage 镜像；`merge()` 新增识别本地 `closed` 墓碑——若 IDB 无墓碑则重试 `saveRound` 补齐，并始终清镜像。

**实施**：
- `clear()` `.catch`：`lset(key, JSON.stringify(tomb))`（本地墓碑），不再 `ldel`；返回 `false` 表示仅本地墓碑生效。
- `merge()`：读镜像 `m`，若 `m.closed === true` → 镜像视为墓碑；IDB 无墓碑时 `s.saveRound(game, m)` 重试，随后 `ldel(key)`。

**验收**：模拟 `saveRound` 拒绝（stub 抛错）→ `clear()` 后镜像存在且 `closed:true`；再次 `merge()` → 旧档不复活（`loadRound` 无 doc 或为 `closed`）。

---

## 2. P2 问题

### P2-3 免费转链持久化与幂等结算（Task #75）

**评估**：可行但改动量中等（slot 页状态机 + 账本键）。设计：
- 持久化对象 `slot_bonus`：`{ bonusId, left, frozen:{lines,coin,denom}, idx, settledIdx, paid }`。
- 触发免转时生成 `bonusId`（唯一），落盘。
- 每次免转结算键 = `bonusId + "#" + spinIndex`，经 `slotSettle(null, payout, key, …)` 幂等登记（`settlements` 已支持空 id + key 分支）。
- 刷新恢复：读 `slot_bonus` 续转；`idx === settledIdx` 的局不重复派彩。

**验收**：免转中刷新 → 剩余次数与冻结注额保持；同一 `spinIndex` 二次结算只入账一次。

### P2-4 德州非法牌型拒绝结算（Task #76）

**评估**：一行级守卫 + 中止路径。摊牌前检查 `cont` 全员 `bestOf()` 非 null；任一为 null → 中止分配、保留 `G.pot` 与快照、`logEvent("error","msg.dataBad")`，不写 `awards`，不调用钱包收口。

**验收**：构造含重复/非法牌码的快照 → 摊牌中止、底池不变、账本不产生新结算流水。

### P2-5 存档版本全局单调（Task #77）

**评估**：可行。新增 `IdbStore.nextRev()`（`accounts` 里 `rev` 计数原子自增，单事务）；`RoundStore.persist` 先取全局 rev，若成功则用作 `doc.rev`（镜像暂缓到拿到 rev 再写，保证镜像与 IDB 同版）；IDB 不可用时回退本地 `nextRev()`。`merge` 的比较逻辑不变（`>` 严格更大才取）。

### P2-6 迁移键持久化等待（Task #78）

**评估**：`roundPersist` 已返回 Promise，仅需让页面包装返回它并在关键路径 `await`。blackjack/baccarat 的 `saveHand` 改 `return roundPersist(...)`；迁移结算前 `await saveHand(...)`。

### P2-7 页面与模型统一结算 + 取整（Task #79）

**评估**：可行。
- 页面 `evaluate` 后的派彩改走 `CasinoCore.slotRound.spinOnce(pos, cfg, isFree)`，`lineWin/scatWin/封顶` 全部取引擎结果，页面只负责展示与账本。
- `slotBet` 奖池注入额固定精度：`jpAdded = floor(min(jpMax, jp0 + amount*rateFrac/SCALE) - jp0)` 用整数运算；`slotRefund` 用 `t.jpAdded` **原值**扣除（不再 `Math.floor` 二次取整）。

**验收**：同一停位输入，页面与 `spinOnce` 派彩逐位一致；注入额与回滚额恒等（无小数残差）。

---

## 3. 优先级与批次

| 批次 | 任务 | 验收重点 |
|------|------|---------|
| B1 | P1-1 奖池回滚 | 崩溃后余额/奖池/终态三者一致 |
| B1 | P1-2 墓碑失败保底 | IDB 失败 → 旧档不复活 |
| B2 | P2-7 统一结算 + 整数奖池 | 页面==引擎；注入==回滚 |
| B2 | P2-4 非法牌中止 | 非法牌不进底池分配 |
| B3 | P2-3 免转持久化 | 刷新续转、不重复派彩 |
| B3 | P2-5 全局 rev | 跨页同毫秒不冲突 |
| B3 | P2-6 迁移等待落盘 | IDB 失败不结算 |
| B4 | 全量回归 + CI | 全绿 |

---

## 4. 边界与说明

- 本轮仍基于仓库源码与 CI 结果，**未连接真实 H743 做硬件在环**；固件交叉编译与镜像哈希一致不等于真机长稳。
- 服务端 `/rnd` 的 strict 仍为最终资金安全判据；前端 strict 门禁仅改善操作体验。
- 本文为工程评估与实施计划，不构成任何博彩监管或安全认证。

---

## 5. 落地记录

**全部 9 项已落地**（提交：第六轮审计批次），回归全绿：

| 项 | 落地内容 | 新增用例 |
|----|---------|---------|
| P1-1 | `Store.recover` 同事务回滚 `accounts.jackpot`（Σ t.jpAdded），legacy `_legacyRefund` 同步；slot 页 recover 后刷新奖池视图 | 17-jp8~10（余额/奖池/终态三者一致，重复退款/结算 no-op） |
| P1-2 | `clear()` IDB 墓碑失败 → 写**本地墓碑**（`closed:true,local:true`）不删记录；`merge()` 识别本地墓碑 → 补齐 IDB + 清镜像 | 12m/12n（stub saveRound 抛错 → 本地墓碑保留 → 旧档不复活） |
| P2-3 | slot 页 `slot_bonus` 持久化（id/left/frozen/idx/settledIdx/paid）；免费转结算键 `bonusId#spinIndex`；启动恢复续转；RESTART 清档 | 17-jp11~13（同键重放 no-op，不同序号正常入账） |
| P2-4 | holdem 摊牌前校验 `bestOf` 全员非 null，非法 → 中止分配、保留底池与快照、报错；删除 `|| [0]` 兜底 | fairness 2c 张数越界（既有） |
| P2-5 | `IdbStore.nextRev()` 全局原子计数（accounts.rev）；`persist` 取全局 rev 后同步写镜像；`clear` 同口径 | 12k/12l（严格递增） |
| P2-6 | 三页 `roundPersist`/`saveHand` 返回 Promise；迁移关键路径（bj 派生 key、bacc skey/rkey）`await` 落盘 | 语法 + 存档路径回归 |
| P2-7 | slot 页改调 `slotRound.spinOnce` 统一口径；`spinOnce` 内部补默认 cfg（修脆弱 API）；奖池注入 `floor(amount*rate)` 整数化，注入==回滚 | slot 1d-2（5000 停位 ×2 口径逐位一致，mismatch=0） |
| 附 | `var _sr` 重名冲突修复（spinOnce/slotSettle）；RESTART 清档含 slot_bonus | — |

**回归结果**：core 14、bj 36、baccarat 11、fairness 18、IDB 冒烟 77、dice 冒烟 7、五页加载冒烟、协议模拟 4000 轮 fuzz、seedpool 锁、strict——全部通过。
**边界**：本轮基于源码与 CI，未连接真实 H743；服务端 `/rnd` strict 仍为最终资金安全判据。


---

## 6. 第七轮审计落地记录（追加）

审计基准：`537fa13`。第七轮 7 项意见逐条核对**全部属实**，全部落地：

| 项 | 落地内容 | 新增用例 |
|----|---------|---------|
| P1-A 免费转读取修复 | 新增 `lsLoadStr`（原字符串读取，绕过 parseFloat 数值读取缺陷）；`loadBonus` 校验 `v===BONUS_VER` 与字段；left=0 仅允许带 pending | — |
| P1-A 在途状态机 | pending 三阶段落盘：{idx}（消耗时）→ +pos（停位到手）→ +win/jp（RESULT_READY）；结算成功清 pending。掉线退回同步 bonus.left；恢复：有 win 直接账本幂等入账（不重转），无 win 归还次数重转 | 回归 17-jp11~13 |
| P1-B 墓碑重试 | merge 补齐**等待**提交成功才删本地墓碑；失败保留继续重试；墓碑只用自身 rev 做 CAS（防 nextRev 抬版本覆盖另一页新局）；CAS stale 时本地墓碑过期丢弃 | 12o（连续失败保留）、12p（恢复后补齐） |
| P1-C 奖池原子认领 | `accounts.jpepoch` 世代；slotBet 记录 txn.jpepoch；slotSettle 派发校验 `jpPay === 当前权威池值`（不等 → epoch_stale 拒绝），成功后世代 +1；slotRefund/recover 仅同世代扣池；页面被拒时取权威池值同步视图。修复关键 bug：afterNoKey 原先在池校验**前**改交易状态（拒绝会 SETTLED 无派彩——资金丢失） | 17-jp14~16（A 认领、B 旧值拒绝、新世代正常） |
| P2-D 存档 CAS | 新增 `saveRoundCas`：单 readwrite 事务内比较 rev，仅更大 rev 覆盖；persist/clear/merge 全部改走 CAS | 12 系回归 |
| P2-E 德州锁定 | `G.dataError` + `phase="data_error"`；startHand 拒绝开局；快照/恢复往返携带标志 | 五页冒烟 |
| 其他 | 测试 stub 从 saveRound 换 saveRoundCas；测试改用 setJackpot 强制设池（ensureJackpot 不覆盖已有值） | — |

**回归**：core 14 / fairness 18 / bj 36 / baccarat 11 / IDB 冒烟 82 / dice 7 / 五页冒烟 / 协议 fuzz / strict / 锁测试——全绿。
