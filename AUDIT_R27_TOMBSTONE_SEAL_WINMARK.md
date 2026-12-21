# 第二十二轮审计（R27）：PENDING 终态墓碑、封存分块健壮性、永久回执三态与归档时间排序

基线：`148b893`（R26 冷表容量上限与封存指纹）。本轮逐条核对审计意见后全部确认属实并落地，不新增存储层。

## 1. 逐项核实与修复

### P1 legacy 整局结算后残留 PENDING 独立键被重新导入（重复退款风险）
- **核实**：`_commitLegacy` 先写 `STATE_KEY` 再删 `slot_pend_<id>`；若崩溃在两者之间，且原交易已被 `_trimJournalSplit` 裁出热表，重启时 `_legacyEnsure` 会把残留独立键当作一笔在途 PENDING 重新导入，随后 `recover` 再退款一次。审计推导属实。
- **修复**：
  - 新增终态墓碑 `slot_txntomb`（`{txnId: status}`）。`_commitLegacy` 在写 `STATE_KEY` **之前**把本提交裁出热表的终态交易 ID 登记墓碑（纳入同一 undo 日志，失败随事务回滚）。
  - `_legacyEnsure` 合并独立 PENDING 键前依次检查：状态 journal 已列该 ID（终态则自愈删残留键）、终态墓碑、冷表/封存中的终态记录；命中任一即清理残留键，绝不导入为在途交易。非 v2 旧三键分支同样处理。
  - 墓碑仅在「对应 PENDING 独立键确认不存在 + 终态证据已在冷表或封存中可查」后清理（`_tombPrune`），平时只存活一个提交窗口；清理失败/未落盘时保留，并作为 `_lookupAny` 的终态回退。
  - `_legacyEnsure` 启动时顺带自愈：状态已终态但独立键残留的旧记录直接删除残留键。

### P2 封存指纹分块增量写入溢出且失败不阻断裁剪
- **核实**：`_txnSealAdd` 与 `_commitLegacy` 的结算封存都是「先加入再判断满」，逐条写入时会持续把已满块撑大；`_txnSealAdd` 写失败仅告警仍返回计数，`_coldAppend` 随后照常裁掉冷表最老记录，导致指纹与冷表双双丢失。
- **修复**：
  - 新增共享分块管理 `_sealChunkState` / `_sealChunkRoll`，统一「写入前检查容量，满则先切新块」，交易封存与结算封存都改为严格有界。
  - `_txnSealAdd` 逐块写入并读回校验，返回 `{ok, added}`；任一失败回滚本次已写分块并返回 `ok:false`。
  - `_coldAppend` 只有封存全部成功才裁剪冷表；失败时保留全部记录（可能临时超过 `coldCap`），下次归档重试，绝不丢失幂等回执。
  - 结算封存继续走 `_put/_del` undo 事务，写失败整笔回滚。

### P2 永久中奖回执查询失败被当作「从未统计」
- **核实**：`Store.hasWinMark` / `Wallet.hasWinMark` 异常时返回 `false`，`applyWinStats` 将其视为未统计并重复累计。
- **修复**：`hasWinMark` 改为三态字符串 `found` / `not_found` / `unavailable`（事务 error/abort、未知状态均 `unavailable`，blocked 后端亦 `unavailable`，legacy 后端明确 `not_found`）。`applyWinStats` 仅在 `not_found` 时累计；`unavailable` 返回 `false`，不累计、不写 mark，调用方保留待处理事件不 ack。

### P2 归档结算分页未按时间排序
- **核实**：`listArchivedSettlements` 用 `openCursor(null,"prev")`，按主键字典序而非 `t`。
- **修复**：IDB 升级到 v9，在 `settlementsArchive` 上创建 `t` 索引；分页改用 `index("t").openCursor(null,"prev")`（缺失索引时降级主键游标）。legacy 侧原本已按 `rec.t` 排序。

## 2. 新增测试

- **FI-80f**：legacy 整局结算后模拟「STATE 已提交、PENDING 独立键未删」崩溃窗口 → 墓碑登记、重启 `recover=0`、余额保持 10050、残留键清理、`byId` 为 SETTLED。
- **FI-80g**：零返还整局结算（9900）与 21 点 stake 类交易（before==after，10150）同样不重复退款。
- **FI-80h**：残留 PENDING 独立键反复出现 + 连续 5 轮重启恢复，每轮 `recover=0`、余额恒 10050、残留键均被清理。
- **FI-81a**：legacy 增量封存 1090 条（每轮 260 条、chunkMax=40）→ 每块严格 ≤40（含恰好 40）、无空块、块数=⌈总数/40⌉、统计一致、冷表 10。
- **FI-81b**：模拟 `slot_txnseal_*` 写入抛配额异常（冷表键仍可写）→ 冷表保留 62 条不裁剪、旧交易仍可查询且重放 settled；恢复后重试成功、裁剪到 5、旧交易转封存仍 settled。
- **FI-81c**：legacy 结算封存增量写入 260 笔（cap=4、chunkMax=5）→ 归档键 4、封存 56、每块 ≤5、无空块；封存键可查且重放 settled。
- **FI-81d**（e2e）：`hasWinMark` 三态返回准确；人为置为 `unavailable` 后重放已淘汰事件 `ev0` → `applyWinStats` 返回 false、won 不增、不写 mark；恢复后仍判重。
- **FI-82**：主键字典序与时间序相反（`z-first`→`m-second`→`a-third`）的归档结算，`listArchivedSettlements` 全量按时间升序，最近 2 条为 `m-second`、`a-third`。
- **长期压力测试**：新增 `tools/verify/capacity_stress_test.html` + `capacity_stress_smoke.mjs` 并接入 CI：
  - STRESS-1：IDB 10,000 笔下注/结算 + 1,100 笔结算登记 + 每 500 笔归档 → 余额守恒 100000、logArchive/txnsArchive 各 2000、settlementsArchive 50、txnSeals 8000、settlementSeals 1050，最老交易封存后重放 settled、最老结算封存后重放 no-op。
  - STRESS-2：legacy 2,000 笔下注/结算 + 500 笔结算登记 + 归档 + 重启恢复 → 余额守恒、冷表 500、归档 50、封存 250/1905，重启 `recover=0`。

## 3. 验证结果（本地）

- fault_injection：**154 / 0**
- e2e_tabs_smoke：**48 / 0**
- capacity_stress：**2 / 0**（约 57s）
- wallet_idb：82 / 0；core：14 / 0；页面加载 / 骰宝 / 引擎 / 公平性 / 语法检查按 CI 全量执行

## 4. 边界与后续

- 墓碑设计为「提交窗口内 + 冷表未持久化时」保留，不随历史无限增长；冷表/封存中的终态记录仍承担长期幂等识别。
- 长期封存指纹（txnSeals / settlementSeals / winMarks）仍随历史增长，本轮未做导出/分段协议。
- 1 万笔压力测试在 headless 浏览器中完成；**仍未连接真实 H743 做断电/复位/USB 掉线长稳测试**。
