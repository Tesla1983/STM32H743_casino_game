/**
 * @file        signer_service.c
 * @brief       H743 段包签名器实现（仅 RNG_SIGNER=ON 构建；见 signer_service.h）
 *
 * flash 写（裸寄存器，RM0433；本仓库 CMSIS 为 rev V 双 bank 布局：
 *   bank1 用 KEYR1/CR1/SR1/CCR1——寄存器偏移与 rev X/Y 单 bank 命名兼容）：
 *
 *   扇区：SNB=7，写地址 0x080E0000（bank1 末扇区起点，兼容两种批次）：
 *     rev V  双 bank：bank1 sector7 = 0x080E0000-0x080FFFFF（128KB）
 *     rev X/Y 单 bank：sector7    = 0x080C0000-0x080FFFFF（256KB，0x080E0000 在其中）
 *   两种批次「SNB=7 擦除 + 编程 0x080E0000」均成立，且该区域远离代码区（<64KB）。
 *
 *   编程单位 = flash word 256 bit（32B 对齐，H7 全系）：73B 记录 0x00 填充到 96B
 *   （3 个 word，一次成型，杜绝 ECC 双重编程）。擦除/编程期间 CPU 停等 BSY/QW
 *   （本固件单线程轮询，无中断竞争 flash 控制器）。
 *   ⚠ 真机待联调：寄存器序列按 RM0433 §3.9 实现，先在 CI 交叉编译 + 主机逻辑测试，
 *     烧录后需真机确认（见 docs/AUDIT_R32 真机边界一节）。
 */
#include <string.h>

#include "stm32h7xx_hal.h"      /* 仅 FLASH/RCC 寄存器宏 */
#include "rng_service.h"
#include "signer_crypto.h"
#include "signer_service.h"

/* bank1 末扇区（SNB=7）：rev V 起点 0x080E0000 / rev X/Y 擦除覆盖到 0x080C0000，
 * 两批次该地址均位于擦除范围内且无代码。 */
#define SIGNER_KEY_ADDR   0x080E0000u
#define SIGNER_KEY_SNB    7u
/* 96B = 3 × 32B flash word（记录 73B，0x00 pad 尾部；parse 只读前 73B 不受影响） */
#define SIGNER_KEY_PAD    96u

static void (*s_send)(const char *s) = 0;
static uint8_t  s_ready = 0;            /* 1 = 密钥可用 */
static uint8_t  s_pub[32];
static uint8_t  s_seed[32];

void signer_service_set_send(void (*send_fn)(const char *s)) { s_send = send_fn; }
uint8_t signer_service_ready(void) { return s_ready; }

/* ---------- flash 底层（bank1：KEYR1 / CR1 / SR1 / CCR1） ---------- */

/* SR1 错误位全集（WRPERR/PGSERR/STRBERR/INCERR/OPERR/RDPERR/RDSERR/SNECCERR/DBECCERR） */
#define SR1_ERRORS  (FLASH_SR_WRPERR | FLASH_SR_PGSERR | FLASH_SR_STRBERR | \
                     FLASH_SR_INCERR | FLASH_SR_OPERR | FLASH_SR_RDPERR | \
                     FLASH_SR_RDSERR | FLASH_SR_SNECCERR | FLASH_SR_DBECCERR)
/* CCR1 对应清标志位 */
#define CCR1_CLRS   (FLASH_CCR_CLR_WRPERR | FLASH_CCR_CLR_PGSERR | \
                     FLASH_CCR_CLR_STRBERR | FLASH_CCR_CLR_INCERR | \
                     FLASH_CCR_CLR_OPERR | FLASH_CCR_CLR_RDPERR | \
                     FLASH_CCR_CLR_RDSERR | FLASH_CCR_CLR_SNECCERR | \
                     FLASH_CCR_CLR_DBECCERR)

/* PSIZE：按 64-bit（双字）并行编程；H7 flash word 256bit 由 8 次双字写组成 */
#define PSIZE_64    (2u << FLASH_CR_PSIZE_Pos)

/* 控制器空闲：BSY=0 且写缓冲/等待队列排空（编程前必须全 0，RM0433 §3.9.5） */
static int flash_bank1_idle(void)
{
    uint32_t guard = 0;
    while ((FLASH->SR1 & (FLASH_SR_BSY | FLASH_SR_QW | FLASH_SR_WBNE)) != 0u) {
        if (++guard > 4000000u) return -1;      /* 停等上限：异常时不挂死主循环 */
    }
    return 0;
}

