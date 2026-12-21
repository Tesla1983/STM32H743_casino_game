# R29（第二十三轮审计）：布隆容量预算 + 外置索引权威化 + 导入摘要修复 + 段包约束

基线：`b18c075`（R28）。本轮针对第二十三轮审计的 P1/P2 逐项核对真实代码后落地。

## 一、审计意见核实

| 编号 | 审计意见 | 核实结果 | 处理 |
| --- | --- | --- | --- |
| P1-1 | 每段 1024-bit/k=2 布隆 + 并集，10 段误判率约 99.4%，正常新结算被当成已结算 | 属实。`offloadedBloom` 对多段并集，OR 后位图迅速饱和 | 改逐段布隆（28 bit/记录、k=19）+ 逐段查询 `offloadedHit`，不再并集判定 |
| P1-2 | IDB 外置后 localStorage 镜像写失败仍报成功，镜像缺失时 `sealOffPossible` 返回 false → 重复派彩窗口 | 属实。`sealMirrorWrite` 返回值被忽略，查询依赖 localStorage | 删除 localStorage 镜像；外置索引唯一权威改为 IDB `sealManifest`，查询在同一事务内读取 |
| P1-3 | 索引缺失/损坏/不可读应返回 `unavailable`，不能当 `not_found` | 属实（原实现 `catch { return false }`） | 全链路三态 `hit / miss / unavailable`；台账损坏自愈时备份原件并标 `degraded`，查询永久 fail-closed |
| P2-1 | 导入 `maybe` 仅按数量跳过，不校验摘要 | 属实。IDB/legacy 都只看计数 | 逐字段重算本地段（count/digest/bloom/range），不一致按校验通过的包修复，返回 `repaired` |
| P2-2 | `verifyBundle` 缺 `count<=cap`、cap/seq 合法性约束 | 属实 | 补齐 cap∈[1,4096]、count≤cap、seq/fromSeq 正整数、段数上限等校验；`verifyManifest` 同步补齐 |
| P2-3 | manifest 随段数线性增长 | 属实（设计取舍） | 本轮实测（FI-84f：500 段 1.18 MB、~2.4 KB/段、查询 ~100µs）；分层台账/检查点压缩列为下一阶段 |
| 说明 | hash128 是完整性校验，不是真实性认证 | 属实 | 文档明确边界：用于损坏/误改检测，跨设备备份需外部签名/哈希锚 |

## 二、关键设计变更

### 1. 布隆过滤器 v2（`core/seal_segments.js`）
- 新格式 `b2:<k>:<hex>`，`bits = max(512, ceil(n*28/32)*32)`，`k = 19`，双哈希 `(h1 + i*h2) mod bits`。
- 旧 1024-bit/k=2 格式仍可解析（历史段/历史段包兼容），新段不再产生。
- `offloadedHit(man, hash)`：逐段查询，`hit` / `miss` / `unavailable`（`bad_manifest` / `bad_bloom` / `degraded_manifest`）。
- 实测（Node，100 万次未知查询）：单段误判 ~2e-6，20 段 ~5e-5（线性增长，约为旧并集方案的 1/20000）；旧 1024-bit 并集对照 >85%。
- 并集 `bloomUnion/offloadedBloom` 保留但明确禁止用于资金判定。

### 2. IDB 外置索引权威化（`core/idb_store.js`）
- 删除 `SEAL_OFF_P`、`sealOffPossible`、`sealMirrorWrite` 与所有 `oncomplete` 镜像写；`syncSealMirror` 退化为兼容空操作。
- `settleGet/txnGet` 增加 `manSt` 参数：同一事务内读 `sealManifest`，再 `offloadedHit`。
- 所有涉及 `txnSeals/settlementSeals` 的事务作用域补入 `sealManifest`（settle/refund/closeRound/getTxn/getRoundSettlement/getSettlement/adjustOnce/slotRefund/finishBonusSpin/claimBonusSpin/bonus settle）。
- `unavailable` 语义：交易返回 `status:"UNAVAILABLE"`、`settle/refund/adjustOnce/closeRound/claimBonusSpin/finishBonusSpin` 返回 `{ok:false, already:"unavailable", error:"seal_index_unavailable"}`，一律不派彩；`wallet.js` 包装层透传 `error`。
- `syncSealSegments`：已冻结段元数据不再被本地损坏行覆盖，标 `tampered`；`verifyManifest` 报 `tampered@seq`；导入修复后清除。

