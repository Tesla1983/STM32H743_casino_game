/**
 * @file        main_dongle.c
 * @brief       STM32H743 RNG 最小固件（为游戏随机源提供独立的轻量实现）
 *
 * 目标：上电后**立刻**能在 USART1 上应答 `$?PING` / `$?RND,<n>`，
 *       不初始化屏、音频、TF 卡、QSPI 字库、ESP32 链路。
 *       完整 GUI 固件要达到同样状态需要等 QSPI 字库启动（约 25 s），
 *       这对"随机源"是不可接受的启动延迟。
 *
 * 复用了已验证的共享源码 `vendor/src/rng_service.c`（协议、SECS/CECS 恢复、HDR XOR 全不动），
 * 只替换"谁提供那一行命令"：
 *   GUI 固件：vendor 的 SYSTEM/usart/usart.c（HAL + printf 重定向 + 200 B 缓冲）
 *   本固件  ：本文件里的裸寄存器 USART1 驱动（无 HAL、无 printf、无 malloc）
 *
 * 时钟：**保持复位默认**（SYSCLK = HSI 64 MHz，APB2 不分频），不碰 PLL/HSE。
 *   理由：RNG 自己用 HSI48 作 RNGCLK（rng_service_init 里配），与系统时钟无关；
 *   少配一层时钟就少一处"板上晶振不起振 ⇒ 卡死"的风险（本板 HSE=25 MHz，
 *   一旦配置失败，GUI 固件也只是降频继续，本固件干脆不依赖它）。
 *
 * 协议（与 GUI 固件完全一致，另有两条只读诊断命令）：
 *   $?PING            -> $!PONG
 *   $?RND,<n>         -> $!RND,<n>*HH\r\n + n 字节裸随机                    （v1.0 兼容）
 *   $?RND1,<n>,<seq>  -> $!RND1,<seq>,<n>*HH\r\n + n 字节负载 + CRC32 LE  （v1.1）
 *   $?VER             -> $!VER,RNGDONGLE-1.1  （P2-2：主机据此能力协商；旧固件
 *                       不答这条，主机按 $!PONG 在线 + VER 无应答判定 v1.0）
 *   $?STAT            -> $!STAT,<总字节>,<错误数>,<健康门闩 0/1>,<协议错误数>
 *
 * 健康门闩：自检通过才置 1；自检失败或运行期不可恢复故障清 0，此后 $?RND 一律回 $!ERR。
 * PING 仍可应答（只表示"板子在线"，不代表熵源健康）——主机必须读 STAT 才能区分。
 */

#include <string.h>

#include "stm32h7xx_hal.h"            /* 只为 RCC/RNG/USART 的寄存器宏 */
#include "rng_service.h"
#include "./SYSTEM/usart/usart.h"     /* 本目录的垫片，语义同 vendor */
#ifdef RNG_SIGNER
#include "signer_service.h"           /* R32-3：段包签名器（$?PUB/$?SIG） */
#endif

#define FW_TAG        "RNGDONGLE-1.1"  /* P2-2：$?VER 能力协商标识（支持 $?RND1 + CRC32） */
#define PCLK2_HZ      64000000u       /* 复位默认：HSI 64 MHz，APB2 分频 /1 */
#define UART_BAUD     115200u

extern uint32_t g_rng_bad;     /* 协议错误计数（rng_service.c 定义） */

/* rng_service.c 依赖的两个符号（语义见 include/SYSTEM/usart/usart.h） */
volatile uint8_t  g_usart_rx_buf[USART_REC_LEN];
volatile uint16_t g_usart_rx_sta = 0;

/* ------------------------------------------------------------------------- */
/* 启动：startup_gcc.s 里 `bl board_init_memory` —— 把 .data 从 flash 搬到 DTCM、清 .bss。
 * 完整 GUI 固件的 board_startup.c 还引用了 IME/DMA/SD 专用段符号，本固件不需要。 */
extern uint32_t _sidata, _sdata, _edata, _sbss, _ebss;

void board_init_memory(void)
{
    uint32_t *src = &_sidata;
    uint32_t *dst = &_sdata;
    while (dst < &_edata) { *dst++ = *src++; }
    for (dst = &_sbss; dst < &_ebss; ) { *dst++ = 0u; }
}