static int flash_unlock(void)
{
    if (FLASH->CR1 & FLASH_CR_LOCK) {
        FLASH->KEYR1 = 0x45670123u;
        FLASH->KEYR1 = 0xCDEF89ABu;
        if (FLASH->CR1 & FLASH_CR_LOCK) return -1;   /* 序列错误 → 硬锁直到复位 */
    }
    return 0;
}
static void flash_lock(void) { FLASH->CR1 |= FLASH_CR_LOCK; }

static int flash_erase_sector7(void)
{
    if (flash_bank1_idle() != 0) return -1;
    FLASH->CR1 = (FLASH->CR1 & ~(FLASH_CR_PSIZE | FLASH_CR_SNB))
               | PSIZE_64 | (SIGNER_KEY_SNB << FLASH_CR_SNB_Pos);
    FLASH->CR1 |= FLASH_CR_SER;
    FLASH->CR1 |= FLASH_CR_START;               /* rev V 位名 START（rev X/Y 手册 STRT，同位） */
    if (flash_bank1_idle() != 0) return -1;
    FLASH->CR1 &= ~FLASH_CR_SER;
    if (FLASH->SR1 & SR1_ERRORS) {
        FLASH->CCR1 = CCR1_CLRS;                /* 写 1 清标志 */
        return -1;
    }
    return 0;
}

/* 编程一个 256-bit flash word：p8 指向 32B，addr 必须 32B 对齐。
 * 8 个 32-bit 双字必须**按序全写**（RM0433 §3.9.5：word 内顺序与完整性由硬件检查）。 */
static int flash_program_word(uint32_t addr, const uint8_t *p8)
{
    if (flash_bank1_idle() != 0) return -1;
    FLASH->CR1 = (FLASH->CR1 & ~FLASH_CR_PSIZE) | PSIZE_64;
    FLASH->CR1 |= FLASH_CR_PG;
    for (unsigned i = 0; i < 8u; i++) {
        const uint8_t *w = p8 + 4u * i;
        uint32_t v = (uint32_t)w[0] | ((uint32_t)w[1] << 8)
                   | ((uint32_t)w[2] << 16) | ((uint32_t)w[3] << 24);
        *(volatile uint32_t *)(addr + 4u * i) = v;
    }
    if (flash_bank1_idle() != 0) { FLASH->CR1 &= ~FLASH_CR_PG; return -1; }
    FLASH->CR1 &= ~FLASH_CR_PG;
    if (FLASH->SR1 & SR1_ERRORS) {
        FLASH->CCR1 = CCR1_CLRS;
        return -1;
    }
    return 0;
}

/* ---------- 密钥记录 ---------- */
static int key_record_load(void)
{
    uint8_t rec[SIGNER_REC_SIZE];
    uint8_t chk_seed[32], chk_pub[32];
    memcpy(rec, (const void *)SIGNER_KEY_ADDR, sizeof rec);
    /* 全 0xFF = 出厂态（尚未生成）。注意：若上个 word 被半写（损坏态），parse 会拦下 */
    {
        int erased = 1;
        for (unsigned i = 0; i < sizeof rec; i++)
            if (rec[i] != 0xFFu) { erased = 0; break; }
        if (erased) return 1;   /* 需要生成 */
    }
    if (signer_record_parse(rec, chk_seed, chk_pub) != 0) return -1;  /* 损坏 → fail-closed */
    memcpy(s_seed, chk_seed, 32);
    memcpy(s_pub, chk_pub, 32);
    return 0;
}

