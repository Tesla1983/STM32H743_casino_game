# R33 第二十七轮审计：钱包可靠性与恢复能力

> 评审输入：外部评审建议将威胁模型从「抗专业攻击者」调整为「单人自用、板子自保管下的数据可靠性」。
> 本轮采纳其主线结论：**数据可靠性 > 堆叠密码学功能**。真机断电测试按用户指示不做。

## 一、本轮目标与评审采纳结论

| 评审建议 | 结论 | 落地 |
| --- | --- | --- |
| Root Marker 写入成功+读回验证才删原始分块 | 采纳（必须） | R33-1 |
| 完整钱包备份与恢复 | 采纳（必须） | R33-2 |
| 过期策略分级：信任锚钥过期不硬拒 | 采纳（部分：外来钥保持 fail-closed） | R33-3 |
| RNG_SIGNER 默认 OFF | 采纳（业务未接入，避免无用首启擦写） | R33-4 |
| 链接脚本保留密钥扇区 | 采纳 | R33-4 |
| 真机断电恢复测试 | 用户明确不做 | 跳过 |
| V3 强哈希认证链 | 暂缓（hash128 继续承担内部指纹，不宣传为抗碰撞） | 不做 |

## 二、R33-1 Root Marker 写入门禁（core/wallet.js）

评审指出的窗口（master 445134e 属实）：

```
_sealManSave() → _sealRootBump() 吞掉 setItem 异常 → 仍返回 true
→ _legacyOffloadSealSegments() 删除原始封存分块
→ Root Marker 实际没写上 → 台账键再丢失时被误判「从未外置」
```

修复：

1. `_sealRootBump(kind, man)` 改为返回 boolean：`setItem` 异常或**读回不一致**一律 `false`。
2. `_sealManSave` 两个分支（单体/分页）在 Root Marker 写入前 `bak(_sealRootKey(kind))` 纳入备份，
   `_sealRootBump` 失败 → `throw` → 走既有 `rollback()` → 返回 `false`。
3. 调用方既有闸门生效：`_legacyOffloadSealSegments` 对 `_sealManSave` 返回 `false`
   回滚台账并返回 `manifest_write_failed`，**不删任何原始分块**。

故障注入：FI-88（拦截 `slot_sealroot_*` 写入）断言：外置失败 `manifest_write_failed`、
原始分块保留（重导入全部 skipped）、root marker 未写坏。**177→178 项通过。**

## 三、R33-2 完整钱包备份与恢复

评审正确指出 `Store.snapshot()` 只是钱包镜像同步（accounts/txns/log/settlements 四表），
不覆盖封存索引、归档冷表、winMarks、sealAuth 等 15 个 store。

### IDB 后端（core/idb_store.js）

- `Store.fullBackup()`：遍历**全部** object store（`db.objectStoreNames`，不做结构假设，
  未来新增 store 自动覆盖），导出全部键值 + 每 store 计数 + `hash128` 串联指纹 `sha`。
- `Store.restoreFullBackup(bk)`：proto/清单校验 → 备份内 store 必须全部存在于当前库
  （缺失 = 版本不匹配，`store_missing:<name>` 拒绝）→ 清库 → 写回 → 读回实测计数。
  **关键修复**：keyPath store（`txns`/`winEvents`/`txnsArchive`，键在 value.id）不能
  `put(v, k)` 显式传键——会抛 DataError 使整个事务 abort；只有 out-of-line store 传 `row.k`。

### legacy 后端（core/wallet.js）

- `exportWalletBackup()`：`slot_*` 前缀全键快照（同样不做结构假设）+ hash128 指纹。
- `importWalletBackup()`：逐键写回+读回一致；失败按 undo 链回滚（不留半写）。

### Wallet 编排（core/wallet.js）

- 恢复后 fail-closed 校验：任一 store 实测计数与备份不一致 → `count_mismatch`（列出差异）；
  `store_missing:` 与 `bad_backup` 错误码从 Store 层透传。
- 恢复是**覆盖式**（备份内键覆盖当前值，备份外键保留），调用方页面须显式确认后调用。

### 测试（wallet_idb_test.html R33-b1..b7 / fault_injection_test.html FI-89a..d）