/* ------------------------------------------------------------------------- */
/* 裸寄存器 USART1：PA9=TX / PA10=RX，AF7，115200 8N1                          */
static void uart1_hw_init(void)
{
    /* GPIOA 时钟（AHB4）+ 等待生效：紧跟写入的寄存器访问在部分 H7 硅片上会丢 */
    RCC->AHB4ENR |= RCC_AHB4ENR_GPIOAEN;
    (void)RCC->AHB4ENR;

    /* PA9/PA10 → 复用推挽，AF7；RX 上拉（CH340 空闲时线路为高，上拉可避免悬空噪声） */
    GPIOA->MODER   = (GPIOA->MODER & ~(3u << (9u * 2u)) & ~(3u << (10u * 2u)))
                   | (2u << (9u * 2u)) | (2u << (10u * 2u));
    GPIOA->OTYPER &= ~(1u << 9);
    GPIOA->OSPEEDR |= (3u << (9u * 2u)) | (3u << (10u * 2u));
    GPIOA->PUPDR   = (GPIOA->PUPDR & ~(3u << (10u * 2u))) | (1u << (10u * 2u));
    /* AFR[1] 管 PA8..PA15：9→bit4..7、10→bit8..11 */
    GPIOA->AFR[1]  = (GPIOA->AFR[1]
                      & ~(0xFu << ((9u - 8u) * 4u))
                      & ~(0xFu << ((10u - 8u) * 4u)))
                   | (7u << ((9u - 8u) * 4u))
                   | (7u << ((10u - 8u) * 4u));

    RCC->APB2ENR |= RCC_APB2ENR_USART1EN;
    (void)RCC->APB2ENR;

    USART1->CR1 = 0u;                                   /* 先关，配置期间不动 */
    /* OVER8=0 时 BRR = fCK/baud（12.4 定点），556 ≙ 115.1 kbps，误差 0.08% */
    USART1->BRR = (PCLK2_HZ + (UART_BAUD / 2u)) / UART_BAUD;
    USART1->CR1 = USART_CR1_TE | USART_CR1_RE | USART_CR1_RXNEIE | USART_CR1_UE;

    NVIC_SetPriority(USART1_IRQn, 3u);
    NVIC_EnableIRQ(USART1_IRQn);
}

/* ------------------------------------------------------------------------- */
/* 行式接收：与 vendor 语义一致（bit15=完整行，低 13 位=长度），但终止符同时接受
 * '\r' 与 '\n'——"\r\n" 时在 '\r' 就成行，'\n' 到达时 sta 已清零、长度 0 直接忽略。 */
void USART1_IRQHandler(void)
{
    uint32_t isr = USART1->ISR;

    /* RXNE 与 ORE 都要读 DR：读 DR 会同时清 RXNE 与 ORE（RM0433 §47.8.8） */
    if ((isr & (USART_ISR_RXNE_RXFNE | USART_ISR_ORE)) != 0u)
    {
        uint8_t r = (uint8_t)(USART1->RDR & 0xFFu);

        if ((g_usart_rx_sta & 0x8000u) == 0u)          /* 上一行已消费才收新的 */
        {
            if (r == '\r' || r == '\n')
            {
                if (g_usart_rx_sta & 0x4000u)
                {                                       /* P1-3：超长帧——整行丢弃 + 计数，
                                                           绝不让半截行冒充合法命令 */
                    g_rng_bad++;
                    g_usart_rx_sta = 0u;
                }
                else if ((g_usart_rx_sta & 0x3FFFu) != 0u)
                {
                    g_usart_rx_sta |= 0x8000u;         /* 标记成行 */
                }
            }
            else
            {
                uint16_t len = (uint16_t)(g_usart_rx_sta & 0x3FFFu);
                if (len < (USART_REC_LEN - 1u))
                {
                    g_usart_rx_buf[len] = r;
                    g_usart_rx_sta = (uint16_t)(len + 1u);
                }
                else
                {
                    g_usart_rx_sta |= 0x4000u;         /* P1-3：行内超 199B，置超长标志 */
                }
            }
        }
    }

    /* 噪声/帧错误：清掉，避免 ISR 反复触发（本链路只有 CH340，正常不会出现） */
    if ((isr & (USART_ISR_FE | USART_ISR_NE)) != 0u)
    {
        USART1->ICR = USART_ICR_FECF | USART_ICR_NECF;
    }
}

/* startup_gcc.s 的向量表里 JPEG_IRQHandler 是**强引用**（GUI 固件在 src/ 别处定义，
 * 因为那块板要用硬件 JPEG 解码）。本固件不下图像，给一个空实现把链接补上即可；
 * 同理若以后向量表又加了强引用项而本固件不定义，链接会明确报符号名，不会静默跑飞。 */
void JPEG_IRQHandler(void) { }

/* ------------------------------------------------------------------------- */
static void uart1_send(const uint8_t *p, uint32_t len)
{
    for (uint32_t i = 0; i < len; i++)
    {
        while ((USART1->ISR & USART_ISR_TXE_TXFNF) == 0u) { /* 等 TXE */ }
        USART1->TDR = p[i];
    }
    while ((USART1->ISR & USART_ISR_TC) == 0u) { /* 等最后一字节移出，防止立刻复位/关时钟丢尾字节 */ }
}

