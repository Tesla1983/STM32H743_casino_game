# R32 第二十六轮审计：签名有效期 + 身份断言 + H743 真机签名器 + 密钥存储

## 一、任务拆解（用户指令）

> 「继续做 R32，hash128 的签名认证补上有效期，把 wallet_idb_smoke.mjs 中身份相关 API
> 的断言补上，开发 H743 真机签名器，把密钥存储也做出来」

| 子任务 | 内容 | 状态 |
|---|---|---|
| R32-1 | 签名有效期：auth v2（t/exp 入签名消息）+ 过期 fail-closed | ✅ |
| R32-2 | wallet_idb_smoke.mjs 身份相关 API 断言 | ✅ |
| R32-3 | H743 真机签名器协议 + 主机客户端（含模拟桩） | ✅（真机未连，见边界） |
| R32-4 | H743 密钥存储（非导出） | ✅（真机待联调） |
| R32-5 | 全量回归 + 文档 + 提交 + CI 验证 | ✅ |

## 二、R32-1 签名有效期（auth v2）

- `core/seal_auth.js`：新增 `AV2 = 2`（默认签发版本）与 `MSG_PREFIX_V2`；
  `authMessage` 对 v2 包扩展为 `MSG_PREFIX_V2 + base + "|" + t + "|" + exp`——
  **t 与 exp 进入签名覆盖范围**，攻击者改 exp 即 `sig_bad`，无法延长有效期。
- `signBundle(b, seedHex, opts)`：`opts.t`（默认 now）/`opts.exp`（默认 t+30 天，
  `DEFAULT_EXP_MS = 30*24*3600*1000`，须 > t）；`verifyAuth` 对 v2 校验 t/exp 存在且
  为有限数字，结果附 `exp`；新增 `authExpired(b, now)`（v2 且 exp 已过 → true）。
- v1 兼容：旧包按 v1 消息验签，无 exp 不判过期；v1 签名冒充 v2 结构性拒绝
  （v2 要求 exp；补上 exp 后消息前缀变 v2 → `sig_bad`）。
- 过期闸门（fail-closed）：`core/wallet.js` `_legacySealAuthDecision` 与
  `core/idb_store.js` `_sealAuthDecision` 在验签前判 `authExpired` → 错误码
  `expired_auth`，`allowUntrusted` 不放宽；`verifySealBundle` 结果 `auth:"expired"`。
- R32-3 摘要签名改造（同文件，见第四节）：v2 签名对象从消息文本改为
  `authDigest = SHA-512(authMessage) 前 32 字节`（原始字节签），v1 保持原文签不变。

## 三、R32-2 身份 API 断言（wallet_idb_test.html / wallet_idb_smoke.mjs）

新增 R32-id 系列断言（IDB 侧）：`sealIdentity` 持久稳定/结构完整、
`sealTrustKey` 登记与去重、`sealTrustedKeys` 列表、`sealSignBundle` 补签可验、
导出包 `auth` 字段齐全（alg/v/pub/keyId/t/exp/sig）、篡改签名 → `auth:"invalid"`
且错误含 `auth_sig_bad`、信任锚持久化、密钥记录损坏 fail-closed（`bad_key_record`）
与清除后重生成（新 pub，信任锚不受影响）等，共 17 项。
`fault_injection_test.html` 同步：FI-86 适配 v2（`_forge86` 传 `{t: Date.now()}`、
断言 `auth.v === 2`），新增 FI-87a 有效期用例（过期 → `expired_auth`、
篡改 exp → `auth_sig_bad`、未过期 untrusted 包可导入）。

## 四、R32-3 H743 真机签名器

### 协议（固件侧 `firmware/rng_dongle/src/signer_service.{h,c}`，仅 `RNG_SIGNER=ON`）

```
$?PUB           -> $!PUB,<64hex pub>,<16hex keyId>\r\n | $!ERR,SIGNER
$?SIG,<64hex>   -> $!SIG,<128hex sig>\r\n               | $!ERR,SIGNER
```

- **摘要签名**：authMessage v2 明文约 138B，hex 上行 276 字符超出固件行缓冲
  （`USART_REC_LEN-1 = 199B`），故宿主发 `authDigest`（64 hex，行 71B），
  设备 `parse_hex64` 后对 32B 原始字节直接 Ed25519 签名（Ed25519 对消息长度不敏感，
  签摘要与签原文验证等价）。JS 侧 `signBundle` 内部同口径签
  `hexToBytes(authDigest)`——**JS 本机签与真机签的包可互相验签**（黄金向量单测证明）。