- 全库导出 proto/清单/sha；热表、幂等回执、封存段头/台账均入备份；外置后余额守恒。
- 覆盖恢复后计数一致、余额一致、身份密钥随备份恢复。
- 坏备份 `bad_backup`、未知 store `store_missing` 拒绝；恢复失败路径钱包仍可用。
- legacy：全键导出/覆盖恢复/坏备份/写失败回滚（余额可查）。
- **106/106 + 182/182 全绿。**

## 四、R33-3 过期策略分级（core/wallet.js + core/idb_store.js）

评审正确指出：30 天硬过期会挡住自己半年后恢复历史档案，且 `Date.now()` 不是可信时间源。

新语义（`_legacySealAuthDecision` / `Store._sealAuthDecision`）：

- 验签通过 + **信任锚验证通过**（设备密钥或已固定公钥）→ 过期仅降级为结果里的
  `expired: true` 标记，导入继续 `verified`（历史档案可恢复）。
- **外来钥**（无信任锚）：过期保持 `expired_auth` fail-closed，`allowUntrusted` 不放宽
  （新鲜度对不可信来源是硬门槛；exp 在签名消息内不可篡改）。
- `verifySealBundle` 的 `authExpired` 标注保持不变。

附带改进：`sealSignBundle(bundle, opts)` 支持 `opts.expMs` 自定义有效期（默认 30 天）。

测试：FI-87a 更新语义说明（外来钥过期仍拒）、FI-87b 新增（信任锚钥过期包 verified 导入 +
外来钥过期包双向拒绝，`Date.now` 前移注入）、R32-id13 改为分级语义断言。

## 五、R33-4 固件签名器降级 + 密钥扇区保留

- `CMakeLists.txt`：`RNG_SIGNER` 默认 **OFF**（业务导出仍是 JS 软签，签名器未接入业务链路；
  避免未使用的签名器首启时执行密钥 Flash 擦写）。`-DRNG_SIGNER=ON` 保留完整启用路径，
  ON 版重新交叉编译通过（9368B < 16KB 门禁）。
- `stm32h743_dongle.ld`：应用区 2MB→**896KB**（止于 0x080D_FFFF）；0x080E0000–0x080FFFFF
  （bank1 末扇区 SNB=7）为签名器密钥保留区，声明 `__KEY_SECTOR_START__/END__` 符号并
  `ASSERT` 边界。两种配置在新区划下编译通过（OFF=3548B / ON=9368B）。
- `firmware/prebuilt/`：更新为默认 OFF 版镜像；清空重建哈希一致（`c619d060…`）可复现。

## 六、回归与 CI

本地全绿：core 14 + bj 36 + baccarat 11 + fairness 18 + seal_auth 15 + FI **182** +
wallet_idb **106** + e2e 48 + pages_load + capacity 2 + reseed 12 + fw_sim 4000 轮 PASS +
py_compile + JS 语法检查；固件双配置交叉编译 0 告警 + prebuilt 可复现。

**既有失败如实记录**：`dice_browser_smoke` 本机 3/7 失败（退款链路，失败细节随运行变化）。
stash 验证（R33 改动剥离后同样失败）确认**非本轮引入**，R32 提交（445134e）时本机已存在；
R32 CI #54 同一脚本 7 项全过。判据以 CI 为准。

CI 新增步骤：无（dice 冒烟已有；备份恢复跑在 wallet_idb/FI 冒烟内）。

## 七、已知边界（如实陈述）

- **真机断电恢复测试未做**（用户指示跳过）；H743 Flash 寄存器序列仍未真机联调。
- IDB 备份恢复后如需「切换正式钱包前的临时库校验」，目前实现为「同库覆盖恢复 + 全量
  计数/指纹比对 + 余额非负校验」；独立临时库沙箱校验未实现（需多 DB 实例编排，收益有限）。
- legacy 备份恢复为覆盖式合并（备份外键保留），非全库原子替换。
- 完整备份**不含** H743 设备端密钥（R33-4 起签名器默认 OFF，设备密钥不存在）；
  IDB 的 sealAuth 设备密钥随备份导出（seed 明文，见 R31/R32 边界）。
- Ed25519 恒定时间实现、JTAG/SWD 读保护、串口挑战认证：按评审结论暂不投入。
- dice_browser_smoke 本机 3/7 失败为既有环境问题，待后续轮次定位（与 R33 无关）。
