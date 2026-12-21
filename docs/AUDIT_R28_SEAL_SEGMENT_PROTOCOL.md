# R28 永久封存指纹分段协议 v1

## 背景
R26/R27 把冷表滚动挤出的终态流水压成幂等封存指纹（legacy：`slot_txnseal_<n>` / `slot_settleseal_<n>`；IDB：`txnSeals` / `settlementSeals`）。指纹随交易量无限增长，需要可分段、可校验、可导出、可外置、可导入检查点的协议，且外置后不能误判为 missing、不能重复派款。

## 协议（core/seal_segments.js）
- 段：固定容量 cap（legacy 默认 300 / IDB `SEAL_SEG_CAP=300`），`seq` 从 1 递增永不复用；状态 `open → frozen → offloaded`。
- 段头：`digest=hash128(升序规范化记录行)`、`bloom`（1024-bit，k=2，256 hex）、`chain=hash128(prevChain|kind|seq|digest)`、`firstT/lastT`。
- 台账 manifest：`{proto,v,kind,cap,gen,nextSeq,headChain,segments[]}`，`verifyManifest` 校验 seq 连续、容量、open 仅尾段、链连续。
- 段包 bundle：`{proto,v,kind,gen,createdAt,fromSeq,toSeq,prevChain,headChain,recordCount,segments[...records],bundleId,bundleDigest}`，`verifyBundle` 逐段重算摘要/布隆/链并校验包摘要；键排序规范化保证 bundleId 确定性。
- 外置三态：本地命中→明确；本地未命中但外置段并集布隆可能含该哈希→`archived` 哨兵（调用方 fail-closed 按终态拒绝，`already:"archived"`）；否则 missing。

## 存储与自愈
- legacy：分块键即段载荷（`seq=n+1`），台账 `slot_sealman_<kind>`，外置布隆镜像 `slot_lsealoff_<kind>`；`_sealManSync` 以本地数据为权威确定性重建段/冻结/链，不重开已 frozen 段。
- IDB v10：新增 `sealSegments`、`sealManifest`；封存行加内部字段 `s`（段序号，读写时剥离）；外置布隆镜像在 localStorage `slot_isealoff_<kind>`，供事务内同步三态判定；启动 `syncSealMirror()` 刷新。
- 外置顺序：先写布隆镜像 + 台账并读回校验，成功才删本地载荷；任一步失败回滚（`manifest_write_failed` 等），不删任何本地数据。
- 兼容修复：`_commitLegacy` 成功后同步裁剪内存热流水（避免陈旧内存副本掩盖 archived 语义）；legacy `recover` 先快照待恢复列表，避免逐笔提交裁剪数组导致漏恢复。

## 公开 API
`sealManifest(kind)`、`exportSealBundle(kind, opts)`、`verifySealBundle(bundle)`、`importSealBundle(bundle)`、`offloadSealSegments(kind, bundle)`；错误码覆盖 bad_kind / invalid_bundle / segment_conflict / not_frozen / gap / chain_mismatch / manifest_write_failed 等。

## 验证
- fault_injection 159 项全过（新增 FI-83a~e：legacy txn 分段/导出确定性、闭环三态与导入幂等、settle 类、IDB 双类、外置台账写失败回滚与重试）。
- wallet_idb_smoke 82、e2e_tabs_smoke 48、capacity_stress 2、pages_load、dice 7、core 14、bj 36、baccarat 11、fairness 18、js_syntax_check 全过。
