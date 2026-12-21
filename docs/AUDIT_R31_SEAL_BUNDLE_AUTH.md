# R31 第二十五轮审计：段包真实性认证（Ed25519 签名 + 信任锚）

## 一、评审核实

| 项 | 核实 | 处理 |
|---|---|---|
| P2 段包外部真实性：hash128 非签名 | 属实：`hash128` 是纯函数摘要，任何人可对篡改后的段包重算 `digest/chain/bundleDigest`，故只能证明「内容自洽」，不能证明「谁签出」 | 新增真实性层：**Ed25519 签名 + 信任锚**；`hash128` 明确退居完整性层 |

分层约定（R31 定稿）：

- **完整性（hash128）**：段摘要、链、`bundleDigest`、`bundleId`、`bloomDigest`、`offCommit` —— 证明「包内内容未被改动且自洽」，不证明来源。
- **真实性（Ed25519）**：`bundle.auth` —— 证明「该包由 `auth.pub` 对应私钥签出」，由钱包层用**信任锚**（本机设备密钥 / 已固定公钥）判定是否可信。
- 二者**互不替代**：去掉签名不破坏完整性；重算全部 hash128 无法伪造签名。

## 二、实现要点

### `core/seal_auth.js`（新增，纯 JS 无依赖，`CasinoCore.SealAuth`）

- **SHA-512**：BigInt 实现；K/H 常量由质数平方根/立方根整数运算（`iroot` + 试除质数表）现场生成，避免手抄常量出错；覆盖 111/112/113/128 分块边界与 UTF-8（含代理对）。
- **Ed25519（RFC 8032 §5.1）**：extended twisted Edwards 坐标（`ptAdd / ptDouble / ptMul / ptEncode / ptDecode / ptEq`）；`decodePoint` 用 `recoverX` 且拒绝 `sign=1 且 x=0` 的非规范点；验签严格 `S < L`；hex 严格小写。
- **段包消息**：`authMessage(b) = "casino-seal-bundle-auth|v1|" + kind + "|" + fromSeq + "|" + toSeq + "|" + bundleId + "|" + bundleDigest`。
- **`bundle.auth` 结构**：`{ alg:"ed25519", v:1, pub(64hex), keyId(16hex = sha512(pub)[0..8]), sig(128hex), t }`。
  **`auth` 不入 `bundleCanonical`/`bundleDigest`**（否则签名递归依赖自身），仅由 `verifyAuth` 与 `verifyBundle` 的追加检查负责。
- **导出 API**：`ALG, V, MSG_PREFIX, sha512Hex, isHex, hexToBytes, bytesToHex, randomSeedHex, seedFromEntropyHex, pubOf, keyIdOf, signMessage, verifyMessage, authMessage, signBundle, verifyAuth, trustedOf`。
- **随机性**：`randomSeedHex` 只用 `crypto.getRandomValues`，无 CSPRNG 返回 `null`（**绝不退回 `Math.random`**）；`seedFromEntropyHex` 接受外部 32 字节熵（未来 H743 TRNG 接入点），校验 `pubOf` 可派生后返回 `{seed, pub, keyId}`。

### `core/seal_segments.js`

- `sealAuthMod()`：探测 `CasinoCore.SealAuth`，缺失即 fail-closed。
- `verifyBundle(b)` 追加：`b.auth != null` 时要求 `SealAuth` 存在且 `verifyAuth` 通过，错误码前缀 `auth_`（`auth_alg / auth_v / auth_pub / auth_sig / auth_key_id / auth_t / auth_sig_bad`），模块缺失 → `auth_unavailable`。
- 未签名包 `verifyBundle` 仍 `ok:true`（兼容旧包），**是否接受未签名包由钱包层决定**。
- 新增导出 `verifyBundleAuth(b)`：只回答「确由 `auth.pub` 签出」，不涉及可信判定。

### `core/wallet.js`（legacy 后端）

- 存储键：`slot_sealauth_key` = `{v:1, alg, seed, pub, createdAt}`（设备密钥），`slot_sealauth_trust` = `[pub...]`（信任锚）。
- `_legacySealKeyRead`：读回严格校验 `pubOf(seed) === pub`，不一致/损坏 → `bad_key_record`（**fail-closed，不静默换钥匙**；仅清除记录后才可能重新生成）。
- `_legacySealEnsureKey`：无 CSPRNG → `no_csprng`；写入后读回校验。
- `_legacySealAuthDecision(bundle, opts)` 真实性闸门：
  - 未签名 → `unsigned_bundle`（`opts.allowUnsigned === true` 放宽，结果 `auth:"unsigned"`）；
  - 结构/验签失败 → `invalid_auth`（同时 `verifyBundle` 已先以 `auth_*` 拦为 `invalid_bundle`）；
  - 公钥非本机设备密钥且不在信任列表 → `untrusted_key`（`opts.allowUntrusted === true` 放宽 → `auth:"untrusted"`）；
  - 通过 → `auth:"verified"`, `authPub`。
