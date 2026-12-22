/**
 * @file        rng_service.c
 * @brief       STM32H743 硬件 RNG 经 USART1 对外提供真随机源（认证 RNG）
 *
 * ───────────────────────────────────────────────────────────────────────────
 * 协议（行式，CRLF 结束；命令来自主机，响应回 USART1）：
 *
 *   主机 → 板子：   $?RND,<n>\r\n       请求 n 字节真随机（1 ≤ n ≤ RNG_MAX_REQ）
 *                   $?RND1,<n>,<seq>\r\n  v1.1：带主机请求序号（回显 + 负载 CRC32）
 *                   $?PING\r\n          探测（用于主机按行为识别本设备）
 *
 *   板子 → 主机：   $!RND,<n>*<HH>\r\n   v1.0 头帧（HH = 头帧 ASCII 的 XOR 校验）
 *                   $!RND1,<seq>,<n>*<HH>\r\n
 *                                       v1.1 头帧（回显序号 + 同样的 XOR 校验）
 *                   <n 字节裸随机>        头帧后的定长二进制负载
 *                   <4 字节 CRC32 LE>     v1.1 专有：负载 CRC32（标准 0xEDB88320，
 *                                       与 Python zlib.crc32 同口径，小端序）
 *                   $!ERR\r\n            RNG 持续出错 / 健康门闩未开
 *                   $!PONG\r\n           对 $?PING 的应答
 *
 *   （$?VER / $?STAT 由 main_dongle.c 处理：$!STAT,<总字节>,<错误数>,<健康0/1>）
 *
 * 校验：主机读头帧到 \r\n，对 "$!RND,<n>" 重算 XOR 比对 HH，再按 n 读定长裸负载。
 *       任何不匹配/超时 → 主机重试。
 *
 * 说明：
 *   - 不改动 vendor 的 usart.c / printf 通道；命令分发只认 g_usart_rx_sta 行完成标志。
 *   - RNG 时钟用 HSI48(48MHz) 作 RNGxCLK（H7 RNG 官方推荐，远高于 CECS 阈值）。
 *   - 每次请求实时读取，绝不预填缓冲反复发同一段。
 *   - 种子错误（SECS）按 RM0433 §34.3.7：清 SEIS → 丢弃 12 字 → 复核 SEIS。
 *   - 时钟错误（CECS）单独处理：确认 HSI48 → 清 CEIS → 等 CECS 自动清零。
 *   - 健康门闩：自检未通过或恢复失败时，拒绝一切 $?RND，绝不吐出可疑字节。
 * ───────────────────────────────────────────────────────────────────────────
 */

#include <string.h>
#include "rng_service.h"
#include "stm32h7xx_hal.h"          /* 设备头：RNG/RCC 寄存器与 __HAL_RCC_* 宏 */
#include "./SYSTEM/usart/usart.h"   /* USART_UX, USART_REC_LEN */

/* RNG 状态/控制位直接用设备头宏：RNG_SR_DRDY / RNG_SR_CECS / RNG_SR_SECS / RNG_CR_RNGEN
 * （定义在 stm32h743xx.h，均为对应的 _Ms 位掩码）。不要重复 define。 */

/* 诊断量（SWD 可直读，验收用） */
uint64_t g_rng_bytes = 0;
uint32_t g_rng_err   = 0;
uint32_t g_rng_bad   = 0;     /* P1-2/P1-3：协议错误计数（malformed / 超长帧） */

/* 健康门闩：0=FAULT（默认，自检未通过），1=可供数。
 * 只有自检通过才置 1；任何不可恢复的 RNG 错误立刻清 0。 */
static volatile uint8_t s_healthy = 0;

/* 静态发送缓冲（响应负载上限 = RNG_MAX_REQ） */
static uint8_t s_obuf[RNG_MAX_REQ];

