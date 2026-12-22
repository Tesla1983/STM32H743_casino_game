# R34 第二十八轮审计：备份恢复完整性收尾（评审采纳：P1 修复 + 里程碑冻结前验收）

> 评审输入：外部评审确认 R33 方向正确，但指出完整钱包备份恢复存在「备份不完整却可能恢复成功」
> 的 P1 可靠性缺陷，建议做 R34 收尾后冻结核心功能。本轮全部采纳，真机断电测试仍按用户指示不做。

## 一、评审采纳结论

| 评审意见 | 级别 | 结论 | 落地 |
| --- | --- | --- | --- |
| ① 备份缺表可能静默恢复成功（只查备份→库，未反向查库→备份） | 必须 | 采纳 | R34-1 |
| ② 备份指纹 sha 生成但导入时未校验 | 必须 | 采纳 | R34-1 |
| ③ 写异常只调 tx.onerror 回调，未真正 tx.abort() | 必须 | 采纳 | R34-1 |
| ④ keyPath 硬编码表名（txns/winEvents/txnsArchive） | 必须 | 采纳（改运行时 os.keyPath） | R34-1 |
| ⑤ 备份含设备身份私钥种子、无加密保护 | 强烈建议 | 采纳（WebCrypto 口令加密） | R34-3 |
| ⑥ legacy 恢复是合并语义非快照，易误导 | 建议 | 采纳（改严格快照，带 undo 链） | R34-1 |
| ⑦ 审计文档不在仓库（docs/ 被 .gitignore 整目录忽略） | 建议 | 采纳（AUDIT_*.md 放行入库，R28–R33 一并提交） | R34-4 |
| ⑧ CI 增加 RNG_SIGNER=ON 编译检查 | 建议 | 采纳 | R34-4 |
| ⑨ 备份功能接入页面 UI | 建议 | 本轮不做（core API + 测试覆盖已完整；单人自用暂无页面入口需求，接口语义见 §四） | 延后 |
| ⑩ 跨浏览器配置恢复人工验收 | 建议 | 部分采纳（自动测试覆盖等价断言：计数/余额/身份/封存索引；真机跨配置验收由用户自行执行，步骤见 §五） | 记录 |
| 真机断电恢复测试 | — | 用户明确不做 | 跳过 |

## 二、R34-1 恢复完整性修复（core/idb_store.js + core/wallet.js）

### 2.1 恢复预校验前置（破坏性写之前，失败不触碰原库）

`restoreFullBackup()` 重写为「全部校验通过才开 readwrite 事务」：

1. **store 清单双向一致**：备份 store 集合与当前库 `objectStoreNames` 排序后逐名比对，
   数量或任一名称不同 → `store_set_mismatch[:name]`（覆盖评审 ①：备份缺表与多表均拒绝；
   原 `store_missing` 语义并入）。
2. **行数自洽**：每 store `rows.length === n` 且 `n` 为非负数 → 否则 `count_mismatch:name` /
   `bad_rows:name` / `bad_count:name`（覆盖评审验收表「截断记录必须拒绝」）。
3. **指纹重算比对**：与 `fullBackup()` 同口径（排序后 `name|JSON(row)` 串联 hash128），
   重算结果 ≠ `bk.sha` → `sha_mismatch`；`bk.sha` 缺失或 SealSegments 不可用 →
   `sha_unavailable`（覆盖评审 ②：篡改任何一行内容——即使数量不变——都被拒绝）。

### 2.2 事务真正中止（覆盖评审 ③）

写回循环中同步异常（如非法键 DataError）改为 `tx.abort()`：真正中止 IndexedDB 事务，
`clear()` 与已发出的 `put` 一并回滚，原库数据不变；同时 reject `write_failed:name`。
不再调用 `tx.onerror` 回调（那只是 JS 回调，不等价于 abort）。

### 2.3 keyPath 运行时判定（覆盖评审 ④）

写回时按 `os.keyPath` 属性分支：in-line key store（keyPath 非空）→ `put(row.v)`；
out-of-line store → `put(row.v, row.k)`。不再硬编码表名，新增 keyPath store 自动正确。

### 2.4 legacy 严格快照语义（覆盖评审 ⑥）

`importWalletBackup` legacy 分支从「合并覆盖」改为**严格快照**：

1. 恢复前对目标端**全部** `slot_*` 键做快照（undo 链覆盖备份外键）。
2. 删除备份中没有的 `slot_*` 键 → 恢复后状态与备份时刻完全一致。
3. 写备份内容逐键读回；任一步失败整体回滚（undo 链逆序恢复），原状态不变。

接口语义已在代码注释与本文档声明：恢复是覆盖性操作，调用方须先显式确认。

### 2.5 错误映射统一

新增 `_mapRestoreError()`：预校验/写失败错误码（`store_set_mismatch*`、`sha_*`、
`count_mismatch:*`、`bad_rows:*`、`bad_count:*`、`write_failed:*`、`bad_backup*`）原样透传，
其余归 `restore_failed` + detail。调用方可精确区分拒绝原因。

## 三、R34-3 备份口令加密（覆盖评审 ⑤）

**背景**：`fullBackup()` 遍历全部 object store，`sealAuth` 中的设备身份私钥种子随备份导出；
明文备份不应作为普通数据文件随意分享。

**方案**（WebCrypto，浏览器内自包含，无外部依赖）：

- PBKDF2-SHA256（210000 轮，随机 16B 盐）从口令派生 AES-256-GCM 密钥；
- 随机 12B IV 加密整个备份 JSON。
- 封装格式 v2：`{v:2, proto:"casino-wallet-backup-enc", kdf:{algo,iters,salt(b64)}, enc:"AES-GCM", iv(b64), data(b64), at}`。
- `exportWalletBackup(opts)`：传 `opts.passphrase` → 返回 v2 加密封装（`encrypted:true`）；
  不传 → 明文 v1 并带 `sensitive:true` 标记（界面应据此提示用户）。
- `decryptWalletBackup(env, passphrase)`：解封装出 v1 明文备份，再走 `importWalletBackup`。
  GCM 认证失败（错口令/密文被改）→ `wrong_passphrase`；封装结构非法 → `bad_enc_backup`。

**明确边界**：这是传输/落盘保护，不是防专业攻击者的密钥体系（评审也明确不要求）；
口令强度由使用者负责，文档如实记录。

## 四、备份功能形态说明（覆盖评审「UI 入口缺失」）

本轮 `exportWalletBackup / decryptWalletBackup / importWalletBackup` 定位为**核心层 API**
（core/wallet.js），测试覆盖完整（R34-c 系列 + FI-90 系列）。单人自用场景暂不接游戏页面 UI；
若后续需要，页面侧最小流程为：导出（建议带口令）→ 下载 JSON → 导入前确认覆盖 →
v2 先解密 → 恢复结果展示（`restored:true` / 具体错误码）。

## 五、跨浏览器配置恢复验收步骤（供用户真机执行）