static int key_record_generate(void)
{
    uint8_t rec[SIGNER_REC_SIZE], image[SIGNER_KEY_PAD], pub[32];
    unsigned off;
    int rc;
    if (rng_service_healthy() == 0u) return -1;
    if (rng_service_bytes(s_seed, 32) != 0) return -1;
    ed25519_pub(s_seed, pub);
    memcpy(s_pub, pub, 32);
    signer_record_build(s_seed, s_pub, rec);
    memset(image, 0, sizeof image);             /* pad 字节 0x00（编程过，非 0xFF） */
    memcpy(image, rec, sizeof rec);
    if (flash_unlock() != 0) return -1;
    rc = flash_erase_sector7();
    for (off = 0; rc == 0 && off < SIGNER_KEY_PAD; off += 32u)
        rc = flash_program_word(SIGNER_KEY_ADDR + off, image + off);
    flash_lock();
    if (rc != 0) return -1;
    /* 写后读回：必须 parse 通过且 pub 与写入一致，否则视为失败（fail-closed） */
    {
        uint8_t back_seed[32], back_pub[32];
        uint8_t rec2[SIGNER_REC_SIZE];
        memcpy(rec2, (const void *)SIGNER_KEY_ADDR, sizeof rec2);
        if (signer_record_parse(rec2, back_seed, back_pub) != 0) return -1;
        for (unsigned i = 0; i < 32; i++)
            if (back_pub[i] != pub[i] || back_seed[i] != s_seed[i]) return -1;
    }
    return 0;
}

void signer_service_boot(void)
{
    int rc = key_record_load();
    if (rc == 0) { s_ready = 1; return; }
    if (rc == 1) s_ready = (key_record_generate() == 0) ? 1u : 0u;
    /* rc < 0：记录损坏 → 保持 UNAVAILABLE，绝不静默换钥匙（用户可擦除 bank1 末扇区重置） */
}

/* ---------- 十六进制工具 ---------- */
static int hexv(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}
static int parse_hex64(const char *s, uint8_t out[32])
{
    for (int i = 0; i < 32; i++) {
        int a = hexv(s[2 * i]), b = hexv(s[2 * i + 1]);
        if (a < 0 || b < 0) return -1;
        out[i] = (uint8_t)(a * 16 + b);
    }
    return 0;
}
static void emit_hex(const uint8_t *p, unsigned n, char *out)
{
    static const char HEX[] = "0123456789abcdef";
    for (unsigned i = 0; i < n; i++) {
        out[2 * i] = HEX[(p[i] >> 4) & 0xFu];
        out[2 * i + 1] = HEX[p[i] & 0xFu];
    }
    out[2 * n] = '\0';
}

/* ---------- 命令 ----------
 * 协议（R32-3）：私钥绝不离开设备——没有读 seed / 导出密钥的命令，未知命令一律
 * 落回 rng_service_poll（其未知命令只计数不执行）。
 *   $?PUB           -> $!PUB,<64hex pub>,<16hex keyId>\r\n | $!ERR,SIGNER
 *   $?SIG,<64hex>   -> $!SIG,<128hex sig>\r\n               | $!ERR,SIGNER
 * 摘要签名：宿主把 authMessage 规范化后取 SHA-512 前 32 字节的 hex 发上来，
 * 设备对这 32 字节直接 Ed25519 签名（行长 71B < 199B 行缓冲）。
 */
int signer_service_poll(const char *line, uint16_t len)
{
    if (s_send == 0) return 0;

    if (len == 5 && strncmp(line, "$?PUB", 5) == 0)
    {
        if (!s_ready) { s_send("$!ERR,SIGNER\r\n"); return 1; }
        {
            char hx[65], kid[17], out[96];
            uint8_t kd[64];
            emit_hex(s_pub, 32, hx);
            sha512(s_pub, 32, kd);
            emit_hex(kd, 8, kid);
            strcpy(out, "$!PUB,");
            strcat(out, hx);
            strcat(out, ",");
            strcat(out, kid);
            strcat(out, "\r\n");
            s_send(out);
        }
        return 1;
    }
    if (len == 6u + 64u && strncmp(line, "$?SIG,", 6) == 0)
    {
        uint8_t msg[32], sig[64];
        char hx[129], out[200];
        if (!s_ready) { s_send("$!ERR,SIGNER\r\n"); return 1; }
        if (parse_hex64(line + 6, msg) != 0) { s_send("$!ERR,SIGNER\r\n"); return 1; }
        ed25519_sign(s_seed, msg, 32, sig);
        emit_hex(sig, 64, hx);
        strcpy(out, "$!SIG,");
        strcat(out, hx);
        strcat(out, "\r\n");
        s_send(out);
        return 1;
    }
    return 0;   /* 非签名器命令 → 交给 rng_service_poll */
}