- keyId = `sha512(pub)[0..8]`，与 JS `SealAuth.keyIdOf` 一致。
- **私钥绝不出设备**：命令白名单只有 PUB/SIG 两条；无读 seed/导出密钥命令；
  非白名单行原样落回 `rng_service_poll`（未知命令只计数不执行）。
- 未就绪（密钥损坏/生成失败）→ 两命令一律 `$!ERR,SIGNER`（fail-closed）。
- 主循环集成：`main_dongle.c` 在 `rng_service_init/selfcheck` 之后
  `signer_service_set_send(uart1_send_str)` + `signer_service_boot()`；
  行分发先试 `signer_service_poll`（返回 1 则清 `g_usart_rx_sta`），否则落回
  `rng_service_poll`。密钥生成必须等 RNG 健康——32B 真随机种子，
  **绝不使用弱熵退路**（固件侧根本没有 `Math.random` 这种东西）。

### 加密内核（`firmware/rng_dongle/src/signer_crypto.{h,c}`，纯 C 无 HAL 依赖）

- SHA-512：K/H 常量由质数立方根/平方根经 Python decimal 生成后固化（与 JS 同法）。
- Ed25519（RFC 8032 §5.1）：fe 8×32-bit limb（折叠常数 **2^256 ≡ 38 (mod 2^255-19)**，
  曾错写 19 由 Python 对拍定位）、sc 8-limb、extended coordinates、
  `pt_add/pt_encode` 改指针传参（tcc 结构体按值传参 bug）、
  `sc_modL_wide`（**完整 64B 小端摘要 mod L**——r 与 k 均如此，只取前 32B 会导致
  签名与参考实现不一致，这是本轮最关键修复）。
- 设备密钥记录（73B）：`"SGK1" + ver + seed[32] + pub[32] + crc32[0..69]`；
  parse 校验 magic/ver/CRC 且 **pub 必须等于 pubOf(seed)**（自洽交叉校验），
  任何不符返回错误码 → 上层 fail-closed。
- 主机验证：`tools/verify/signer_host_test.c`（任意 C99 编译器；本地 tcc、CI cc）——
  SHA-512 已知向量、RFC 8032 TEST1-3 逐字节、长消息确定性、记录往返/各类损坏
  fail-closed、R32-4 生成→96B 镜像→读回闭环、**JS 黄金向量**
  （C sha512(authMessage)[0..31] 与 JS authDigest 一致；C 签 32B 摘要与
  JS/Node crypto/Python 三方仲裁值 `8425f905…ea20a` 一致）。
- 仲裁过程中的教训：`signMessage(seed, hexString)` 若传字符串会按 UTF-8 文本（64B）
  签名，与设备「签 32B 原始摘要」口径错位——**协议统一为签原始字节**，并在
  `signBundleExt` 注释与测试后端（Node `Buffer.from(msgHex, "hex")`）中固化。

### 主机客户端与页面接入（`core/seal_auth.js` `signBundleExt`）

`signBundleExt(b, signer, opts)`：`signer = { pub: string|()=>Promise<string>,
sign: (digestHex) => Promise<string> }`；pub 合法性、签名 128hex 校验，
非法输出 fail-closed。H743 串口客户端由 `trng_server.py` 同款串口链路承担
（H743Link 复用 `$?PING` 探测），页面/Node 侧经 HTTP `/seal_pub`、`/seal_sig`
端点转发——**本轮先交付协议与 JS 入口，HTTP 端点随真机联调启用**（模拟桩已验证协议语义）。

### 模拟桩（`tools/verify/fw_protocol_sim.py`）

`SignerStub` 复刻 `signer_service_poll` 解析语义：`$?PUB` 精确 5B、`$?SIG` 精确 70B、
大写 hex/长度不符/未知命令不消费或 `$!ERR`；ready=False 时 fail-closed 计数断言；
安全不变量（无任何导出私钥命令、不扩权消费）逐条断言；与行状态机联合流测试。
4000 轮 fuzz + 定向回归进 CI。

## 五、R32-4 密钥存储（非导出）

- 烧写位置：**bank1 末扇区（SNB=7，地址 0x080E0000）**——兼容两种芯片批次：
  rev V 双 bank（sector7 = 0x080E0000-0x080FFFFF，128KB）与 rev X/Y 单 bank
  （sector7 = 0x080C0000-0x080FFFFF，256KB，0x080E0000 位于其中），
  「SNB=7 擦除 + 编程 0x080E0000」均成立且远离代码区（<64KB）。
