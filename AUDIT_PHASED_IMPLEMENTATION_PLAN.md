# STM32H743 Casino 项目审计与阶段实施优化文档

- 审计对象：`E:\game\stm32h743_casino`
- 审计日期：2026-12-20
- 审计范围：浏览器五款游戏、钱包与 IndexedDB、本地随机桥、种子池/快照/DRBG、STM32H743 RNG dongle 固件、测试与 CI
- 审计方式：源码静态审查、关键文件逐项核查、Python/JavaScript 单测、页面脚本语法检查、STM32H743 固件交叉编译

## 1. 结论摘要

项目整体已经具备较好的工程基础：随机数取整使用拒绝采样；H743 固件具有健康门闩、SECS/CECS 故障处理和协议校验；钱包主路径已迁移到 IndexedDB 事务；CI 已覆盖 JS 单测、浏览器冒烟、Python 自证和固件构建；本次执行的核心测试全部通过，固件也能成功构建。

当前最需要优先处理的不是界面，而是**账本边界、降级路径和随机源状态持久化的安全契约**。建议在继续扩展游戏前，先完成 P0/P1 项，避免出现跨游戏交易 ID 可被错误结算、IndexedDB 不可用时跨页面并发覆盖余额、种子池并发启动重复消费同一段等问题。

### 审计验证结果

| 项目 | 结果 |
|---|---|
| `core.test.js` | 11 项通过，0 失败 |
| `bj_engine.test.js` | 36 项通过，0 失败 |
| `baccarat_engine.test.js` | 11 项通过，0 失败 |
| 五页面内嵌 JS 语法检查 | 5/5 通过 |
| `rng_audit.py --demo --layer reseed --quiet` | 通过（退出码 0） |
| STM32H743 固件 CMake/Ninja 构建 | 成功；FLASH 3308 B，DTCM 4320 B |
| 固件构建警告 | newlib `_close/_lseek/_read/_write` 未实现警告，建议清理 |

## 2. 分级问题清单

### 🔴 阻塞级 / P0：建议在继续新增功能前处理

#### P0-1：IndexedDB 交易 API 没有强制校验 `game` 归属

- 位置：`core/idb_store.js` 的 `settle(id, payout)`、`refund(id)`、`closeRound(ids, totalReturn, game)`；`core/wallet.js` 对应公开 API。
- 现象：`settle`/`refund` 只按交易 ID 和状态处理，没有比较 `t.game` 与调用者游戏；`closeRound` 接收了 `game` 参数，但逐笔处理时没有使用它校验交易归属。
- 为什么重要：同源页面之间共享同一个账本。只要一个页面拿到另一个游戏的交易 ID，就可能结算、退款或整局关闭不属于自己的交易，破坏“recover 按游戏隔离”的设计目标，严重时造成跨游戏重复派彩或错误退款。
- 建议：在存储层做不可绕过的校验，而不是只依赖页面调用方。

```js
// settle/refund 均应在事务内执行
if (expectedGame && t.game !== expectedGame) {
  result = { ok: false, already: "wrong_game", balance: bal };
  return;
}
```

将 `settle(id, payout, expectedGame)`、`refund(id, expectedGame)`、`closeRound(ids, totalReturn, game)` 的归属检查统一放进同一事务；对 `closeRound` 还应拒绝 `ids` 中任何跨游戏 ID，而不是部分关闭后继续派彩。增加跨游戏攻击回归测试。

#### P0-2：localStorage fallback 仍是跨标签页的读-改-写非原子路径

- 位置：`core/wallet.js` 的 legacy 后端（约 349 行以后）；`Wallet._sync()`、`_legacyBet()`、`_legacySettle()`、`_legacyRefund()`、`_legacyTransferCard()`。
- 现象：IndexedDB 不可用时，多个页面分别读取 `slot_wallet_state`，修改内存对象，再 `setItem`；没有跨标签页锁、版本比较或 compare-and-swap。
- 为什么重要：隐私模式、浏览器策略、测试环境或 IDB 打开失败时会自动进入该路径。两个页面同时下注/结算可能出现后写覆盖先写，导致余额和流水不一致。当前注释中的“原子”只代表单次 `setItem`，并不代表跨页面事务原子性。
- 建议：优先把 IDB 不可用从“自动继续游戏”改为明确的 `degraded/read-only` 或“单页面模式”；如果必须支持 fallback，应增加基于 `localStorage` 的短租约锁、版本号和写入后校验，并在检测到冲突时拒绝本次操作而不是静默覆盖。不要把 fallback 宣称为与 IDB 等价。