1. 旧配置：正常游玩产生余额/交易/结算/归档后，`exportWalletBackup({passphrase:"..."})` 导出加密备份。
2. 新配置（干净浏览器 profile）：打开任意游戏页，控制台
   `await CasinoCore.wallet.decryptWalletBackup(env, "...")` → `importWalletBackup(fb)`。
3. 核对：余额一致、`txns` 计数一致、幂等回执（settlements）一致、归档可查、封存链
   （sealSegments/sealManifest）完整、`sealIdentity().pub` 与备份前一致。
4. 损坏演练：删除备份中任一 store、篡改一行、截断 rows、错口令——均应被拒绝且新配置原状态不变。

## 六、测试与回归

- `wallet_idb_test.html`：R33-b6 断言适配双向清单语义（`store_set_mismatch`）；
  新增 R34-c1 备份缺 txns 表拒绝、c2 缺 sealAuth 表拒绝、c3 篡改记录（数量不变）sha 拒绝、
  c3b 截断 rows 拒绝、c4 重写后正常恢复、c5 拒绝后交易原样保留、c6 加密导出结构、
  c7 明文 sensitive 标记、c8 错口令拒绝、c9 解密等价（sha 相等）、c10 解密后恢复成功。
  **106 → 117 项通过。**
- `fault_injection_test.html`：新增 FI-90a legacy 加密导出、90b 解密等价、
  90c 严格快照（备份外 `slot_*` 键被删除 + 余额回备份时点）。**182 → 185 项通过。**
- 全量回归：core 14 + bj 36 + baccarat 11 + fairness 18 + seal_auth 15 + wallet_idb 117 +
  FI 185 + e2e 48 + pages_load + capacity 2 + fw_sim 4000 轮 + py_compile + rng_audit
  （偏置拦截 rc=1 / reseed / game 层）全绿。

## 七、R35 追加（外部复审四项收尾，冻结前最后一批修复）

外部复审确认 R34 主路径修复通过，另指出四个边界问题，本轮全部修复：

| 复审意见 | 落地 |
| --- | --- |
| ① legacy 导入未做指纹/行数校验 | R35-1：与 IDB 同口径预校验前置——键合法性（slot_ 前缀、重复键 duplicate_key）、行数自洽（count_mismatch）、sha 重算比对（sha_mismatch/sha_unavailable），全部在破坏性写之前，失败不触碰原库 |
| ② legacy 回滚新建键残留 | R35-2：undo 链对「备份中存在、目标端没有」的键预记 v:null 项，回滚时 removeItem，恢复失败后无残留 |
| ③ IDB 恢复后镜像未刷新（balance() 显示旧余额、跨标签页不同步） | R35-3：恢复成功走 snapshot() + _mirrorFrom(snap, {force:true}) + notifyOthers——_mirrorFrom 增加 force 参数绕过 seq 守卫（恢复快照 seq 天然低于当前镜像，普通路径会被拒收）；快照刷新失败不掩盖恢复成功（warn 标记，下次操作自愈） |
| ④ 加密封装参数未严格校验（超大 iters DoS、空口令静默退回明文） | R35-4：解密前严格校验 proto/v/kdf.algo/enc 字段（bad_enc_backup）；iters 门禁 [60000, 600000]（bad_kdf_iters，下限防弱派生、上限防 DoS）；空口令导出/解密两侧均 empty_passphrase 拒绝 |

### R35 测试（+10 项）

- wallet_idb_test.html R35-a~f：**恢复前后余额不同**场景镜像立即刷新（备份 8970 → 花费
  500 → 恢复后 balance() 直接 8970）、镜像刷新未降级、enc 字段篡改拒绝、iters 上下界拒绝、
  空口令双端拒绝、合法路径不误伤。**117 → 123 项通过。**
- fault_injection_test.html FI-91a~e：legacy 篡改行 sha_mismatch 拒绝（原库不变）、
  截断 rows count_mismatch 拒绝、写失败回滚后新建键无残留（注入第 2 个新建键写失败，
  验证 undo 链 v:null 项真实删除已写入的第 1 个新建键）、加密封装门禁。**185 → 189 项通过。**

### R35 全量回归

core 14 + bj 36 + baccarat 11 + fairness 18 + seal_auth 15 + wallet_idb 123 + FI 189
+ e2e 48 + pages_load + capacity 2 + fw_sim 4000 轮 + py_compile + signer host test（ALL OK）
+ rng_audit（reseed/game 层）全绿。

### 里程碑冻结

R35 后按外部评审结论冻结核心功能：五游戏逻辑、随机数架构、原子钱包、并发控制、
归档封存、完整备份恢复不再扩张；此后只接受错误修复、兼容性修复与必要维护。
里程碑名：**STM32H743 Casino Game — Core & Wallet Reliability Release 1.0**。
硬件验收（H743 串口供数、TRNG 健康、严格模式拒降级、断源退款）与真机断电测试
独立记录，不作为软件冻结阻塞项。

## 八、R35.1 追加（外部复审两点收尾，Release 1.0 冻结前最后一批修复）

外部复审确认 R35 通过，另指出两个边界问题，本轮全部修复：

| 复审意见 | 落地 |
| --- | --- |
| ① 恢复较早备份后，`slot_settle_` / `slot_arcsettle_` / `slot_settleseal_` / `slot_winq_` 独立降级证据键仍是恢复前的记录——IDB 故障降级时 `_legacyEnsure` 会把「备份之后」的幂等/统计记录合并回来，与恢复出的旧账本不一致（重复派彩/幽灵统计） | R35.1-1：`_rebuildLegacyMirrorAfterRestore`——恢复成功后以恢复后的 IDB 为权威数据源重建全部独立镜像：settlements 热表重写 `slot_settle_` 并删除热表外残留；归档（`listArchivedSettlements(0)` 全量）重写 `slot_arcsettle_`；封存（`exportSettleSeals`，新增 IDB 只读导出）按 `_sealChunkState` 重建 `slot_settleseal_` 分块并清理过期指纹（台账不重建——Root Marker 外置承诺仍成立，`_sealManSync` 按本地分块自愈）；winEvents（`listWinEvents(game,0)`）重写 `slot_winq_`。区分「恢复后的有效历史」（保留）与「过期残留」（删除），绝不无脑清光。失败不掩盖恢复成功（warn `mirror_rebuild_skipped`，下次增量镜像自愈） |
| ② `passphrase: 0` / `false` / 对象会绕过加密分支静默返回明文备份 | R35.1-2：导出侧按 `"passphrase" in opts` 判定——口令位传入即必须是非空字符串，`null/0/false/对象` 一律 `invalid_passphrase_type` 拒绝；解密侧同步（先查类型再查空串）。导出/解密两侧口径统一，不传 passphrase 键才是明文导出（带 sensitive 标记） |

### R35.1 测试（+11 项）