### 3. legacy 外置索引权威化（`core/wallet.js`）
- 删除 `slot_lsealoff_<kind>` 镜像与 `_sealOffWrite`；查询直接读 `slot_sealman_<kind>`。
- `_sealManRead` 区分「不存在（全新）」与「损坏」：损坏 → `unavailable`；写路径自愈时备份原台账到 `slot_sealman_<kind>_bak` 并标 `degraded`，后续查询保持 fail-closed。
- 所有旧资金入口（`settleTx/refundTx/slotRefund/adjustOnceTx/closeRoundTx/bonus settle`）对 `unavailable` 显式拒绝。

### 4. 导入摘要校验与修复
- legacy：分块存在时重算 `describeRecords`，一致才 `skipped`；不一致走 `repair`（写包内记录、校正段元数据、清 `tampered`）；返回 `repaired`。
- IDB：游标收集每段本地行后重算并比对，不一致删除该段本地行并按包重写；返回 `repaired`。

### 5. 段包约束
- `verifyBundle`：`fromSeq/toSeq` 正整数且有序；每段 `seq>=1`、`cap∈[1,4096]`、`0<=count<=cap`、记录数≤cap、bloom 有效（新格式或逐位重算一致的旧格式）、段数上限 100000。
- `verifyManifest`：`cap/seq/count/bloom` 合法性 + `tampered` 检查。

## 三、新增测试（fault_injection：165 通过 / 0 失败）

- **FI-84a** 布隆容量压力：300 条/段，外置 1/5/10/20 段，未知 ID 2 万/2 万/2 万/10 万次 → 命中 0/1/1/7，总误判率 7e-5；旧并集对照 100%。
- **FI-84b** IDB 镜像写失败注入：外置仍成功、`txnSeals` 归零、重启后 `byId=ARCHIVED`、settle/refund 均 `already:"archived"`、余额不变。
- **FI-84c** 三态故障关闭：legacy 台账损坏/段布隆损坏 → `unavailable`（`byId`/settleTx/refundTx/adjustOnceTx/closeRoundTx），恢复后 `archived`；自愈后 `degraded` 仍 fail-closed 且备份原件存在；IDB 侧同覆盖（含 settle 台账损坏下的 closeRoundTx/adjustOnceTx）。
- **FI-84d** 导入摘要修复：IDB 删真行+插伪行（数量不变）→ `repaired=1`、原行恢复、伪行清除、二次导入全跳过；legacy 篡改冻结分块 → 台账 `tampered@1`、导出拒绝（`bundle_inconsistent`）、导入 `repaired=1` 且摘要恢复。
- **FI-84e** 段包约束：`over_cap`、`bad_cap`（0/负数/超上限/非数字）、`bad_seq`（0/-1）、`bad_range`、`count@` 全部拒绝，导入/外置返回 `invalid_bundle`。
- **FI-84f** 长期台账压力：500 段（15 万条记录）校验自洽、500 次未知查询 0 误命中、总耗时 49ms（~98µs/次）；台账 ~2363 B/段。

## 四、边界与下一阶段

- 本轮为钱包/协议/测试改动，未涉及固件，未连接 H743 真机。
- 布隆误判只导致 fail-closed 拒绝（可用性事件），不会重复派彩；误判时导入对应段包即可精确判定。
- 仍未做（下一阶段）：分层/树形台账与检查点压缩（降低 O(段数) 元数据）、旧台账归档导出、`degraded` 台账的人工修复流程、H743 真机断电/USB 掉线长稳测试。