static void uart1_send_str(const char *s)
{
    uart1_send((const uint8_t *)s, (uint32_t)strlen(s));
}

/* 不依赖 printf：把 u32 追加成十进制 */
static int u32_ascii(uint32_t v, char *out, int at)
{
    char tmp[11];
    int n = 0;
    if (v == 0u) { tmp[n++] = '0'; }
    else { while (v) { tmp[n++] = (char)('0' + (v % 10u)); v /= 10u; } }
    while (n > 0) { out[at++] = tmp[--n]; }
    return at;
}

/* 把当前行**只读**拷出来（不消费）；返回长度，无完整行返回 -1 */
static int peek_line(char *out, uint16_t cap)
{
    if ((g_usart_rx_sta & 0x8000u) == 0u) return -1;

    uint16_t len = (uint16_t)(g_usart_rx_sta & 0x3FFFu);
    if (len >= cap) len = (uint16_t)(cap - 1u);

    for (uint16_t i = 0; i < len; i++) out[i] = (char)g_usart_rx_buf[i];
    out[len] = '\0';
    return (int)len;
}

static void send_stat(void)
{
    char buf[64];
    int at = 0;
    const char *head = "$!STAT,";
    while (*head) buf[at++] = *head++;
    at = u32_ascii((uint32_t)g_rng_bytes, buf, at);
    buf[at++] = ',';
    at = u32_ascii(g_rng_err, buf, at);
    buf[at++] = ',';
    at = u32_ascii((uint32_t)rng_service_healthy(), buf, at);
    buf[at++] = ',';
    at = u32_ascii(g_rng_bad, buf, at);        /* P1-2/P1-3：协议错误计数（可观测） */
    buf[at++] = '\r';
    buf[at++] = '\n';
    uart1_send((const uint8_t *)buf, (uint32_t)at);
}

/* ------------------------------------------------------------------------- */
int main(void)
{
    uart1_hw_init();
    /* 初始化失败（HSI48 未就绪 / 时钟选择位异常 / 丢弃初值超时）：
       门闩保持 0，不自检、不读 DR；仍正常应答 PING/VER/STAT（板子在线≠熵源健康） */
    if (rng_service_init() == 0)
        rng_service_selfcheck(); /* 512B 启动筛查：全同/频数/游程；失败则门闩保持 0，$?RND 回 $!ERR */

#ifdef RNG_SIGNER
    /* R32-3：签名器上电初始化——校验/按需生成密钥记录（bank1 末扇区）。
     * RNG 不健康时保持 UNAVAILABLE（$?PUB/$?SIG 回 $!ERR,SIGNER，fail-closed）。
     * 必须在 rng_service_init/selfcheck 之后：密钥生成要用健康 RNG 的 32B 真随机。 */
    signer_service_set_send(uart1_send_str);
    signer_service_boot();
#endif

    for (;;)
    {
        char line[USART_REC_LEN];
        int len = peek_line(line, (uint16_t)sizeof line);

        if (len < 0) continue;

        /* 只在最小固件里提供的两条只读命令；其余一律交给 rng_service 处理，
         * 这样协议主体（$?PING / $?RND）与 GUI 固件逐字节一致。 */
        if (len >= 5 && strncmp(line, "$?VER", 5) == 0)
        {
            g_usart_rx_sta = 0;
            uart1_send_str("$!VER," FW_TAG "\r\n");
        }
        else if (len >= 6 && strncmp(line, "$?STAT", 6) == 0)
        {
            g_usart_rx_sta = 0;
            send_stat();
        }
#ifdef RNG_FAULT_INJECTION
        else if (len == 6 && strncmp(line, "$?FI,", 5) == 0
                 && line[5] >= '1' && line[5] <= '4')     /* P2-2：严格单数字 1-4，负例不执行 */
        {
            g_usart_rx_sta = 0;
            uint8_t code = (uint8_t)(line[5] - '0');
            rng_service_fi(code);
            char ack[] = "$!FI, \r\n";              /* 回显注入码，主机据此确认 */
            ack[5] = (char)('0' + code);
            uart1_send_str(ack);
        }
#endif
        else
        {
#ifdef RNG_SIGNER
            /* R32-3：签名器命令先行（$?PUB / $?SIG,<64hex>）；返回 0 = 非签名器命令，
             * 落回 rng_service_poll（内部会消费该行或对未知命令计数）。 */
            if (signer_service_poll(line, (uint16_t)len))
            {
                g_usart_rx_sta = 0;
            }
            else
#endif
            {
                rng_service_poll();   /* 内部会消费该行（清 g_usart_rx_sta） */
            }
        }
    }
}