#define RNG_DRDY_TIMEOUT   2000000u   /* DRDY 等待上限 */
#define RNG_CLK_TIMEOUT    1000000u   /* HSI48 就绪等待上限 */
#define RNG_SELFCHECK_BYTES 512u      /* 自检样本量：512B = 4096 bit */

/* ---------------------------------------------------------------------------
 * 底层：向 USART1 阻塞发送 len 字节（与 vendor fputc 同机制，不碰 HAL 句柄）。
 * 主循环稳态下无 printf，故不会与调试输出竞争 TDR。
 * ------------------------------------------------------------------------- */
static void uart1_send(const uint8_t *p, uint32_t len)
{
    for (uint32_t i = 0; i < len; i++)
    {
        while ((USART_UX->ISR & 0x40U) == 0U) { /* 等待 TXE */ }
        USART_UX->TDR = p[i];
    }
}

/* ---------------------------------------------------------------------------
 * RNG 初始化：使能外设时钟 + HSI48 + 选源 + 使能 RNG + 丢弃初值。
 * 必须在 HAL/clocks 起来之后调用（main 里 usart_init 之后即可）。
 * ------------------------------------------------------------------------- */
/* ---------------------------------------------------------------------------
 * RNG 初始化：使能外设时钟 + HSI48 + 选源 + 使能 RNG + 丢弃初值。
 * 返回 0=成功；-1=失败（HSI48 未就绪 / 时钟选择位异常 / 丢弃初值超时）。
 * 失败时不读任何未确认就绪的 RNG_DR，门闩保持关闭。
 * ------------------------------------------------------------------------- */
static int rng_wait_data_ready(uint32_t timeout);   /* 前向声明 */

int rng_service_init(void)
{
    /* 1) RNG 外设总线时钟 */
    __HAL_RCC_RNG_CLK_ENABLE();

    /* 2) RNG 时钟源选 HSI48：H743 的 RNGSEL 在 RCC->D2CCIP2R（非 RNGCFGR），
     *    用 HAL 宏配置 RNGCLK = HSI48（H7 RNG 官方推荐时钟，远高于 CECS 阈值）。
     *    配置后立即复核选择位：时钟振荡器在跑 ≠ 外设一定选了它。 */
    __HAL_RCC_RNG_CONFIG(RCC_RNGCLKSOURCE_HSI48);
    if ((RCC->D2CCIP2R & RCC_D2CCIP2R_RNGSEL) != RCC_RNGCLKSOURCE_HSI48)
        return -1;

    /* 3) 使能 HSI48 并等待就绪；超时 = 初始化失败（绝不继续读 DR） */
    SET_BIT(RCC->CR, RCC_CR_HSI48ON);
    uint32_t t = 0;
    while ((RCC->CR & RCC_CR_HSI48RDY) == 0U)
    {
        if (++t > RNG_CLK_TIMEOUT) return -1;
    }

    /* 4) 使能 RNG */
    RNG->CR |= RNG_CR_RNGEN;

    /* 5) 丢弃上电后前几字（H7 勘误：使能后首字可能非随机）。
     *    等待超时直接判失败返回，不再执行读取。 */
    for (int i = 0; i < 4; i++)
    {
        if (rng_wait_data_ready(RNG_DRDY_TIMEOUT) != 0) return -1;
        (void)RNG->DR;
    }
    return 0;
}

/* ---------------------------------------------------------------------------
 * 等待 DRDY 置位。返回 0=就绪，-1=超时。
 * ------------------------------------------------------------------------- */
static int rng_wait_data_ready(uint32_t timeout)
{
    uint32_t to = 0;
    while ((RNG->SR & RNG_SR_DRDY) == 0U)
    {
        if (++to > timeout) return -1;
    }
    return 0;
}

/* ---------------------------------------------------------------------------
 * 种子错误恢复（RM0433 §34.3.7，H743 无 CONDRST 位）：
 *   1) 清 SEIS（SR 中是 write-0-to-clear）
 *   2) 从 RNG_DR 读并丢弃 12 个字
 *   3) 复核 SEIS 已清零 —— 这是原实现完全缺失的验证步骤
 * 返回 0=恢复成功，-1=失败。
 * ------------------------------------------------------------------------- */
