# R30 第二十四轮审计：封存索引完整性与台账治理

## 一、评审核实

| 项 | 核实 | 处理 |
|---|---|---|
| P1 台账记录丢失被当作「从未外置」 | 属实：IDB `sealOffLookup` 在 `sealManifest` 为 `undefined` 时直接 `miss`；legacy `_sealManRead` 在键缺失时视为全新 | 双向缺失检测（见下） |
| P1 IDB 未利用 `sealSegments` 交叉验证 | 属实：查询只读 `sealManifest` | 查询事务加入 `sealSegments`，校验段头数 == 台账段数，并逐段核对 offloaded 段头的 state/digest/bloom/bloomDigest/chain |
| P1 外置状态可静默降级 offloaded→frozen | 属实：链只承诺 digest，不含 state | 新增 `offCommit`（外置集合 {seq, chain} 承诺）+ `state_downgraded` 检测，纳入 `verifyManifest` 与查询 |
| P1 布隆位损坏（格式仍合法）不检出 | 属实：`validHex` 未做严格十六进制检查，bloom 未纳入承诺 | 每段 `bloomDigest = hash128("bloom|kind|seq|bloom")`；严格 `[0-9a-f]`；`bloomParamOk` 校验 k 与 bits 预算；`bloom_corrupt/bad_bloom/bloom_param` → `unavailable` |
| P2 布隆命中应标 possible_archived | 属实：命中直接当已结算 | 命中哨兵加 `possible:true`（`already:"archived"` 语义不变，仍 fail-closed）；新增 `bundleFind` 从段包精确确认 |
| P2 manifest 单键过大（legacy） | 属实：500 段约 1.18MB 存单键 | legacy 台账分页：>64 段拆为 `slot_sealman_<kind>_p<n>`（页带摘要），根键仅存页索引/承诺；≤64 段维持单体兼容 |
| P2 段包外部真实性 | 属实：hash128 非签名 | 文档明确仅完整性校验；跨设备备份需外部锚（未引入签名） |

## 二、实现要点

### `core/seal_segments.js`
- `bloomMetaStrict/validBloom`：严格十六进制 + 有界缓存（Map，8192 上限）。
- `bloomParamOk`：v2 `k=19` 且 `bits=bloomBitsFor(count)`；v1 兼容 `k=2/1024`。
- `bloomDigestOf`（有界记忆化）、`computeOffCommit`、`verifyCommits`、`stampCommits`、`markOffloaded`、`bundleFind`。
- `freezeSegment/openSegment` 写入 `bloomDigest`；`makeBundle/verifyBundle` 携带并校验 `bloomDigest`。
- `offloadedHit`：`degraded_manifest` / `state_downgraded` / `off_state_mismatch` / `no_off_commit` / `bad_bloom` / `no_bloom_digest` / `bloom_corrupt` / `bloom_param` → `unavailable`。
- `verifyManifest` 追加 commitments 检查。

### `core/wallet.js`（legacy）
- 外置根标记 `slot_sealroot_<kind>`（`off` 只增不减）：台账键缺失 + 根标记 `off>0` → `corrupt/lost` → `unavailable`；`_sealManLoad` 重建标 `degraded`。
- 台账分页：`SEALPAGE_SEGS=64`；`_sealManSave` 先备份再写页/根，读回校验失败整体回滚；`_sealManRead` 逐页校验摘要/序号连续性/segCount。
- `_sealManSync` / 导入：自愈恢复 frozen 时重算 `offCommit`；缺失承诺补齐，既有承诺冲突保持 `degraded`。
- 命中哨兵与结果透传 `possible`。

### `core/idb_store.js`
- `sealOffLookup(manSt, kind, hash, cb)`：读 `manSt.get(kind)` + `sealSegments` 范围计数：
  - 台账缺失 + 段头非空 → `unavailable(manifest_missing)`；
  - 台账段数 != 段头数 → `unavailable(seg_manifest_mismatch)`；
  - 逐段核对 offloaded 段头 → `unavailable(seg_head_mismatch@seq)`。
- 所有含 `sealManifest` 的查询/写事务补 `sealSegments` 作用域并绑定 `manSt.__segSt`（17 处）。
- `syncSealSegments/importSealBundle`：台账缺失但段头存在 → `degraded`；补齐/固化承诺。
- `offloadSealSegments` 用 `SS.markOffloaded`；导入恢复/修复写回 `bloomDigest` 并重算 `offCommit`。

## 三、测试（fault_injection 170 通过 / 0 失败）

