# 第五轮审计——评估与实施计划（R5）

审计基准：`master · a1afa041`（ef805c3 第四轮 + a1afa04 五游戏公平性引擎拆分）
评估日期：2026-12-20
评估方法：对 AI 审计报告的每一条意见，**逐行核对仓库真实代码**后判定真伪与可行性，再排优先级、定验收。

---

## 0. 结论速览

| # | 审计意见 | 真实性核对 | 判定 | 优先级 |
|---|---------|-----------|------|--------|
| 1 | 百家乐旧档结算可重复派彩 | `wallet.adjust()` 无幂等键，`h.settled` 与 IDB 事务不同原子 | **属实** | P1 |
| 2 | 21 点旧档 roundKey 临时随机生成 | 恢复时 `"rk"+Date.now()+Math.random()`，崩溃后二次恢复生成新 key | **属实** | P1 |
| 3 | JACKPOT 未与钱包同事务 | 奖池独立 localStorage 键，`addToJackpot/payoutJackpot` 直接写盘 | **属实** | P1 |
| 4 | RoundStore 墓碑非严格先后提交 | `clear()` 未 await `saveRound` 事务即 `ldel()` | **属实** | P1/P2 |
| 5 | 心跳租约未接入五页面 | 五页 `recover()` 均未传 `activeWindowMs`，`_otherTabActive` 直接返回 false | **属实** | P2 |
| 6 | strict 门禁检查全部缓存源 | `entropyStrictDenied()` 遍历 `_bridgeCache` 所有源 | **属实** | P2 |
| 7 | 老虎机缺完整免费转链 RTP | 测试仅跑 base `evaluate()`，容差 `>0.55 && <1.0` | **属实** | P2 |
| 8 | 各游戏统计容差偏宽 | 容差 1.0~3.0pp，未按样本量算置信区间 | **属实** | P2 |
| 9 | holdem `bestOf()` 静默跳过非法牌 | `try{parseCard}catch{}` 且不拒绝重复物理牌 | **属实** | P2 |

**核对总结**：本轮 9 项意见**全部与真实代码一致，无虚构问题**。第 1~4 项属资金/存档一致性硬缺口，第 5~9 项属健壮性与验证完备度。

---

## 1. 逐项可行性评估

### P1-1 百家乐旧档结算幂等（新增 `adjustOnce`）

- **现状**：`baccarat.html` 结算走 `h.tx ? settleById : adjust(...)`；`adjust()` 只改余额+写流水，不带结算编号。`h.settled` 标志的持久化在主事务之后，两者非原子 → 余额已入账而标志未落盘时崩溃，恢复后重复派彩。
- **方案**：`IdbStore.adjustOnce(settlementId, amount, type, game)`——单个 `readwrite` 事务内 `settlements.get(skey)` 判重 → 改余额 → 写流水 → `settlements.put(skey)`。同 key 重复调用 no-op。
- **可行性**：高。`settlements` 表（`game|roundKey`）已在 DB v3 就位，`closeRound` 已用同一模式，复用零风险。
- **验收**：`adjustOnce` 成功后模拟崩溃（不落 `h.settled`），二次调用余额不再增长。

### P1-2 21 点旧档 roundKey 稳定迁移

- **现状**：`resumeHand()` 对缺 key 旧档 `roundKey = raw.roundKey || ("rk"+Date.now()+Math.random())`。旧档 `roundTxs` 为空 + 非零退款时，`closeRound` 因"调用方已传 key"不会拒绝 → 每次恢复生成新 key → 重复退款。
- **方案**：三分支——① 有交易 id → 走交易状态幂等；② 无 id 但需退款 → **先生成稳定迁移编号并持久化**（`saveHand` 落盘），成功后才结算；③ 既无 id 又无法确认历史入账 → 拒绝自动结算，进入异常恢复提示。
- **可行性**：高。改动集中在 `resumeHand`，语义与注释意图对齐。
- **验收**：旧档无 key/无 id，首次退款后模拟崩溃，二次恢复余额不变。

### P1-3 JACKPOT 并入 IDB 原子账本