- **导出即签名**：`_legacyExportSealBundle` 验证通过后按 `opts.sign !== false` 用设备密钥签名（`sign:false` 仅供工具/兼容）。
- `importSealBundle(bundle, opts)` / `offloadSealSegments(kind, bundle, opts)` 走闸门并透传 `opts`，成功结果带 `auth`、`authPub`。
- 新增 Wallet API：`sealIdentity()`、`sealTrustKey(pub, label)`、`sealTrustedKeys()`、`sealSignBundle(bundle)`（去 `auth` → `verifyBundle` → 设备密钥签）。
- `verifySealBundle` 结果附 `auth:"none"|"valid"|"invalid"`、`authPub/authKeyId/authErrors`。

### `core/idb_store.js`

- `DB_VER` 10 → 11；`onupgradeneeded` 新增对象存储 `sealAuth`：
  `"device"` → `{v, alg, seed, pub, createdAt}`；`"trust:<pub>"` → `{pub, keyId, at, label}`。
- `Store.prototype.sealIdentity()`（readwrite 事务 get→按需 put，损坏 → `bad_key_record`）、`sealTrustKey(pub,label)`（游标精确统计 `trust:` 前缀条目数作为 `trusted`）、`sealTrustedKeys()`、`_sealAuthDecision(bundle,opts)`、`_sealSignForExport(bundle)`。
- `exportSealBundle` 尾部 `.then(out => out.ok && opts.sign !== false ? self._sealSignForExport(out.bundle) : out)`。
- `offloadSealSegments(kind,bundle,opts)` / `importSealBundle(bundle,opts)`：先验签闸门再执行原逻辑（`new Promise` 适配），成功返回附 `auth/authPub`。
- 与 legacy 侧闸门语义完全一致（同错误码、同放宽开关）。

### 页面脚本顺序

`slot_machine.html / baccarat.html / blackjack.html / dice.html / texas_holdem.html` 及 4 个测试页（`capacity_stress_test / e2e_harness / fault_injection_test / wallet_idb_test`）均在 `seal_segments.js` 之前引入 `core/seal_auth.js`。

### 校验/CI 脚本

- `tools/verify/js_syntax_check.py` 的 `js_modules` 加入 `core/seal_auth.js`。
- `tools/verify/core.test.js` 加载清单加入 `seal_auth.js`。
- `.github/workflows/ci.yml` js-tests 新增步骤：`bash tools/verify/ci_runner.sh "段包真实性" node tools/verify/seal_auth.test.js`。

## 三、测试

### `tools/verify/seal_auth.test.js`（12 通过 / 0 失败）

1. SHA-512 空串/`abc` 已知向量；
2. SHA-512 与 Node `crypto` 一致（长度 0..300，覆盖 111/112/113/128 分块边界）；
3. UTF-8（2/3/4 字节与代理对）一致；
4. RFC 8032 TEST 1 / TEST 2 / TEST 3（公钥派生、签名、验签、错消息拒绝）；
5. 与 Node `crypto(ed25519)` **双向互操作**；
6. 严格性：错公钥、篡改签名、非法输入、非规范 S、大写 hex 一律拒绝；
7. 随机种子 / 外部熵校验（`randomSeedHex` 64hex 且 `pubOf` 稳定；`seedFromEntropyHex` 非法返回 null）；
8. 段包语义：`makeBundle` 未签名 → `verifyBundle` 完整性通过；`signBundle` 后 `verifyBundle` 与 `verifyAuth` 均通过；**`auth` 不改 `bundleDigest/bundleId`**；
9. 篡改记录/链 → 完整性失败；重算 `bundleDigest` 后沿用旧签名 → 完整性绿但 `auth_sig_bad`；改 `pub` → `auth_key_id`；改 `alg` → `auth_alg`；
10. 攻击者自洽自签包（完整性与验签都通过）→ 必须由信任锚拦下（测试中验证为 `untrusted`）；
11. 损坏 `auth` 结构 → 拒绝（`auth_unavailable`/结构错误）。

### `tools/verify/fault_injection_test.html` 新增 FI-86 组（**175 通过 / 0 失败**，较 R30 的 170 增 5 组）