- **FI-85a**：legacy 删除 `slot_sealman_txn`（根标记 off=12）、IDB 删除 `sealManifest` 保留 `sealSegments` → `byId=UNAVAILABLE`、settle/refund `already:"unavailable"`、余额不变；`sealManifest` 重建 `degraded=true` 后仍拒绝。
- **FI-85b**：单字符翻转 → `bloom_corrupt` + `bloom_digest@1`；`g` → `bad_bloom`；k/ bits 不匹配 → `bloom_param`；`bundleFind` 精确命中/未命中；legacy 损坏态拒绝派彩，恢复后 `archived+possible`。
- **FI-85c**：`offloaded→frozen`（保留外置痕迹 → `state_downgraded`；清除痕迹 → `off_state_mismatch`），未知 ID 也 `unavailable` 不退化为 `miss`；legacy 全链路一致。
- **FI-85d**：100/500/1000 段（各 300 条）：构建 1.6s；3000/1200/600 次未知查询 0 unavailable、误命中 1/1/1（<0.5%）、均摊 37/180/387 µs；1000 段台账 2.45M 字符。
- **FI-85e**：legacy 340 轮 `adjustOnceTx`（chunk=2, arcCap=1）→ 70 段自动拆 2 页，根键 390 字符 vs 单体 33,187 字符；坏页 / 根键缺失 → `unavailable` 不派彩，恢复后可写。

全量回归：wallet_idb 82/0、e2e_tabs 48/0、capacity_stress 2/0、pages_load 五页通过、dice 7/0、core/bj/baccarat/fairness 14/36/11/18、`js_syntax_check.py` 全部 OK。

## 四、边界与后续

- 纯钱包/协议/测试改动，未动固件，未连接 H743 真机。
- `hash128` 仍为完整性校验而非签名；跨设备备份/防恶意篡改需外部可信哈希锚或签名。
- IDB 台账仍为单个对象存储记录（R30 仅 legacy 分页）；IDB 侧分页/检查点压缩可作下一阶段。
- `degraded` 台账的人工修复/重建工具尚未提供（当前只能经校验通过的段包导入恢复）。

## 五、CI 失败定位与冒烟去脆化（收尾，提交 00ad7c5 / 383a37b / 0726eeb）

CI run #49（`bcd0e16`）的「JS 单测 / 五页语法 / 浏览器冒烟」为 `failure`，本地六个冒烟与单测全部通过；GitHub job 日志 API 需管理员权限（403），只能看到「exit code 1」。处理如下：

1. **让 CI 自己给出失败用例**（`00ad7c5`）：新增 `tools/verify/ci_runner.sh`，所有单测/冒烟步骤统一经它执行；失败时以 `::error::` annotation 输出 `FAIL` 摘要（annotation 匿名可读），冒烟六项改为「逐项执行 + 汇总退出码」，任何一项失败都不再遮蔽后续项。
2. **消除固定 sleep 造成的慢机器脆性**（`383a37b`）：
   - `slot_machine.html` 把启动链（钱包就绪 → 奖池迁移 → `recoverTx` → 免费转恢复 → 待统计队列补计）存为 promise，末尾暴露 `window.__slotBoot`（成功/失败都 resolve 为字符串，不改任何业务分支）。
   - `e2e_tabs_smoke.mjs` 增加 CDP `Page.loadEventFired` 监听与 `once()`；刷新/导航改为「等新文档 load 事件 → 等 `__slotBoot` 完成 → 再补足原有最小等待窗」；harness 页等 `CasinoCore/E2E` 就绪。快机器行为不变，慢机器不再在恢复完成前断言。
   - 逐用例耗时写入结果，失败行带 `[+18.7s]`；`E2E_TIMING=1` 可全量输出，便于对照 CI 时间线。
3. **定位并修复真实失败用例**（`0726eeb`，CI run #51 的 annotation）：
   `FAIL FI-27b 已结算序号永久不可再认领 — {ok:true, tok:2, ...}`。原因是测试假定并发认领的胜者一定是 `first`，CI 调度下胜者是另一标签页，于是 `first` 上的 `finishBonusSpin("fbfi27",3,"done")` 因 tabId 不符被拒（未结算），第三页再次认领成功属合法行为。属**测试侧竞态，非产品缺陷**：现改为在胜者上下文执行 `finishBonusSpin` 并断言 `ok===true`，再断言后续认领 `already:"settled"`。

**CI 最终结论**（commit `0726eeb`，run 50799471920）：`固件交叉编译` success、`Python 语法与审计自证` success、`JS 单测 / 五页语法 / 浏览器冒烟` success（3m09s）；仅剩 Node 20 弃用 warning。本地同提交：fault_injection 170/0、wallet_idb 82/0、e2e_tabs 48/0、capacity_stress 2/0、pages_load 五页通过、dice 7/0、`js_syntax_check.py` OK。