- `wallet_idb_test.html` R35.1-a~c：0/false/对象/null 口令双端拒绝（`invalid_passphrase_type`）。
- **R35.1-d0~d7 降级一致性全链路**：备份（余额 50500 + 1 条结算键 + 1 条统计事件）→
  恢复前再结算一笔（51000 + 新结算键 + 新事件）→ 恢复较早备份（回 50500）→
  **模拟 IDB 不可用 → 新建 Wallet 进 legacy** → 断言：余额与备份时点一致（50500）、
  恢复后新结算不复活（`slot_settle_` 键已清）、统计队列与备份时点一致（新事件不复活）、
  备份时点幂等证据完整（`settlementByKey` 查到 total=1500、恢复后新键查不到）。
  **本页 123 → 134 项通过。**

### R35.1 全量回归

core 14 + bj 36 + baccarat 11 + fairness 18 + seal_auth 15 + wallet_idb 134 + FI 189
+ e2e 48 + pages_load + capacity 2 + fw_sim 4000 轮 + py_compile + signer host test（ALL OK）
+ rng_audit（reseed/game 层）全绿。

### 实现注记（R35.1-1 落地过程中发现并修复的次生缺陷）

`delKeys` 首版用裸 skey 做 keep 映射，而 localStorage 实际键名是
`prefix + encodeURIComponent(skey)`——刚写入的恢复后有效键会被误判为「残留」删除
（测试 d3 `bkKept:false` 暴露）。已修正为按完整 localStorage 键名对齐 keep 集合；
该缺陷未进入任何提交，测试先于提交发现。

### Release 1.0 冻结

R35.1 后正式冻结核心功能：**STM32H743 Casino Game — Core & Wallet Reliability
Release 1.0**。此后只接受错误修复、兼容性修复与必要维护。硬件验收与真机断电测试
独立记录，不作为软件冻结阻塞项。

## 九、R35.2 追加（外部复审三点收尾：封存混合分块 + 读失败误判 + 排序假设）

外部复审确认 R35.1 方向正确但暂缓封版，指出两个 P1 与两个 P2，本轮全部修复：

| 复审意见 | 落地 |
| --- | --- |
| **P1-1** 封存混合分块清理误删有效指纹：某分块同时含有效历史指纹（hash_A）与备份后新增指纹（hash_B）时，R35.1 的增量式写法跳过已在 `curMap` 的 hash_A → 不进 writes → 清理阶段发现 hash_B 过期 → **整块删除连 hash_A 一起丢**；反之进入 writes 的混合分块又留下过期指纹。指纹粒度处理在冻结段语义下不可行（段元数据/布隆/链覆盖整个分块） | **段协议整体采纳**：恢复成功后 IDB 的封存台账（sealManifest/sealSegments）已随备份回到备份时点（权威状态）。重建 = 按台账段号逐段重写本地分块（每段一个 `slot_settleseal_<seq-1>`，保持「分块序号 = 段序号-1」协议不变量；记录按段号 `s` 分组、`cleanValue` 去内嵌段号）+ **本地台账整体替换**为 IDB 内容（单体/分页两种格式，`_sealPageDigest` 分页摘要 + Root Marker 重算，off 只增不减）。offloaded 段本地分块不动（记录已外置，台账布隆恢复到备份时点，过期指纹查询经台账 miss）。IDB 无台账但有封存行（`archiveHistory` 直写未触发台账同步）→ 构造单 open 段台账并入全部无段号记录。写入全部成功才清协议外旧键，任一失败整体回滚（undo 链） |
| **P1-2** IDB 读取失败被当空数据清空旧镜像：`listWinEvents`/`listArchivedSettlements` 出错 resolve 空数组（真值）→ 重建函数继续 `delKeys` 清光镜像；`exportSettleSeals` 出错 resolve null 被静默跳过且整体仍返回 ok:true（伪装成功） | ①四张权威表读取函数全部改 **reject**（与空表严格区分）；②`exportSealManifest`（新增 IDB 只读导出：台账 + 段头）并入**前置并行读取**——任意一张（含台账）读取失败即整体短路返回 `{ok:false, reason:"mirror_read_failed", missing:[...]}`，不做任何镜像重建与清理，杜绝「hot 失败但 arc 成功」的混合半更新；③写入阶段两阶段提交：分块+台账+Root Marker 全部写入并读回成功才清理，任一失败整体回滚且恢复结果带 `mirror_rebuild_skipped` |
| **P2** `_sealChunkState` 排序假设：调用传入 `_lsKeys()` 原始结果（枚举序）而其假定已按序号排序；仓库已有 `_sealChunkKeys()` 排序函数未使用 | 已随 P1-1 重写消除（新实现不依赖 `_sealChunkState` 的当前分块游标语义；台账段号直接确定分块键位） |
| **P2** 补充封存恢复及故障测试 | 见下方 R35.2 测试 |

### R35.2 测试（+14 项）

- `wallet_idb_test.html` **R35.2-a0~a5（评审测试 A：混合封存分块恢复）**：备份时点
  round-A/round-B 归档（冷表 cap=1 溢出封存 hash_A）→ 备份 → 新增 round-C 归档封存
  → 恢复较早备份 → 模拟 IDB 不可用新建 Wallet 进 legacy → 断言：恢复成功无 warn、
  IDB 权威状态正确（round-A/B 封存可查、round-C 不复活）、**降级后 hash_A/hash_B
  均可查（混合分块有效历史不丢失——P1-1 核心）**、过期指纹 round-C 不可查、
  legacy 台账格式合法且段数与 IDB 一致。本页 134 → 141 项通过。
- `fault_injection_test.html` **FI-92a~d（评审测试 B/C：权威表读取失败）**：
  归档表读失败 / 统计队列读失败 / 封存台账导出失败 → 三者均返回
  `mirror_rebuild_skipped`（detail `mirror_read_failed`）且旧镜像**逐键不变**
  （含 `slot_arcsettle_` / `slot_winq_` / 分块与台账）；FI-92d 对照组证明注入真实
  改变行为（无注入恢复成功、过期键被清）。
- `fault_injection_test.html` **FI-93/93b（评审测试 D：写失败）**：注入封存分块键
  配额写失败 → 整体回滚，旧分块与台账**逐键保留**（fail-closed）、恢复结果带 warn；
  FI-93b 对照组：回滚不破坏后续正常恢复（降级后幂等证据 total=1500 可查）。
  本页 189 → 195 项通过。

### R35.2 全量回归

core 14 + bj 36 + baccarat 11 + fairness 18 + seal_auth 15 + wallet_idb 141 + FI 195
+ e2e 48 + pages_load + capacity 2 + fw_sim 4000 轮 + py_compile + signer host test（ALL OK）
+ rng_audit（demo/reseed 层）全绿。dice_browser_smoke 本机 3/7 失败为既有环境差异
（stash 对照 0d443cb 同样失败；CI Chrome 通过），非本轮引入。

### 实现注记（R35.2 落地过程中发现并修复的次生缺陷）