- **现状**：`LS_JACKPOT` 独立 localStorage 键；`addToJackpot()` / `payoutJackpot()` 直接 `lsSave`，与 IDB 扣款/派彩不同事务。故障 A（下注后崩溃→退款但奖池贡献留存）、故障 B（派发后崩溃→奖池清空但玩家未收款）。
- **方案**：`accounts` 新增 `"jackpot"` 键；新增原子方法 `slotBet(wager, jpRate, jpMax, jpBase)`（扣款+累积奖池）、`slotRefund(id, jpDelta)`（退款+回滚奖池）、`slotSettle(id, payout, jpPay, jpBase)`（派彩+奖池扣减+登记），全部单事务。
- **可行性**：中高。需新增 DB 方法与页面改写，但 `accounts` store 已是 out-of-line key 模型，扩展自然。多标签页奖池覆盖也一并解决（同 store 串行化）。
- **验收**：故障 A/B 两台断电窗口下总资金守恒；多标签页奖池不会互相覆盖。

### P1-4 RoundStore 墓碑严格先后提交 + revision

- **现状**：`clear()` 里 `st.then(saveRound)` 未 await，紧接 `ldel(key)`；镜像先删、IDB 墓碑后到，崩溃后旧档可能复活。
- **方案**：`clear()` 返回 Promise，`await saveRound(tomb)` 事务 oncomplete 后再 `ldel`；`persist` 的 `t` 升级为单调 `rev`（IDB 内自增），同毫秒可判序。
- **可行性**：高。调用方改 `await`。
- **验收**：墓碑未提交前不删最后一份有效存档；同毫秒两次保存按 rev 判新旧。

### P2-5 心跳租约接入五页面

- **现状**：`_otherTabActive` 有 `if (!activeWindowMs) return false;`，五页 `recover()` 未传参 → 形同虚设；`_touchHb` 只在写操作后触发，无周期续期。
- **方案**：`Wallet.recover()` 内置默认 `activeWindowMs`（如 12000ms）；`_tabId` 存 `sessionStorage` 稳定标识；页面活动期定期续期心跳；页面补真实 `recover()` 集成断言。
- **可行性**：高。
- **验收**：真实页面调用 `recover()` 时能识别另一活跃标签页并拦截退款。

### P2-6 strict 门禁只检查所选随机源

- **现状**：`entropyStrictDenied()` `for (var _gm in _bridgeCache)` 遍历所有已探源，未选中的降级源会误阻当前健康源。
- **方案**：改签名为 `entropyStrictDenied(selectedMode)`，只查该桥；下注前对选中桥补一次 `/status` 刷新，降低过期缓存误判。
- **可行性**：高。五页同构改动。
- **验收**：仅未选中桥降级时，健康源可正常下注。

### P2-7 老虎机完整免费转链 RTP 模型

- **现状**：测试仅跑 base `evaluate()`，容差 `>0.55 && <1.0`，未模拟 3+ scatter 触发 15 免费转、线奖 ×3、免费转续转、封顶。
- **方案**：抽 `engines/slot_round_engine.js`（完整一局+免费转链纯函数）；参数 `MAX_WIN_MULT/FREE_MULT/FREE_TRIGGER/SCATTER_PAY` 由引擎导出；测试增三组：base RTP（收窄到标定值 ±1.5pp）、免费转触发率与均值、完整链 RTP（≈95%）。
- **可行性**：中。需把页面内散落的免费转逻辑提为纯函数。
- **验收**：base 与完整链 RTP 分别过理论回归，容差收窄。

### P2-8 统计容差收窄

- **现状**：容差 1.0~3.0pp（40k~50k 样本），远宽于抽样波动。
- **方案**：按 `p` 与 `N` 计 99.9% 置信半宽 `z·sqrt(p(1-p)/N)`（固定 LCG 种子下用实测回归值更紧），小概率事件（和局、特定牌型）单列容差。
- **可行性**：高。
- **验收**：容差收紧后仍稳定通过固定种子。

### P2-9 holdem 引擎严格输入验证

- **现状**：`bestOf()` `try{parseCard}catch{}` 静默跳过非法牌，且不拒重复物理牌。
- **方案**：严格校验——长度 5/6/7、牌码格式、物理牌去重、`eval5` 恰 5 张、异常返回明确错误；五页冒烟补 `CasinoCore.slot/holdem` 加载断言。
- **可行性**：高。
- **验收**：非法/重复牌输入返回错误而非"看似有效"结果。