static int rng_recover_seed_error(void)
{
    RNG->SR &= ~RNG_SR_SEIS;                     /* 写 0 清 SEIS */
    for (int i = 0; i < 12; i++)
    {
        if (rng_wait_data_ready(RNG_DRDY_TIMEOUT) != 0) return -1;
        (void)RNG->DR;
    }
    if (RNG->SR & RNG_SR_SEIS) return -1;         /* 复核：仍置位则恢复失败 */
    return 0;
}

/* ---------------------------------------------------------------------------
 * 时钟错误恢复：先确认 HSI48 仍就绪（CECS 的根因），再清 CEIS。
 * CECS 在时钟恢复后由硬件自动清零；等待其清零完成并复核。
 * 返回 0=恢复成功，-1=失败。
 * ------------------------------------------------------------------------- */
static int rng_recover_clock_error(void)
{
    /* 先确认 RNG 外设实际选的就是 HSI48：振荡器在跑 ≠ 外设选了它。
       选择位不对时先尝试改回 HSI48，改不回来就判恢复失败。 */
    if ((RCC->D2CCIP2R & RCC_D2CCIP2R_RNGSEL) != RCC_RNGCLKSOURCE_HSI48)
    {
        __HAL_RCC_RNG_CONFIG(RCC_RNGCLKSOURCE_HSI48);
        if ((RCC->D2CCIP2R & RCC_D2CCIP2R_RNGSEL) != RCC_RNGCLKSOURCE_HSI48)
            return -1;
    }
    uint32_t t = 0;
    while ((RCC->CR & RCC_CR_HSI48RDY) == 0U)
    {
        if (++t > RNG_CLK_TIMEOUT) return -1;     /* HSI48 没起来，无法恢复 */
    }
    RNG->SR &= ~RNG_SR_CEIS;                     /* 写 0 清 CEIS */
    t = 0;
    while (RNG->SR & RNG_SR_CECS)
    {
        if (++t > RNG_CLK_TIMEOUT) return -1;     /* CECS 未自动清零 */
    }
    return 0;
}

/* ---------------------------------------------------------------------------
 * 填充 out[0..n) 为硬件真随机字节（内部原语，不检查健康门闩）。
 * 返回 0=成功，-1=出现 RNG 错误（已尝试恢复仍失败）。
 * ------------------------------------------------------------------------- */
static int rng_bytes_raw(uint8_t *out, uint32_t n)
{
    uint32_t produced = 0;
    uint32_t recoveries = 0;

    while (produced < n)
    {
        uint32_t sr = RNG->SR;

        if (sr & (RNG_SR_SECS | RNG_SR_CECS))
        {
            g_rng_err++;
            int ok;
            if (sr & RNG_SR_SECS) ok = rng_recover_seed_error();
            else                  ok = rng_recover_clock_error();
            if (ok != 0) return -1;               /* 恢复失败：上层把门闩清零 */
            if (++recoveries > 4u) return -1;     /* 恢复次数上限防呆 */
            continue;
        }

        if (rng_wait_data_ready(RNG_DRDY_TIMEOUT) != 0) return -1;

        uint32_t word = RNG->DR;

        /* 读后竞态复检（RM0433 提醒）：错误标志可能恰好在状态检查之后、
           数据读取之前置位。此时本字不可信——整批已取字节全部作废，走恢复。 */
        uint32_t sr2 = RNG->SR;
        if (sr2 & (RNG_SR_SECS | RNG_SR_CECS))
        {
            g_rng_err++;
            int ok2;
            if (sr2 & RNG_SR_SECS) ok2 = rng_recover_seed_error();
            else                   ok2 = rng_recover_clock_error();
            if (ok2 != 0) return -1;
            if (++recoveries > 4u) return -1;
            produced = 0;                         /* 丢弃当前批次，从零重取 */
            continue;
        }
        /* 注：word==0 且无错误标志时是合法的 32bit 零（概率 2^-32），不单凭零值拒收；
           硬件错误由 SECS/CECS 标志权威指示，已在上方判掉。 */

        uint8_t *b = (uint8_t *)&word;
        for (int i = 0; i < 4 && produced < n; i++)
        {
            out[produced++] = b[i];
        }
    }

    g_rng_bytes += n;
    return 0;
}