①分组首版 `pend352[sk] = {}` 再写 `grp0[sk] = rec` 产生 `{hash: {hash: rec}}` 双重
嵌套（诊断 3 `chunk0Raw` 暴露），修正为 pend 值 = 记录本体；②IDB 无台账分支首版
只改了 `man352.segments` 而下游循环/写入读的是旧 `segs352`（空数组）→ 分块没写、
台账被写成空段，修正为同步更新 `segs352`。两处均未进入提交，测试先于提交发现。
③测试修复：R35.1 遗留的 `delete CC.IdbStore.open` 会把 IdbStore 原型 open 删掉
（后续用例崩溃），改为保存/恢复引用。

## 十、R35.3 追加（外部复审最后收尾：镜像重建失败的全局有效性保护）

### 评审采纳结论

R35.2 复审确认两个 P1 正常路径修复全部落地，但发现跨数据层一致性缺口（P1）：

- **镜像重建失败后多数据层处于不同时间点**：封存分块写入失败时（QuotaExceeded），
  封存区通过 undo352 回滚，但**已重建的热表/归档镜像不回滚**、统计队列重建**仍然
  继续**——最终 IndexedDB=备份时点、热表/归档=备份时点、封存=恢复前（可能含
  round-C）、队列=备份时点的混合状态；`importWalletBackup()` 返回
  `ok:true + warn:mirror_rebuild_skipped`，警告存在但没有阻止后续 legacy 降级
  使用这些不一致镜像 → IDB 再故障时 round-C 类过期记录可经旧封存分块复活为
  幽灵幂等证据。且热表/归档写入失败时代码**仍继续 delKeys 清理旧键**——各层
  均无事务保护。FI-93 只快照了封存前缀，未覆盖跨层。
- **评审建议**：持久化镜像有效性标记（rebuilding/ready 生命周期）、全部层验证
  成功才标记 ready、任一关键写入失败不得留下可使用的部分恢复状态、Legacy 初始化
  检测 invalid 时禁用资金结算与幂等判定、FI-94 关键测试。

### 实现（core/wallet.js）

1. **持久化标记**（`MIRRORVALID_KEY = "slot_mirrorvalid"`，`_mvWrite`/`_mvRead`）：
   值 `{v:1, s:"rebuilding"|"ready"|"invalid", t}`。生命周期：重建入口先写
   `rebuilding`（连标记都写不进 → 直接中止返回 `mirror_marker_unwritable`，不碰
   任何镜像）→ 分层重建 → 全部成功终写 `ready`；**任何失败路径保持
   `rebuilding`**（fail-closed）。键缺失 = absent = 视为有效（向后兼容 R35.2 及
   更早钱包、正常降级场景）。
2. **分层 fail-fast**：热表写失败 → 立即中止（不再归档/封存/队列，不做任何
   delKeys）；归档层、封存层失败同样立即中止。消除「热表写失败仍清理、封存失败
   队列照跑」的半更新路径。
3. **Legacy 阻断层**（`installMirrorBlockedGuards`）：`_legacyEnsure` 首次进入
   legacy 时读标记，`rebuilding/invalid` → 置 `_mirrorBlocked`。拒层（与 R20
   blocked 拒层同构）：资金变更（bet/stake/settleTx/refundTx/closeRoundTx/
   adjustTx/adjustOnceTx/setToTx/slotBet/slotRefund/slotSettle/transferCard/
   setJackpot/ensureJackpot/bonusSpin/recoverTx）一律 fail-closed；幂等证据查询
   （settlementByKey/roundSettlement/listArchivedSettlements/byId）返回 null——
   绝不把旧镜像记录当有效幂等判定；余额只读保留（页面可显示）。`already:"mirror_invalid"`
   与 `idb_blocked` 语义同级。标记写 ready 后**新实例**即可正常使用。

### 测试（FI-94 组，FI 189→200）

- **FI-94a**：封存分块写失败注入 → 恢复带 warn 且标记保持 `rebuilding` →
  模拟 IDB 不可用新建 legacy Wallet → 断言 `settlementByKey("slot|round-C")`
  为 null（幽灵幂等被阻断）、`slotBet` fail-closed 返回 null、余额只读保留。
- **FI-94a2**：同上场景的降级阻断断言（含于 a 组两断言）。
- **FI-94b 对照组**：无注入正常重建 → 标记 `ready` → 降级后 round-A 幂等证据
  完整可查（total=1500）、round-C 不复活、可正常下注。
- **FI-94c 分层覆盖**：热表键写失败注入 → 重建立即中止（fail-fast）、标记保持
  `rebuilding`。
- **FI-94d 兼容组**：marker 键缺失（旧版本钱包）→ legacy 正常放行，幂等可查、
  可下注（行为与 R35.2 完全一致）。

### 实现注记

- 首版拒层的 `setTo` 包装在 then 回调内直接用 `arguments`（此时已是回调实参而非
  包装函数实参）→ `target` 变 undefined → wallet_idb 141 项全崩（bet/setTo 全
  null）。**测试先于提交发现**，与上方拒层一致改为先存 `args94`。
- `_legacyEnsure` 插入门禁时误删 `var raw = null` 声明，语法检查发现即修复。

### Release 1.0 状态

按评审最终意见：R35.3 通过后正式冻结 **Core & Wallet Reliability Release 1.0**
（wallet_idb 141 + FI 200 + 全量回归绿，CI 全绿）。冻结后只接受错误修复与必要
维护；硬件验收（真机 TRNG/串口供数/断电测试）、RNG_SIGNER 业务接入、备份页面
UI 保持独立记录，不阻塞软件里程碑。

### CI 偶发假失败记录（run #60）

R35.3 提交（95b740a）CI 首跑「浏览器冒烟」job 失败于 e2e_tabs **FI-66**（双页
legacy 并发 10 次下注）：10 笔下注全成功、10 条唯一 PENDING、chainOk:true，仅
跨进程合并视图少扣一笔（9100≠9000）——为 148b893 提交注释记载的既有跨进程
可见性竞态在 CI 慢机上的偶发形态（历史 run 383a37b/bcd0e16 的 FI-27b 同类）。
核实证据：CI 重跑全绿；本机 Chrome 15 次 + Edge 3 次 e2e_tabs 连跑全绿；FI-66
失败形态与该竞态注释完全吻合（无链断裂、无重复 ID）。加固：FI-66 收敛轮询
40×50ms→100×120ms（12s），真实数据丢失不会收敛（链守恒断言兜底）。加固提交
（740a668）CI run #61 全绿。

## 十一、R35.4 追加（外部复审最后收尾：恢复时序保护与旧实例动态门禁）

### 评审采纳结论

R35.3 复审确认镜像有效性标记方向正确，但仍发现两个 P1 恢复时序边界：

- **P1-1：snapshot() 失败时标记尚未生效**——`importWalletBackup` 原顺序为
  `restoreFullBackup → snapshot → _rebuildLegacyMirrorAfterRestore`（标记在重建
  函数内部才写）。若 IDB 恢复事务已提交但紧接的 `snapshot()` 失败，旧 Legacy
  独立镜像仍在、`_mirrorFrom` 未执行、标记仍是 ready/absent → 降级后旧镜像被
  当有效账本，重新引入幽灵幂等/错误资金操作。