- 寄存器序列（RM0433 §3.9，本仓库 CMSIS 为 rev V 布局：`KEYR1/CR1/SR1/CCR1`、
  启动位 `START`）：解锁 KEYR1 → PSIZE=10（64-bit 并行）→ SER+SNB=7 → START 擦除 →
  PG 按 **256-bit flash word**（32B 对齐，8 个双字按序全写）编程 → CCR1 清标志 → 锁回。
  73B 记录 0x00 pad 到 96B（3 个 word）一次成型，杜绝 ECC 双重编程。
  停等 `BSY|QW|WBNE` 全排空才继续，带 guard 防挂死。
- 生命周期：上电 `key_record_load`（全 0xFF=出厂 → 生成；parse 失败 → **保持
  UNAVAILABLE，绝不静默换钥匙**）；生成 = RNG 健康 → 32B 真随机种子 → 派生 pub →
  build → 擦除+编程 → **读回 parse + pub/seed 逐字节比对**（任一失败 fail-closed）。
  记录损坏后用户可擦除该扇区重置（有意的物理动作，固件不提供远程擦除命令）。
- 主机测试覆盖：96B 镜像读回 parse 一致、半写损坏（CRC 区 0xFF）拒绝、
  seed 位翻转（ECC 漏检场景）拒绝。

## 六、CI 与回归

- `.github/workflows/ci.yml` python-tests 新增：
  ① fw_protocol_sim 步骤描述更新（含签名器命令）；
  ② **R32 签名器加密内核主机测试**：CI 用 cc -std=c99 编译
  `signer_host_test.c + signer_crypto.c` 并运行（RFC 8032 逐字节 + JS 黄金向量）。
- 固件 job：`RNG_SIGNER` 默认 ON，交叉编译含 signer_crypto.c/signer_service.c
  （FLASH 9368B < 16KB 预算门禁）；预编译镜像 `firmware/prebuilt/rng_dongle-1.0.bin/.elf`
  已随签名器更新（bin SHA256 `08a9709e…83a8a6`，清空重建可复现），一致性校验继续通过。
- 本地全量回归（Windows，Edge headless）：
  - Node：core.test 14/14、bj_engine 36/36、baccarat_engine 11/11、fairness 18/18、
    seal_auth 15/15、reseed_audit_test 12/12；
  - 浏览器冒烟：pages_load 全过、dice_browser 7/7、wallet_idb 99/99、
    fault_injection 176/176、e2e_tabs 48/48、capacity_stress 2/2；
  - Python：fw_protocol_sim PASS、py_compile 全过、js_syntax_check 全过；
  - 固件：交叉编译 0 告警（-Wall -Werror）、bin 与 prebuilt SHA256 一致、
    tcc 主机测试全绿（fails=0）。

## 七、已知边界（如实陈述）

1. **真机未连接**：signer_service 的 flash 寄存器序列、`$?PUB/$?SIG` 实际应答、
   密钥首次生成时序均未经真机验证——协议语义已由模拟桩（Python 复刻）+ 主机加密内核
   测试（tcc/cc 双编译器）验证，烧录后需真机联调确认（预期风险：flash 编程时序、
   bank1 末扇区地址在具体芯片批次的实际布局）。
2. **HTTP 转发端点未启用**：`signBundleExt` 与串口协议就绪，但 `trng_server.py`
   的 `/seal_pub`、`/seal_sig` 端点留待真机联调时一并启用（避免未验证路径上线）。
3. **变量时间实现**：C/JS 的 Ed25519 均非常量时间（limb 乘法依赖字长、分支泄露
   理论可行）； threat model 是「外部审计者验证段包来源」而非「设备侧抗侧信道」。
4. **种子明文存储**：设备 seed 明文在 flash（有 CRC 与自洽校验但无加密）；
   本机 JS seed 明文在 localStorage/IDB。读取攻击面 = 物理接触/本机恶意软件，
   与 R31 评估一致。
5. **TOFU 信任锚**：对端公钥首次登记不验证带外身份；带外核对仍靠人工。
6. **回滚窗口**：v1 包无 exp 永不过期——v1 只为旧包兼容，新签发一律 v2；
   钱包层接受 v1 包（无时间新鲜度）是已知取舍。