#### P0-3：种子池游标没有并发互斥，存在重复消费同一段的窗口

- 位置：`slot/seedpool.py` 的 `SeedPool.next_seed()`、`_save_state()`。
- 现象：两个进程可同时读取同一个 `next_segment`，各自取种子并随后写回 `next_segment + 1`；最终审计日志可能出现同一段被两个会话使用。
- 为什么重要：设计文档明确要求“绝不循环重用同一段”。当前实现只在单进程串行使用时成立，直接运行两个离线桥/CLI 时不成立。
- 建议：在 Windows/Linux 分别实现跨进程文件锁，锁覆盖“读取状态 → 校验表指纹 → 读取段 → 写新状态 → 追加审计”；或改用 SQLite/IDB 等支持事务的游标存储。锁失败时应 fail-closed。

#### P0-4：随机源模式契约需要从“状态可用”升级为“开奖前强制策略”

- 位置：`trng_server.py` 的 `--entropy auto` 默认策略、`slot/entropy.py` 的 `EntropyManager`、五个页面的桥探测/取数逻辑。
- 现象：`auto` 模式在 H743 不可用时允许单源继续；在线桥断链时，只要缓冲区仍有足够字节，`/rnd` 仍会返回数据。该行为对演示是合理的，但对真实开奖/受监管场景不够明确。
- 建议：按用途拆分配置：演示模式允许 degraded；真实模式只允许 `h743` 或 `certified-only`，桥状态、健康门闩、最后取数时间和重播种次数不满足阈值时直接拒绝新局。页面必须把“熵源降级”显示为不可下注状态，而不仅是状态文字。

### 🟡 建议级 / P1：下一阶段完成

#### P1-1：交易 ID 使用 `Math.random()`，不适合作为账本身份

- 位置：`core/wallet.js:67`、`core/idb_store.js:42`。
- 现象：`Date.now() + Math.random()` 生成 ID。它不是开奖随机源，但 ID 碰撞、可预测和跨进程并发下的唯一性保证都不够强。
- 建议：优先使用 `crypto.randomUUID()`；不支持时使用 `crypto.getRandomValues()` 生成 128-bit ID，并加入存储层唯一键冲突重试。将 ID 随机性与游戏随机性明确分离。

#### P1-2：固件请求解析接受 malformed 请求并静默修正

- 位置：`firmware/rng_dongle/vendor/src/rng_service.c:366-379`。
- 现象：`$?RND,abc` 会解析为 0，再被改成 1；`$?RND,99999` 被截断到 `RNG_MAX_REQ`。这会掩盖协议错误，且与“格式错误应拒绝”的审计语义不一致。
- 建议：严格要求完整格式 `$?RND,<digits>`，拒绝空数字、非数字、溢出、尾随字符和超上限请求，统一返回 `$!ERR`；同时将错误原因计数到 STAT。

#### P1-3：固件行接收溢出时没有错误状态

- 位置：`firmware/rng_dongle/src/main_dongle.c:102-121`。
- 现象：超过 `USART_REC_LEN` 的行只丢弃多余字节，不置“超长帧”标记；后续行尾可能被当作普通结束，协议层看不到异常。
- 建议：增加 `RX_OVERFLOW` 标志，收到行尾后丢弃整行并返回明确错误/计数；测试矩阵中增加“超长请求后下一条合法请求”的严格断言。

#### P1-4：种子池和快照状态落盘缺少崩溃一致性证明

- 位置：`slot/seedpool.py:56-60`、`slot/entropy.py:593-608`。
- 现象：使用临时文件 + `os.replace`，这是好的基础，但没有 `flush/fsync`，也没有目录持久化；突然断电时可能出现状态文件回退，进而重复 generation 或段游标。
- 建议：写入后 `flush()` + `os.fsync()`，替换后对父目录执行目录同步（平台可用时）；启动时保存上一状态摘要、检测 generation/segment 是否单调，不满足则拒绝启动并要求人工恢复。

#### P1-5：离线快照包含原始熵，必须明确保密边界