- **P1-2：已运行的 Legacy 钱包实例不会重读标记**——`_legacyEnsure` 首行
  `if (this._st) return this._st` 早退，`_mirrorBlocked` 只在 `_st` 建立前读取
  一次；拒绝层检查的是实例缓存字段。跨标签页场景中，标签页 B 开始恢复写
  `rebuilding`，已运行的标签页 A 仍以缓存 `_st` 继续下注/结算，绕过新保护；且
  `ready` 后旧实例不会丢弃旧内存态，可能用旧 `_st` 覆盖新恢复快照。

### 实现（core/wallet.js）

1. **标记前移到 IDB 恢复事务之前**：`importWalletBackup` IDB 分支入口先读旧标记
   `prevMv354` → `_mvWrite("rebuilding")`（写不进直接返回
   `{ok:false, error:"mirror_marker_unwritable"}`，**不触碰 DB**）→ 再调用
   `restoreFullBackup`。仅当 `restoreFullBackup` 确认失败（`dbCommitted354=false`，
   预校验失败或事务 abort，DB 原库不变）才还原原标记；一旦恢复事务提交成功，
   后续 `count_mismatch` / `balance_invalid` / `snapshot()` 失败 /
   `_mirrorFrom` 失败 / 镜像重建失败**一律保持 rebuilding**。snapshot 失败返回
   `warn: "mirror_refresh_skipped"` 并附 `mirrorValid: "rebuilding"`。
2. **标记单调代次 + 动态门禁 + 缓存失效**：`_mvWrite` 增加进程内单调 `g` 字段
   （避免同毫秒重写产生相同原文）；新增 `Wallet.prototype._mvCheck()`——每次
   legacy 操作前实时重读 `slot_mirrorvalid` 原文作为**代次**，与 `this._mvGen`
   比对：
   - 代次未变 → 复用 `this._mirrorBlocked`（一次 getItem，开销可忽略）；
   - 代次变化 → 重算 `_mirrorBlocked` 并**废弃 `_st` / journal / 差分缓存**
     （`_pendSynced`/`_ssSynced`/`_qSynced`）；`rebuilding/invalid` 时旧实例
     立即阻断资金与幂等操作，`ready` 后下次 `_legacyEnsure` 从最新镜像重载，
     绝不沿用旧内存态覆盖恢复快照。
   - `_legacyEnsure` 入口改调 `_mvCheck()`（不再无条件早退）；
     `installMirrorBlockedGuards` 与 `setTo` 包装器的判定改为实时 `_mvCheck()`。
   - 标记缺失 = absent = 视为有效（向后兼容旧钱包与正常降级）。

### 测试（FI-95 / FI-96 组，FI 200→207）

- **FI-95 / 95b**：注入 `snapshot()` 失败（DB 已提交）→ 返回
  `mirror_refresh_skipped` 且 `slot_mirrorvalid=rebuilding` → 模拟 IDB 不可用
  新建 legacy → round-B 幽灵幂等阻断、下注 fail-closed、余额只读保留。
- **FI-95c 对照组**：正常恢复写 `ready` → 降级后 round-A 幂等证据完整、
  round-B 不复活、可下注。
- **FI-95d**：注入标记键写失败 → 恢复前终止（`mirror_marker_unwritable`）、
  IDB 余额与注入前完全一致（未触碰 DB）。
- **FI-96a**：前置——已运行 Legacy 实例缓存 `_st`、`_mirrorBlocked=false`，
  round-B 可查且可下注。
- **FI-96b**：外部写 `rebuilding` → 同一旧实例下注/结算 fail-closed、
  `settlementByKey` 拒绝（旧实例实时感知标记变化）。
- **FI-96c**：外部完成恢复写 `ready` 且镜像更新到备份时点 → 同一旧实例废弃旧
  `_st` 重载最新镜像（round-A 可查、round-B 不复活、余额=50500、可下注）。

### 实现注记

- FI-95d 首版断言写死 `51000`，但 FI-95c 对照组已正常恢复使 DB 回到 `50500`——
  改为动态读取注入前基线余额比对「DB 原库不变」，测试先于提交修正。

### Release 1.0 状态

R35.4 通过后正式冻结 **STM32H743 Casino Game — Core & Wallet Reliability
Release 1.0**（wallet_idb 141 + FI 207 + 全量回归绿，CI 全绿）。冻结后只接受
实际发现的 Bug、兼容性修复与必要维护；硬件验收（真机 TRNG/串口供数/断电测试）、
RNG_SIGNER 业务接入、备份页面 UI 保持独立记录，不阻塞软件里程碑。

## 十二、R35.5 追加（外部复审最终收尾：PENDING 镜像完整性 + 标记严格校验）

### 评审采纳结论

R35.4 复审确认两个恢复时序 P1 修复落地、CI 3/3 全绿，但发现最后一项 P1：

- **P1：PENDING 镜像写失败仍可能进入 ready**——`_mirrorFrom(snap,{force:true})`
  在写入独立 PENDING 键失败时设 `_snapOk=false` / `_mirrorDegraded=true` 并保留旧
  键（保护证据，本身正确），但**没有把失败返回给调用方**；`importWalletBackup`
  也未检查 `_mirrorDegraded`，继续调用 `_rebuildLegacyMirrorAfterRestore()`，后者
  只检查热表/归档/封存/队列，全部成功即写 `ready`。场景：备份含 PENDING A、
  备份后新增 PENDING B；恢复时 A 独立键写失败保留旧键 B → 标记 ready → 后续
  IDB 不可用时 `_legacyEnsure` 把 B 合并为幽灵在途交易 → 错误退款/资金变化。
  FI-75b 只测过「PENDING 写失败保留旧证据」，未覆盖恢复流程最终写 ready 的组合。
- **P2：`_mvRead()` 对未知状态 fail-open**——可成功解析但结构/版本/状态未知的
  标记返回 `absent` 放行；只有 `getItem()===null` 才应视为旧钱包兼容。

### 实现（core/wallet.js）

1. **R35.5-1 `_mirrorFrom` 严格成功状态**：返回 `true`（全部关键镜像写入成功）
   或 `false`（存在关键写入失败）。force 恢复模式下对 SEQ/余额/卡/奖池/世代/日志/
   单键状态/`slot_pend_` 独立键逐项**强制写入 + 读回验证**（新增局部 `putStrict`）；
   PENDING 键以 IDB 快照为权威强制重写（不再因「键已存在且内容相同」短路——
   否则写入故障无法暴露，也无法保证恢复后证据确实落盘）；`_snapOk=false`、
   删除残留 PENDING 失败、`_pendOk=false`、外层异常一律 `okMirror=false`。
   非 force 的日常增量镜像保持原宽松行为（失败仅设 `_mirrorDegraded`）。
   `importWalletBackup` 检查返回值：`!mirrorOk` → 立即返回
   `{ok:true, restored:true, warn:"mirror_rebuild_skipped", detail:"mirror_from_incomplete",
   mirrorValid:"rebuilding"}`，跳过独立镜像重建、保持 rebuilding 标记。
