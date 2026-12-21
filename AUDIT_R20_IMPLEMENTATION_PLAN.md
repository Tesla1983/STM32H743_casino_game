# 第二十轮审计评估与实施计划（基线 7cdbfc3）

> 逐条核对：**4 项资金/升级边界全部属实**（3 项 P1 + 1 项 P2）；长期容量治理列为专项计划。本轮目标：封住「失败后的兜底路径原子性」与「数据库升级期间双后端并行」两个边界，并让页面启动流程适配新的失败语义。

## 1. 真伪核对

| 审计项 | 判定 | 代码证据 |
|---|---|---|
| P1-1 老虎机退款失败走通用退款兜底 → 积分已退、奖池未退 | 属实 | `slot_machine.html` 兜底调用 `wallet.refundById` 并 `revertJackpot`；IDB `Store.refund` 只退积分不改 jackpot；legacy 通用退款虽有扣池但语义不同 |
| P1-2 legacy 通用退款/恢复无奖池世代检查 | 属实 | `_legacyRefundResult` 只要 `jpAdded>0 && jackpot!=null` 就扣当前池，未比较 `cur.jpepoch` 与当前世代；`_legacyRecoverResult` 复用它 |
| P1-3 IDB 升级被旧标签页阻塞时回退 legacy → 双后端并行 | 属实 | `openDb` 对 `onblocked` 直接 reject；Wallet catch 统一切 legacy；未注册 `onversionchange`；`_openPromise` 失败被永久缓存 |
| P2-4 页面启动未适配 `recover()` 拒绝语义 | 属实 | slot/blackjack/dice/texas 启动链直接 `wallet.recover()` 无 catch；lock_failed 时后续免费转恢复、统计、心跳均被中断 |
| P2-5 长期账本容量 | 属实（专项） | `slot_winledger.marks` 与 `settlements` 无归档；PENDING/未确认事件必须保留，不能简单裁剪 |

## 2. 实施项与验收

| 优先级 | 工作项 | 验收标准 | 状态 |
|---|---|---|---|
| P1 | 禁止老虎机通用退款兜底 | 随机源失败且 `slotRefund` 失败时：不调用 `refundTx/refundById`；保留 PENDING 由启动 `recover`/重试按原子事务处理；页面余额/奖池同步权威账本值，不做内存假回滚 | ✅ |
| P1 | legacy 奖池世代检查 | `_legacyRefundResult` 仅当 `cur.jpepoch === 当前世代` 才扣回 `jpAdded`；旧世代/缺失世代只退积分；同世代行为不变 | ✅ |
| P1 | 升级阻塞不双后端并行 | `openDb` 的 `onblocked` 标记 `IDB_BLOCKED`；Wallet 进入 `backend="blocked"` 而非 legacy，所有资金/账本 API 通过统一 guard fail-closed（返回 `idb_blocked`/null/reject）；新连接注册 `onversionchange` 主动关闭并广播事件；`IdbStore.open` 失败不缓存、旧页关闭后可重试 | ✅ |
| P2 | 页面启动适配 `recoverTx` | 五页改用 `recoverTx()`；`lock_failed`/`idb_blocked` 时显示只读横幅、禁用资金入口、拦截主操作函数，但页面与其它非资金 UI 仍完成初始化 | ✅ |
| P2 | 容量治理 | 保留 PENDING 与未 ack 事件不裁剪；写入本轮专项分层方案（见 §5），不冒险删除幂等凭据 | 📋 专项 |

## 3. 新增测试

- **FI-73b**：第 1 代老虎机 PENDING 注单，奖池推进第 2 代后 legacy 恢复 → 积分只退一次（10000），新世代奖池保持 1255000，交易 REFUNDED。
- **FI-73b2**：同世代 legacy 通用退款仍扣回奖池 15（不破坏正常路径）。
- **FI-73a（e2e）**：真实老虎机页模拟随机源失败 + `slotRefund` 失败 → 不调用通用退款、PENDING 保留、余额与奖池以权威账本为准、中奖统计不变。
- **FI-73c（e2e）**：一页持 v3 连接阻塞升级 → 新页钱包 `backend="blocked"`、`bet` 返回 null、不写任何 legacy 键；旧连接关闭后重试升级成功为 `idb`。
- **FI-74（e2e）**：无 Web Locks + 无 IndexedDB 启动老虎机页 → 页面完整初始化、显示只读横幅、SPIN 禁用、点击不写账本。

## 4. 本地回归结果

| 套件 | 结果 |
|---|---|
| fault_injection | **126 通过 / 0 失败**（原 124 + FI-73b/73b2） |
| e2e_tabs | **43 通过 / 0 失败**（原 40 + FI-73a、FI-73c、FI-74） |
| wallet_idb | 82 通过 / 0 失败 |
| core / bj_engine / baccarat / fairness | 14 / 36 / 11 / 18 全通过 |
| 五页语法 / 五页加载 / dice 冒烟 | 全通过 |
| Python：py_compile / fw_protocol_sim 4000 / reseed_audit_test | 全通过 |

## 5. 长期容量治理方案（后续专项）

| 数据 | 策略 |
|---|---|
| 当前 PENDING 交易 | 完整保留，禁止裁剪 |
| 未确认的 `winEvents` / `slot_winq_*` | 完整保留至统计成功并 ack |
| 历史已结算流水（IDB `log` / legacy journal） | 已按 200 条滚动；下一步按时间/局数归档到独立冷表 |
| `settlements` 幂等记录 | 不可直接删除；需设计「归档检查点 + 冷表查询」后迁移，避免重放重复派彩 |
| 统计 `slot_winledger.marks` | 需保证与待处理队列一致后再分段压缩（保留队列中事件 id）；本轮不冒险裁剪 |
| 调试日志（`_events` 等） | 已设上限滚动清理 |

## 6. 边界

- 仍为源码 + 浏览器端到端验证，**未连真实 H743 长稳/断电/USB 掉线**（硬件长稳为后续专项）。
- 无 Web Locks 或升级阻塞时页面进入只读并提示刷新，资金操作 fail-closed。
- 容量治理专项按 §5 分层推进，不删除任何幂等/恢复凭据。