/* ---------------------------------------------------------------------------
 * 填充 out[0..n) 为硬件真随机字节（对外接口，带健康门闩）。
 * 门闩未开（自检失败 / 已 FAULT）时直接返回 -1，不吐出任何字节。
 * ------------------------------------------------------------------------- */
#ifdef RNG_FAULT_INJECTION
static volatile uint8_t s_fi_fail_next = 0;
#endif
int rng_service_bytes(uint8_t *out, uint32_t n)
{
    if (!s_healthy) return -1;
#ifdef RNG_FAULT_INJECTION
    if (s_fi_fail_next) { s_fi_fail_next = 0; s_healthy = 0; return -1; }
#endif
    if (rng_bytes_raw(out, n) != 0)
    {
        s_healthy = 0;                            /* 不可恢复故障 → 进入 FAULT */
        return -1;
    }
    return 0;
}

#ifdef RNG_FAULT_INJECTION
/* 故障注入钩子：见 rng_service.h 的语义说明。仅测试构建存在。 */
void rng_service_fi(uint8_t code)
{
    switch (code)
    {
    case 1: s_fi_fail_next = 1; break;
    case 2: rng_service_selfcheck(); break;                    /* 重自检，通过则门闩重开 */
    case 3: RNG->CR &= ~RNG_CR_RNGEN; break;                   /* 真实硬件停摆 */
    case 4: RNG->CR |= RNG_CR_RNGEN; rng_service_selfcheck(); break;
    default: break;
    }
}
#endif

/* ---------------------------------------------------------------------------
 * 开机自检：512 字节样本，三项检查
 *   1) 不能全相同（原实现有）
 *   2) 单比特频数：on bit 占比须落在 [0.40, 0.60]（真随机 4096 bit 标准差≈32，
 *      即 0.5±0.008；取 ±0.10 是极宽松阈值，只在源彻底失效时报警）
 *   3) 最长游程：不超过 32 bit（4096 bit 中出现 ≥32 连相同bit 的概率 ≈ 2e-6）
 * 全部通过才打开门闩。任一项失败 → 门闩保持 0，主机取数会得到 $!ERR。
 * 注意：自检本身用 raw 原语（此时门闩仍是 0），不走带门闩的对外接口。
 * ------------------------------------------------------------------------- */
void rng_service_selfcheck(void)
{
    s_healthy = 0;                                /* 默认关闭，全部通过才打开 */
    uint8_t buf[RNG_SELFCHECK_BYTES];
    if (rng_bytes_raw(buf, RNG_SELFCHECK_BYTES) != 0) return;

    /* 1) 全同检测 */
    uint8_t same = 1;
    for (uint32_t i = 1; i < RNG_SELFCHECK_BYTES; i++)
    {
        if (buf[i] != buf[0]) { same = 0; break; }
    }
    if (same) return;

    /* 2) 单比特频数 */
    uint32_t ones = 0;
    for (uint32_t i = 0; i < RNG_SELFCHECK_BYTES; i++)
    {
        uint8_t v = buf[i];
        while (v) { ones += (v & 1U); v >>= 1; }
    }
    uint32_t total_bits = RNG_SELFCHECK_BYTES * 8u;
    if (ones * 10u < total_bits * 4u || ones * 10u > total_bits * 6u) return;

    /* 3) 最长游程 */
    uint32_t best = 0, cur = 0;
    uint8_t prev_bit = 2;                         /* 2 = 无前值 */
    for (uint32_t i = 0; i < RNG_SELFCHECK_BYTES; i++)
    {
        for (int b = 0; b < 8; b++)
        {
            uint8_t bit = (buf[i] >> b) & 1U;
            if (bit == prev_bit) cur++;
            else { cur = 1; prev_bit = bit; }
            if (cur > best) best = cur;
        }
    }
    if (best > 32u) return;

    s_healthy = 1;
}