2. **R35.5-3 `_mvRead` 严格 fail-closed**：`raw===null` → `absent`（旧钱包兼容）；
   解析失败 / 非对象 / 数组 / `v!==1` / `s` 非三态之一 → `invalid`（阻断）；
   仅 `v:1` 且 `s∈{ready,rebuilding,invalid}` 按状态返回。

### 测试（FI-97 / FI-98，FI 207→211）

- **FI-97**：备份时点 PENDING A → 备份后 PENDING B → 恢复时注入 `slot_pend_` 写
  配额失败 → `detail=mirror_from_incomplete`、标记保持 `rebuilding` → 降级后
  下注 fail-closed、`recoverTx` 返回 `mirror_invalid`、B 不复活。
- **FI-97b/c**：降级只读断言；对照组正常恢复写 ready、PENDING A 可查、B 不复活、
  可下注。
- **FI-98**：九种标记变体（未知版本 v2 / 未知状态 / 坏 JSON / 缺 v / 缺 s /
  数组 / 合法 ready / 合法 rebuilding / 键缺失）逐一新建 legacy 实例：未知结构与
  未知状态全部阻断，v1 三态与键缺失按规则放行（9/9 通过）。

### 实现注记

- FI-97 首跑失败：原 `_mirrorFrom` 用 `getItem !== want` 短路，备份时点 A 的独立键
  已存在且内容相同 → 注入的 `setItem` 从未触发、标记被写成 ready。**测试先于提交
  发现**，改为 force 模式强制重写 + 读回验证（同时消除了「跳过写入却声称成功」
  的语义漏洞）。

### Release 1.0 状态

R35.5 通过后正式冻结 **STM32H743 Casino Game — Core & Wallet Reliability
Release 1.0**（wallet_idb 141 + FI 211 + 全量回归绿，CI 全绿）。冻结后只接受
实际发现的 Bug、兼容性修复与必要维护 / 硬件联调；H743 真机 TRNG、串口供数
等硬件验收独立记录，不阻塞软件里程碑。

## 十三、R35.6 追加（外部复审最后收尾：journal 与奖池镜像完整性）

### 评审采纳结论

R35.5 复审确认 PENDING 独立键与标记严格校验修复完整，但发现两个镜像完整性
遗漏（同一类幽灵证据风险，只是存储位置不同）：

- **P1：`slot_wallet_state.journal` 未随恢复快照重建**——R35.5 的 `_mirrorFrom`
  以 snap.txns 重建了 `pending` 数组并清理独立 PENDING 键，但 `journal` 字段
  在 force 恢复下仍无条件采用 `curState.journal`（恢复前磁盘状态）。场景：备份
  时点无 B、备份后新增 PENDING B 并落入单键 journal；恢复旧备份后 B 仍留在
  journal，`_legacyEnsure` 直接读入 `this.journal`，`_legacyRecoverResult` 遍历
  退款 → 幽灵 PENDING B 被误退款（实测余额 51000 而非 50000）。
- **P2：权威快照无奖池记录时旧 `slot_jackpot` 未清除**——`snap.jackpot == null`
  时不更新独立奖池键，`_legacyEnsure` 的单键无 jackpot 分支会从该键回退读取
  恢复前奖池 → 奖池复活（实测 1250000 复活）。

### 实现（core/wallet.js）

1. **R35.6-1 journal 权威重建**：force 恢复模式下 `journal` 改用
   `_trimJournal(snap.txns.filter(t => t && t.id), JCAP)`——与 `pending` 同一份
   IDB 权威快照，保留全部 PENDING + 最近 JCAP 条终态，恢复前 journal 一律
   丢弃；非 force 日常增量镜像保持原行为。
2. **R35.6-2 奖池过期键清除**：force 恢复且 `snap.jackpot == null` 时删除
   `slot_jackpot` 并读回验证（删除失败同样置 `okMirror=false`，恢复保持
   rebuilding，不得进入 ready）。

### 测试（FI-99 / FI-100，FI 211→214）

- **FI-99**：备份时点仅 PENDING A（余额 49000）→ 备份后新增 PENDING B 并显式
  写入恢复前 `slot_wallet_state.journal` → 恢复后 journal 不含 B → 降级后
  `recoverTx` 只退 A 回 50000、B 不复活、`byId(B)` 为 null。
- **FI-100**：备份时点 IDB 无奖池 → 恢复前独立键写 1250000 → 恢复后键删除、
  降级后 `jackpot()` 为 null。

### 对照验证（测试有效性证据）

将 FI-99/100 跑在 R35.5 版本 wallet.js 上：**三项全部失败**（`inJournal:true`、
`rec99.count=2`、余额 `51000`、`byId:LEAKED`；奖池键 `1250000` 残留并复活）；
R35.6 版本全绿。证明测试确实捕获评审指出的两个缺陷，而非恒定通过。

### 实现注记

- FI-99 首版只靠备份后 `slotBet` 的内存 journal（未落盘单键状态），在 R35.5
  版本也通过——无法覆盖 P1。改为显式把 B 写入 `slot_wallet_state.journal`
  后再恢复，才真实复现幽灵退款。测试有效性已用上述版本对照验证。
- FI-99b 首版断言 `rec99.count=0`、`bal=49000`，忽略了备份时点的 PENDING A
  本就应被退款（回 50000）——修正为 `count=1` 且 `bal=50000`（若幽灵 B 被
  退款则 count=2、bal=51000）。

### Release 1.0 状态

R35.6 通过后正式冻结 **STM32H743 Casino Game — Core & Wallet Reliability
Release 1.0**（wallet_idb 141 + FI 214 + 全量回归绿，CI 全绿）。此后只接受
实际 Bug 修复、兼容性修复、必要维护与硬件联调；H743 真机 TRNG、串口供数
等硬件验收独立记录，不阻塞软件里程碑。评审明确不再建议 R35.7/R35.8。

## 十四、已知限制（如实记录）

- **维护项（已处理）**：R35.6 审计指出的 journal 裁剪时间序问题（IDB txns 主键
  UUID 升序 ≠ 时间序）——Release 1.0 冻结后按维护模式修复：force 恢复路径对
  `snap.txns` 按 `closedAt||t` 升序排序后再 `_trimJournal`，`_commitLegacy`
  路径不变（其 journal 按时间追加，顺序天然正确）。FI-101 构造 202 条终态交易
  （id 升序、t 降序，JCAP=200）验证保留时间最新的 200 条；R35.6 版本对照
  `newest:false/oldest:true/sorted:false` 失败、修复版全绿。非资金安全问题，
  不影响 Release 1.0 冻结基线。