- 位置：`slot/entropy.py:534-546` 的 `entropy_hex`；项目根目录的 `h743_entropy.json`（若存在）。
- 现象：快照把完整原始熵以十六进制写入 JSON。文档已说明“泄露可复现”，但工程上还没有防误提交/文件权限/发布检查。
- 建议：将快照放到受保护的运行目录，仓库只保存 schema/示例；增加 pre-commit/CI 检查，禁止提交真实快照、`.state` 和审计流水；对需要审计的交付物采用加密归档或单独受控存储。

#### P1-6：`trng_server.py` 的文档与实际 CORS 行为不一致

- 位置：`trng_server.py` 顶部注释第 21 行写“所有响应带 ACAO:*”，实际 `_origin_ok()` 只允许 localhost 8788~8807、`null` 或无 Origin。
- 建议：修正文档并补 CORS 测试。实际 allowlist 设计更安全，应保留，不建议恢复通配符。

#### P1-7：浏览器测试覆盖不足以证明 IndexedDB 并发安全

- 位置：`tools/verify/wallet_idb_smoke.mjs`、`wallet_idb_test.html`。
- 现象：已有同页/跨页测试，但缺少“两个页面同时发起多笔 bet/settle/refund”的压力场景，也未覆盖错误 game ID。
- 建议：增加 2~4 个并发页面、每页 100~1000 次随机操作，验证账本守恒、每个交易最终只关闭一次、余额不为负、跨游戏 ID 被拒绝；失败时输出完整操作序列便于复现。

#### P1-8：CI 没有启用编译器告警即失败和静态分析

- 位置：`firmware/rng_dongle/CMakeLists.txt:56`、`.github/workflows/ci.yml`。
- 现象：固件构建成功，但链接出现 `_close/_lseek/_read/_write` 未实现警告；CI 没有 `-Werror`、clang-tidy/cppcheck 或尺寸阈值检查。
- 建议：先确认这些 newlib stub 确实不会被运行路径使用，再通过显式 syscalls stub 或链接配置消除警告；随后启用 `-Werror`（可分阶段），增加 FLASH/DTCM 预算阈值和 map 文件检查。

### 💭 细节级 / P2：质量与维护性优化

1. `tools/verify/js_syntax_check.py` 依赖当前工作目录。直接从任意目录调用会报找不到 `slot_machine.html`；建议以脚本自身目录推导项目根，或在入口处明确 `cwd`。
2. `main_dongle.c` 的测试故障注入分支对 `$?FI,` 的长度判断与 `strncmp(..., 5)` 不一致，建议严格校验单个数字范围并在测试构建中增加负例。
3. 将五个 HTML 中的共享钱包、桥探测、国际化和存档代码进一步拆为模块，减少复制漂移；保留页面薄层只负责 DOM 和交互。
4. UI 的 `innerHTML` 目前主要接收固定 i18n 文案和本地计算值，风险暂低；建议统一使用 `textContent`，只有确需富文本的固定模板才保留 `innerHTML`，并在 CI 加简单 DOM 注入回归。
5. `README.md` 目前更像架构说明，建议增加“安全运行模式矩阵”：演示、开发、H743 强制、认证交付四种模式的允许/禁止降级行为。

## 3. 分阶段实施计划

### 阶段 0：冻结基线与风险门禁

**目标**：不改变业务行为，先建立可重复审计基线。

- 固化当前测试命令、工具链版本、固件 SHA-256、关键配置和页面版本。
- 增加 `AUDIT_BASELINE.md`：记录当前已知降级行为和不适用场景。
- 将 `h743_entropy.json`、`.state`、`seedpool_audit.jsonl` 加入敏感文件检查；清理仓库中真实运行快照。
- CI 增加页面语法、Python 编译、Node 单测、固件尺寸和警告报告归档。

**验收**：在干净检出目录可复现全部基线测试；敏感文件误提交会失败。

### 阶段 1：修复账本边界与并发一致性（P0）

**目标**：任何游戏不能操作其他游戏交易；并发下余额和流水守恒。

1. 给 `settle/refund/closeRound` 增加 `expectedGame` 校验并放入 IDB 事务内部。
2. 统一错误码：`missing`、`wrong_game`、`already_settled`、`already_refunded`、`conflict`。
3. 对 `closeRound` 做全量预检：所有 ID 存在、属于同一 game、状态允许关闭；任何一项失败则整事务不变。
4. 将交易 ID 改为 `crypto.randomUUID()` + 冲突重试。
5. 为 localStorage fallback 增加明确能力标识：默认单页/只读或显示降级警告，不再宣称跨页面原子。
6. 增加 IDB 并发、跨游戏、重复结算和异常中断测试。