- **FI-86a** 设备身份/导出即签名（legacy + IDB）：密钥持久稳定；导出包带 Ed25519 签名且外部仅凭公钥可验；`auth` 不入 `bundleDigest`。
- **FI-86b** 真实性闸门（IDB）：未签名 → `unsigned_bundle`；篡改签名/记录 → `invalid_bundle`（fail-closed）；`allowUnsigned` 显式放宽后可外置/恢复；`sealSignBundle` 可补签。
- **FI-86b2** 伪造包：hash128 完整性与自签名均通过，但公钥未固定 → `untrusted_key` 拒收；`allowUntrusted` 标记 `untrusted`；`sealTrustKey` 固定后 `verified`，且不改变本机设备密钥。
- **FI-86c** 跨设备：B 未固定公钥 → `untrusted_key`；固定后 `verified`；密钥记录损坏 → `bad_key_record`（不静默换钥匙），清除损坏记录后恢复可用。
- **FI-86d** legacy 侧闸门：未固定公钥 → `untrusted_key`、未签名 → `unsigned_bundle`；`allowUntrusted` → `untrusted`；固定后 `verified`。

### 本地全量回归（本轮改动最终态）

| 项 | 结果 |
|---|---|
| `seal_auth.test.js` | 12 / 0 |
| `core.test.js` | 14 / 0 |
| `bj_engine.test.js` / `baccarat_engine.test.js` / `fairness.test.js` | 36 / 0、11 / 0、18 / 0 |
| `js_syntax_check.py` | 17 个模块 + 5 页面全部 OK |
| `fault_injection_smoke.mjs` | 175 / 0 |
| `wallet_idb_smoke.mjs` | 82 / 0 |
| `e2e_tabs_smoke.mjs` | 48 / 0 |
| `capacity_stress_smoke.mjs` | 2 / 0 |
| `dice_browser_smoke.mjs` | 7 / 0 |
| `pages_load_smoke.mjs` | 五页全部无异常 |

性能：20 次签名 + 20 次验签约 105ms（≈5ms/次，纯 JS BigInt）。

## 四、边界与后续（必须如实告知）

1. **未连接 H743 真机**：全部为纯 JS 钱包/协议/测试改动，固件未动。真正的硬件信任根（私钥不出芯片、由 H743 外部签名器签包）尚未接入；`seedFromEntropyHex` 已留出「外部熵 → 密钥」入口。
2. **非常量时间**：纯 JS 大数运算不是常量时间实现，不具备抗本地侧信道能力。适用于「离线备份/导入时验证来源」场景，不适用于对侧信道敏感的对抗环境。
3. **密钥存储为明文种子**：legacy 的 `localStorage["slot_sealauth_key"]` 与 IDB `sealAuth["device"]` 均以明文 `seed` 保存。浏览器同源脚本（含 XSS）可读取并冒用设备身份。这是当前纯前端方案的**候选威胁面**，需 WebCrypto 不可导出密钥（当前 Ed25519 在旧浏览器/文件协议下不可用）或硬件签名器才能闭环。
4. **信任锚为 TOFU 模型**：首次跨设备导入必须由用户**带外核对 `keyId`（sha512(pub) 前 8 字节）** 后调用 `sealTrustKey`；未固定即拒收（fail-closed）。`keyId` 是公钥指纹，不是安全信道。
5. **重放/时间语义**：`auth.t` 为签名时间戳，**不参与签名消息**，也不做新鲜度校验。需要防重放/有效期时应扩展 `authMessage` 并把时间纳入验证规则（需同时升级 `v`）。
6. **兼容开关**：`allowUnsigned` / `allowUntrusted` 仅为显式兼容开关，默认一律 fail-closed；开启时结果明确标记 `auth:"unsigned"` / `"untrusted"`。
7. **旧包兼容**：R31 之前导出的未签名段包仍可 `verifyBundle` 通过完整性，但默认在导入/外置时被 `unsigned_bundle` 拦下，需用户显式放宽或经 `sealSignBundle` 补签。
8. **可能的后续**：`pubOf` 结果缓存（重复导出/验签提速）、`wallet_idb_smoke.mjs` 补充身份 API 断言、H743 真机签名器与硬件密钥存储。

## 五、提交与 CI 结论

- 提交：`c247221`（R31 第二十五轮审计：段包真实性认证（Ed25519 + 信任锚）），已推送 `origin/master`。
- 说明：`docs/` 在 `.gitignore` 中（第 45 行），本文件与 R30 文档一样仅本地留存、不随仓库推送。
- CI run #53（id `50803019156`，`c247221`）三项任务全部 **success**：
  - `JS 单测 / 五页语法 / 浏览器冒烟`：success（12:42:10–12:45:50，含新增步骤「段包真实性（Ed25519 / RFC 8032 互操作与段包验签）」success）；
  - `固件交叉编译（STM32H743 RNG dongle）+ 预编译镜像校验`：success（12:42:10–12:42:28）；
  - `Python 语法与审计自证`：success（12:42:12–12:42:24）。