- 真机断电恢复测试未做（用户指示）；H743 真机 flash 寄存器序列未实测。
- dice_browser_smoke 本机 3/7 既有失败（R32 起即存在，CI 环境通过；非本轮引入）。
- `sha` 为 hash128（完整性校验，非抗碰撞认证）——备份可检测**意外损坏**与**无意篡改**，
  不防拥有数据并重算指纹的主动攻击者（该威胁模型已由 R31/R32 的 Ed25519 签名覆盖）。
- RNG_SIGNER=ON 业务链路仍未接入；CI 已加 ON 配置编译检查防漂移。
- 备份页面 UI 入口延后（见 §四）。

## 十五、里程碑 B：RNG & Serial Supply Reliability 1.0

审计确认里程碑 A（钱包）已冻结于 R35.6（4cd1114 + f974b58 维护修复），
本轮按独立里程碑 B 修复 TRNG / 串口供数链路的三个 P2 与一项传输保护增强。

### 修复清单

- **P2-1 固件错误计数**（rng_service.c）：`g_rng_bad++` 从函数末尾移入
  "未知命令" 分支——合法 `$?PING` / `$?RND[,1]` 不再计协议错误；硬件 RNG
  故障仍由 `g_rng_err` 单独统计，两者正交。`$?STAT` 错误字段恢复可信。
- **P2-2 主机严格响应校验**（slot/entropy.py）：`H743Link.read()` 强制
  "设备声明长度 m == 请求长度 n"（不再 `max(1,min(m,REQ_CAP))` 静默钳制）；
  头帧必须严格 `$!RND[1],...*HH\r\n`（无多余字符、恰一个 CRLF）；v1.1 校验
  序号回显 + 负载 CRC32，任一不符整批丢弃；每轮异常后 `reset_input_buffer()`
  清理残帧。旧固件不认识 v1.1 请求（回 `$!ERR` 或 v1.0 头）自动降级 1.0。
- **P2-3 HTTP 并发取数**（trng_server.py）：`/rnd` 改为原子预留——同一把
  `_lock` 内判断 `len(_buf) >= n` 并一次性取整块，不足则等待；超时仍不足
  返回 **503**，绝不以 200 返回短数据。
- **协议 1.1 负载完整性**：请求 `$?RND1,<n>,<seq>` → 响应头回显序号 +
  负载后附 4 字节 CRC32 LE（标准 0xEDB88320，与 Python zlib 同口径）；
  固件内本地 CRC 实现避免依赖 RNG_SIGNER 条件编译模块。v1.0 路径完全兼容。

### 测试：rng_reliability_test.py（RNG-01..08，11 项全绿）

RNG-01 合法命令不计数；RNG-02 非法命令准确计数；RNG-02b 旧版本对照
（合法命令曾被误计）；RNG-03 请求512/响应报256 拒绝；RNG-04 头校验错误
拒绝重试；RNG-05a/b 负载 CRC 正确交付 / 错误丢弃重试；RNG-07 残帧清理；
RNG-06/06b 并发原子预留 / 旧版本对照；RNG-08 缓冲不足 503。已加入 CI
python-tests job。fw_protocol_sim 的 parse_rnd 同步支持 v1.1 解析。

### 固件构建产物

固件源码改动后已用 CI 同版工具链（Arm GNU 14.3.Rel1）重编译，
`firmware/prebuilt/rng_dongle-1.0.bin` 更新为 SHA-256 `7ef14583...`，
`SHA256SUMS.txt` 同步更新；本地校验 CI 的 actual/expected 比对逻辑通过，
RNG_SIGNER=ON 配置亦编译通过。

### 边界

CRC 只保证传输完整性，不证明 TRNG 熵质量；随机源健康仍依赖 H743 硬件
状态、健康门闩与独立熵审计。CI 不能替代真实 H743/CH340 物理链路验收。

### 真机验收（独立记录，见 docs/HARDWARE_ACCEPTANCE_RNG.md）

2026-12-22 在真实 STM32H743VIT6 + CH340（COM9）上实跑：
- `$?PING/$?VER/$?STAT` 正常（门闩 1、RNG 错误 0）；`fw_flash_smoke.py` 4 次 16384 B，
  0 错帧，9.6 KB/s，熵 7.9888~7.9898（=16KB 有限样本理论期望）、卡方 z∈[-0.99,+1.58]。
- `fw_fault_injection.py` A 矩阵 8/8 通过；B 矩阵跳过（板上生产固件无 `$?FI`）；
  C 矩阵（SWD 复位）因 FireDAP 探针 USB 打不开而失败（脚本已改为如实记录，不再静默通过）。
- 真机发现并修复：旧固件对 `$?RND1,...` **静默无应答**（非 `$!ERR`）→ 主机降级条件
  补充空帧判定（RNG-09）；`fw_flash_smoke.py` 熵阈值改为有限样本期望判定。
- 新固件（协议 1.1 + g_rng_bad 修正）因探针打不开未能烧录，真机 v1.1 路径待验证；
  新主机代码对旧固件 1~4096 B 取数全精确、自动降级 v1.0；新桥 `/rnd` 10 并发×4096
  全部 200 且长度精确、无短数据。

## 十六、RNG & Serial Supply Reliability 1.0 收尾（P2-1 / P2-2）

评审确认里程碑 A 已冻结、里程碑 B 接近交付，仅两项边界问题在正式冻结 RNG 1.0
前处理（无资金安全级 P1，不推翻架构）。

### P2-1 固件十进制解析 32 位溢出

- 问题：`rng_service.c` 旧实现只判 `value > 429496729`，当 `value == 429496729`
  且下一位 > 5 时 `value*10+digit` 在 uint32 上回绕——`$?RND,4294967297` 得 1、
  `$?RND1,1,4294967296` 序号回绕为 0，非法输入可能被接受。Python 桩用任意精度
  整数，CI 全绿却无法暴露 C 侧溢出。
- 修复：新增 `firmware/rng_dongle/vendor/src/rng_parse.h`，v1.0 / v1.1 共用同一份
  严格解析 `rng_parse_u32_dec()` / `rng_parse_request()`；乘 10 前同时检查
  `v > UINT32_MAX/10 || (v == UINT32_MAX/10 && d > UINT32_MAX%10)`，溢出即失败、
  绝不推进或回绕。`rng_service.c` 两个命令分支改用该解析器，行为（空数字/非数字/
  尾随字符/越界/多余字段一律 `$!ERR + g_rng_bad++`）保持不变。
- 测试：`tools/verify/rng_parse_host_test.c` 直接编译固件同一份 `rng_parse.h`
  （32 项断言，`-Wall -Werror`），覆盖 RNG-10（旧协议长度溢出）、RNG-11（v1.1 长度
  溢出）、RNG-12（v1.1 序号 > UINT32_MAX）与合法边界 `seq=4294967295`、前导零等；
  `rng_reliability_test.py` 同步增加 Python 桩断言及旧实现回绕对照（4294967297 → 1）。
  该主机测试已加入 CI `python-tests` job。