---

## 2. 实施顺序（分批）

- **批次 1（资金闭环，最高优先）**：P1-1 `adjustOnce` → P1-3 JACKPOT 入账本。二者共用 `settlements`/`accounts` 事务模式，先打通接口再改页面。
- **批次 2（恢复可靠性）**：P1-2 roundKey 稳定迁移 → P1-4 RoundStore 墓碑顺序 + revision。
- **批次 3（健壮性）**：P2-9 holdem 严格校验 + 冒烟断言 → P2-6 strict 单源门禁 → P2-5 心跳接入。
- **批次 4（验证完备）**：P2-7 免费转链模型 → P2-8 容差收窄。
- **批次 5**：全量回归 + 提交推送 + CI 三 job 绿。

## 3. 统一验收口径

1. 每个 P1 修复都配「崩溃点注入」回归用例（首次成功→模拟崩溃→二次不得重复入账）。
2. 涉及资金的方法全部为单 `readwrite` 事务，含 `settlements` 幂等登记。
3. 五页冒烟断言新增引擎加载项。
4. CI 三 job（JS / Python / 固件）必须全绿后方可合入。

## 4. 边界与说明

- 本轮评估基于仓库源码与 CI 结果，**未连接真实 H743 做硬件在环**；固件交叉编译与镜像哈希一致不等于真机长稳。
- 服务端 `/rnd` strict 仍为最终资金安全判据，前端 strict 门禁仅改善操作体验。
- 本文为工程评估与实施计划，不构成任何博彩监管或安全认证。

---

## 5. 实施记录（本轮落地）

全部 9 项已落地并通过本地全量回归（CI 三 job 见提交记录）。

| # | 任务 | 落地内容 | 回归用例 |
|---|------|---------|---------|
| P1-1 | `adjustOnce` 幂等结算 | `IdbStore.adjustOnce` + wallet 双后端；百家乐旧档 `LEGACY_SETTLE`/`LEGACY_REFUND` 走稳定键 | idb 16a~16e |
| P1-2 | 21 点旧档 roundKey 稳定迁移 | `resumeHand` 三分支：有 key 直用 / 有 tx id 派生确定性 key / 无 id 先落盘稳定迁移 key | core.test P1-2 段 |
| P1-3 | JACKPOT 并入 IDB 账本 | `accounts.jackpot` + `slotBet/slotRefund/slotSettle` + `getJackpot/setJackpot/ensureJackpot`；slot 页下注/退款/结算/派发/调试全走账本事务 | idb 17-jp0~17-jp7 |
| P1-4 | RoundStore 墓碑严格先后提交 + revision | `clear()` 返回 Promise，等墓碑 oncomplete 再删镜像；`rev` 单调版替代纯 `t` 判新旧；三页调用点改 await | idb 12f~12j |
| P2-5 | 心跳租约接入五页面 | `stableTabId`(sessionStorage) + `heartbeat()` + `recover()` 默认 12s 租约；五页启动续期 | idb 17a~17e |
| P2-6 | strict 门禁只查所选源 | 五页 `entropyStrictDenied()` 按当前 mode 单源判定 | strict_mode_test |
| P2-7 | 免费转链 RTP 模型 | 新增 `engines/slot_round_engine.js`（`spinOnce`/`playRound`）+ 页面/测试共用参数 | fairness slot 1e~1h |
| P2-8 | 统计容差收窄 | 按样本量/3~4σ 收紧：base RTP [64.2,70]、holdem 1.0/0.6/0.25pp、bac 0.9/0.9/0.5pp、bj 1.0pp | fairness 全段 |
| P2-9 | holdem 严格输入验证 | `bestOf`/`bestCards` 严格校验（长度/格式/重复牌），`eval5` 恰好 5 张；冒烟补 slot/holdem/slotRound 断言 | fairness 2c~2g |

**新增覆盖**：`tools/verify/js_syntax_check.py` 现在同时 `node --check` 全部 core/engines 模块。

**回归结果**：core 14、bj_engine 36、baccarat 11、fairness 17、idb 冒烟 67、dice 冒烟 7、五页加载冒烟全通过；Python fuzz/锁/strict 全通过。