uint8_t rng_service_healthy(void)
{
    return s_healthy;
}

void rng_service_fault(void)
{
    s_healthy = 0;
}

/* ---------------------------------------------------------------------------
 * 小工具：手写十进制/十六进制格式化，避免依赖 libc 的 snprintf/atoi 链接。
 * ------------------------------------------------------------------------- */
static void u32_to_ascii(uint32_t v, char *out, int *len)
{
    char tmp[12];
    int ti = 0;
    if (v == 0u) tmp[ti++] = '0';
    else
    {
        while (v) { tmp[ti++] = (char)('0' + (v % 10u)); v /= 10u; }
    }
    while (ti > 0) out[(*len)++] = tmp[--ti];
}

static const char HEXC[16] = "0123456789ABCDEF";
static void byte_to_hex(uint8_t v, char *out, int *len)
{
    out[(*len)++] = HEXC[(v >> 4) & 0xF];
    out[(*len)++] = HEXC[v & 0xF];
}

/* RNG-05（RNG 可靠性 1.0）：v1.1 负载 CRC32（标准反射多项式 0xEDB88320，
 * 与 Python zlib.crc32 同口径）。本地实现避免依赖 signer_crypto（RNG_SIGNER
 * 条件编译会移除它）。返回小端序写入的 4 字节。 */
static uint32_t rng_crc32(const uint8_t *p, uint32_t len)
{
    uint32_t crc = 0xFFFFFFFFu;
    for (uint32_t i = 0; i < len; i++)
    {
        crc ^= p[i];
        for (int b = 0; b < 8; b++)
            crc = (crc >> 1) ^ (0xEDB88320u & (0u - (crc & 1u)));
    }
    return crc ^ 0xFFFFFFFFu;
}
static void put_u32_le(uint8_t *p, uint32_t v)
{
    p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8);
    p[2] = (uint8_t)(v >> 16); p[3] = (uint8_t)(v >> 24);
}

/* ---------------------------------------------------------------------------
 * 在 main 循环轮询：收到一行 USART1 命令时处理并回送。
 * ------------------------------------------------------------------------- */