### P2-2 协议 1.1 能力协商（替代超时猜测降级）

- 问题：此前 `read()` 遇到空帧/`$!RND,` 头即推断旧固件并**永久**降级 v1.0；
  若 1.1 固件偶发丢帧，后续所有请求会悄悄失去序号回显 + CRC32 保护。
- 固件：`main_dongle.c` 的 `FW_TAG` 升级为 `RNGDONGLE-1.1`，`$?VER` 返回
  `$!VER,RNGDONGLE-1.1`（明确声明支持 `$?RND1` + CRC32）。
- 主机（`slot/entropy.py`）：协议版本只在 `open()` 阶段由 `_negotiate_proto()`
  查询 `$?VER` 决定——`RNGDONGLE-1.1`（major=1, minor≥1）→ v1.1；
  `RNGDONGLE-1.0` → v1.0；VER 连续空帧但 `$!PING` 仍在线 → 旧固件不实现 VER → v1.0；
  VER 应答畸形或空帧且 PING 也无应答 → 通信异常，放弃本次连接（重连再协商），
  不猜版本。`read()` 彻底移除自动降级：运行期空帧/错帧/旧格式头只重试至失败，
  `proto` 保持不变。`/status` 增加 `proto` 字段便于观测。
- 测试：`rng_reliability_test.py` 的 RNG-09 改为 6 项协商用例（旧固件无 VER 但
  PING 在线 → 1.0；1.1 标识 → 1.1；1.0 标识 → 1.0；VER 空帧且 PING 无应答 → 拒绝；
  畸形 VER → 拒绝；协商 1.0 后取数成功），新增 RNG-13（v1.1 运行期空帧 / 收到
  v1.0 头 → 失败但 `proto` 仍为 1.1，不降级）。

### 交付与验证

- 固件重编译（Arm GNU 14.3.Rel1，与 CI 同版）：默认构建 FLASH 4284 B、
  `RNG_SIGNER=ON` 构建 FLASH 10100 B 均通过（-Wall -Werror）；更新
  `firmware/prebuilt/rng_dongle-1.0.{bin,elf}` 与 `SHA256SUMS.txt`
  （bin SHA-256 `b2c9746c...`），CI 哈希比对逻辑一致。
- 全量回归：rng_reliability_test 31 项、fw_protocol_sim 4000 轮、rng_parse_host_test
  32 项、钱包 IDB 141、FI 215、e2e 48、core 14、bj 36、baccarat 11、fairness 18、
  seal_auth 15、capacity 2、signer host test、rng_audit 全部通过；CI 三 job 全绿。
- 冻结：**RNG & Serial Supply Reliability 1.0** 以本收尾提交为软件冻结基线；
  硬件验收独立记录见 `docs/HARDWARE_ACCEPTANCE_RNG.md`（首轮真机 v1.0 已通过；
  探针恢复后第二轮已烧录新固件：`$?VER` → `RNGDONGLE-1.1`、主机 `proto=1.1`、
  v1.1 序号/CRC32 取数通过、溢出请求 `$!ERR` 且 g_rng_bad 精确 +3、
  C 矩阵 SWD 复位 3/3 通过；第三轮烧录 `-DRNG_FAULT_INJECTION=ON` 测试固件后
  B 矩阵 15/15 通过（注入失败/门闩关闭/重自检恢复/RNGEN 停摆/恢复），
  完整 A+B+C 共 26/26 通过，跑完已回刷生产固件）。

## 十七、RNG 里程碑 B 正式冻结记录（RNG & Serial Supply Reliability 1.0）

评审确认 P2-1 / P2-2 已修复并经真机验证，未发现 P0/P1/新 P2，里程碑 B 可以结束。

- **冻结基线**：`afbbd72b`（98d0bfc 修复 → 58e377a 第二轮真机 → afbbd72 第三轮真机）。
- **冻结范围**：RNG & Serial Supply Reliability 1.0——固件随机源 → 串口协议
  （v1.0/v1.1 能力协商 + 序号 + 负载 CRC32）→ 主机严格校验 → HTTP 完整供数 →
  故障拒绝 → 自检恢复 → 真机验收 → CI 回归，闭环完成。
- **CI 证据**：Run #71 三个 job 全部 success；固件普通与 `RNG_SIGNER=ON` 均编译
  通过且产物哈希与预编译镜像一致；fw_protocol_sim 4000 轮、rng_reliability_test
  31 项、rng_parse_host_test 32 项及钱包/故障注入/端到端/容量测试全绿。
- **真机证据**：第二轮协议 1.1 取数/溢出拒绝/SWD 复位通过；第三轮
  `RNG_FAULT_INJECTION=ON` 测试固件 B 矩阵 15/15 通过，A+B+C 共 26/26 通过，
  跑完回刷生产固件并确认 `$?FI` 无应答。
- **后续约定**：不再新增 RNG-14/RNG-15 等测试编号，不扩展随机数供数架构；
  后续若发现问题按维护模式修复，不重新开启 B 里程碑。

### 已如实记录的边界（非阻塞）

1. 预编译文件名 `rng_dongle-1.0.{bin,elf}` 为历史产物名，与固件 `$?VER`
   （`RNGDONGLE-1.1`）命名不一致；保留文件名以兼容 CI 哈希校验与烧录脚本，
   版本以 `$?VER` 为准，已在 `CMakeLists.txt` 与 `flash_dongle.sh` 注明。
2. HTTP `/rnd` 缓冲不足 503 路径目前由模型测试覆盖（RNG-06/08），尚未直接对
   真实 Handler 做完整失败路径注入，属可继续增强项。
3. 16 KB 采样熵/卡方统计只验证供数链路与健康门闩，**不等于最小熵评估，也不
   是 SP 800-90B 认证**；不得将统计结果宣传为随机源安全认证。

### 维护清理

- `tools/verify/signer_host_test.c` 长消息测试原 `memcpy(..., 87)` 多读字面量
  末尾 1 字节（gcc `-Wstringop-overread` / `-Warray-bounds`）；改为 `sizeof`
  推导长度，消除告警并修正越界读取，主机测试结果不变。
- README 中英文同步（独立文档维护提交）：协议更新为 1.1 能力协商（v1.0 仅兼容旧固件）；
  在线直供与离线 DRBG 两条链路分开描述；固件体积 4,284 B / 吞吐 9.6 KB/s / 烧录
  2.45 s 更新为最新实测，删除未复测的「复位到 PING 3 ms」；随机映射区分老虎机
  `byte % 64` 与其余游戏 16 位拒绝采样；DRBG 改述为「每次 generate() 后 rekey +
  可用新熵时重播种」；统计口径区分工具能力、16 KB 真机样本与 CI os.urandom 自证，
  明确不等同最小熵 / SP 800-90B；英文 README 补齐运行模式矩阵、strict/退款/认证边界；
  增加冻结基线与历史预编译文件名说明；Python 环境改为通用 3.12 + requirements.txt。