**验收**：跨游戏交易操作全部返回 `wrong_game`；10000 次并发操作后账本守恒；不存在负余额和重复派彩。

### 阶段 2：随机源策略收紧与状态安全

**目标**：演示模式和真实模式行为明确，真实模式不静默降级。

- 新增 `strict`/`production` 模式：H743 健康门闩、最近心跳、重播种状态任一不满足就拒绝新局。
- 页面在 `degraded=true` 时禁用下注入口，而不是仅提示。
- 为 `SeedPool` 增加跨进程锁和崩溃恢复；审计日志写入与游标更新保持同一锁保护。
- 对 snapshot/state 做 fsync、单调性检查和受控目录存储。
- 修复固件命令严格解析、RX overflow 记录和错误计数。

**验收**：拔板、健康门闩关闭、重播种连续失败、状态文件回退、并发启动等场景均 fail-closed；不会静默使用未授权随机源。

### 阶段 3：测试矩阵和 CI 质量门

**目标**：把关键安全属性变成自动化回归。

- 新增跨游戏权限测试、IDB 多页面并发压力测试、localStorage 降级冲突测试。
- 新增 H743 协议模糊测试：乱码、超长帧、尾随字符、整数溢出、连续未读响应、断线重连。
- 将固件故障注入矩阵接入可选硬件 runner；无硬件时运行协议模拟桩。
- 启用 C/C++ 静态分析、Python ruff/mypy（按可接受范围）、JS ESLint 或等价规则。
- 修复 `js_syntax_check.py` 的 cwd 依赖；所有脚本支持从任意目录调用。

**验收**：PR 不能绕过 P0 回归；关键属性失败时输出最小可复现序列。

### 阶段 4：架构收敛与发布准备

**目标**：减少五个页面的复制代码，并形成可交付安全包。

- 抽出共享前端模块：wallet、bridge client、i18n、round persistence、formatting。
- 固化版本化协议：RNG dongle 协议版本、STAT 字段、错误码和兼容策略。
- 生成发布清单：源码 commit、工具链、固件 ELF/BIN/SHA256、审计报告、随机源策略、测试报告。
- 对真实交付启用签名/校验和验证，禁止未签名固件和未授权快照进入运行目录。

**验收**：新版本可以通过一份发布清单复核；五个页面共享模块版本一致；固件/前端/审计材料可追溯。

## 4. 推荐实施顺序

1. **先做 P0-1、P0-2、P0-3**：它们直接关系到余额、流水和随机种子不重复，是最高优先级。
2. **再做 P1-2、P1-4、P1-5**：收紧协议和状态文件，降低故障恢复与审计风险。
3. **然后做 P1-7、P1-8**：把已修复的属性变成持续门禁。
4. **最后做模块化和文档整理**：避免在账本契约未稳定时大规模重构页面。

## 5. 已有优点（建议保留）

- `core/random.js` 使用 16-bit 拒绝采样并设置最大拒绝次数，避免偏置流导致死循环。
- `core/idb_store.js` 主路径使用 readwrite 事务、幂等状态和账本镜像序号，方向正确。
- H743 固件对 SECS/CECS 做了恢复、复核和健康门闩 fail-safe；PING 与健康状态分离也很清晰。
- 串口桥默认绑定 `127.0.0.1`，并使用 Origin allowlist、限流和并发上限，明显优于裸露 HTTP 随机服务。
- 快照使用 SHA-256 校验和、临时文件原子替换；种子池拒绝 wrap-around，设计意图正确。
- CI 已覆盖前端、Python、浏览器和固件四条链路，具备继续扩展为质量门禁的基础。

## 6. 审计边界与未完成项

- 本次未连接真实 H743 运行硬件，因此没有执行串口故障注入和 SWD 复位矩阵；这些脚本已存在，但应在有硬件的环境中作为阶段 2/3 验收。
- 本次未修改业务源码，仅生成本实施文档并创建了临时构建目录后完成构建验证；`build-dongle-audit/` 为本次审计生成的未跟踪临时目录，提交前应清理。
- 本文是工程审计与实施计划，不等同于任何博彩监管认证、SP 800-90B 认证或第三方安全认证。