void rng_service_poll(void)
{
    if ((g_usart_rx_sta & 0x8000U) == 0U) return;   /* 无完整行 */

    uint16_t len = g_usart_rx_sta & 0x3FFFU;
    if (len >= USART_REC_LEN) len = (USART_REC_LEN - 1U);

    char line[USART_REC_LEN];
    for (uint16_t i = 0; i < len; i++)
    {
        line[i] = (char)g_usart_rx_buf[i];
    }
    line[len] = 0;

    g_usart_rx_sta = 0;   /* 消费：允许 ISR 接收下一行 */

    /* ---- $?RND1,<n>,<seq> ---- RNG 可靠性 1.0：v1.1 带序号 + 负载 CRC32。
     * 严格解析：n∈[1,RNG_MAX_REQ]、seq∈[0,2^32-1]、三段数字完整到行尾、
     * 无尾随字符；任何畸形一律 $!ERR + g_rng_bad，绝不静默修正。 */
    if (len >= 8 && strncmp(line, "$?RND1,", 7) == 0)
    {
        uint32_t n = 0u, seq = 0u;
        int i = 7, nd = 0, comma = 0;
        while (i < (int)len)
        {
            if (line[i] == ',' && comma == 0 && nd > 0) { comma = 1; i++; nd = 0; continue; }
            if (line[i] < '0' || line[i] > '9') break;
            uint32_t *dst = (comma == 0) ? &n : &seq;
            if (*dst > 429496729u) { nd = -1; break; }
            *dst = (*dst * 10u) + (uint32_t)(line[i] - '0');
            nd++; i++;
        }
        if (nd <= 0 || comma != 1 || i != (int)len || n < 1u || n > RNG_MAX_REQ)
        {
            g_rng_bad++;
            uart1_send((const uint8_t *)"$!ERR\r\n", 7);
            return;
        }
        if (rng_service_bytes(s_obuf, n) == 0)
        {
            char hdr[56];
            int hl = 0;
            hdr[hl++] = '$'; hdr[hl++] = '!'; hdr[hl++] = 'R'; hdr[hl++] = 'N'; hdr[hl++] = 'D'; hdr[hl++] = '1';
            hdr[hl++] = ',';
            u32_to_ascii(seq, hdr, &hl);
            hdr[hl++] = ',';
            u32_to_ascii(n, hdr, &hl);
            uint8_t x = 0;
            for (int k = 0; k < hl; k++) x ^= (uint8_t)hdr[k];
            hdr[hl++] = '*';
            byte_to_hex(x, hdr, &hl);
            hdr[hl++] = '\r'; hdr[hl++] = '\n';
            uart1_send((const uint8_t *)hdr, (uint32_t)hl);
            uart1_send(s_obuf, n);
            uint8_t tail[4];
            put_u32_le(tail, rng_crc32(s_obuf, n));
            uart1_send(tail, 4);
        }
        else
        {
            uart1_send((const uint8_t *)"$!ERR\r\n", 7);
        }
    }
    /* ---- $?RND,<n> ---- P1-2：严格解析——数字必须完整到行尾、n∈[1,RNG_MAX_REQ]，
     * 空数字 / 非数字 / 尾随字符 / 溢出超上限一律 $!ERR + 计数，绝不静默修正。 */
    else if (len >= 6 && strncmp(line, "$?RND,", 6) == 0)
    {
        uint32_t n = 0;
        int i = 6;
        int digits = 0;
        while (i < (int)len && line[i] >= '0' && line[i] <= '9')
        {
            if (n > 429496729u) { digits = -1; break; }   /* 10 位溢出防包 */
            n = n * 10u + (uint32_t)(line[i] - '0');
            digits++;
            i++;
        }
        if (digits <= 0 || i != (int)len || n < 1u || n > RNG_MAX_REQ)
        {
            g_rng_bad++;
            uart1_send((const uint8_t *)"$!ERR\r\n", 7);
            return;
        }

        if (rng_service_bytes(s_obuf, n) == 0)
        {
            char hdr[40];
            int hl = 0;
            hdr[hl++] = '$'; hdr[hl++] = '!'; hdr[hl++] = 'R';
            hdr[hl++] = 'N'; hdr[hl++] = 'D'; hdr[hl++] = ',';
            u32_to_ascii(n, hdr, &hl);

            uint8_t x = 0;
            for (int k = 0; k < hl; k++) x ^= (uint8_t)hdr[k];

            hdr[hl++] = '*';
            byte_to_hex(x, hdr, &hl);
            hdr[hl++] = '\r';
            hdr[hl++] = '\n';

            uart1_send((const uint8_t *)hdr, (uint32_t)hl);
            uart1_send(s_obuf, n);
        }
        else
        {
            uart1_send((const uint8_t *)"$!ERR\r\n", 7);
        }
    }
    /* ---- $?PING ---- */
    else if (len >= 6 && strncmp(line, "$?PING", 6) == 0)
    {
        uart1_send((const uint8_t *)"$!PONG\r\n", 8);
    }
    /* RNG-01/02（RNG 可靠性 1.0）：未知命令才计协议错误——合法 PING / 合法 RND
     * 绝不能增加 g_rng_bad（此前末尾无条件 ++ 把成功命令也算成错误，STAT 失真）。
     * 硬件 RNG 故障仍由 g_rng_err 单独统计，与协议错误正交。 */
    else
    {
        g_rng_bad++;
    }
}
