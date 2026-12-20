# -*- coding: utf-8 -*-
"""审计批次E（P1-2 固件严格解析 + P1-3 RX overflow 标志 + P2-2 FI 严格校验）。"""
import io

# ============ rng_service.h：导出协议错误计数 ============
p = "firmware/rng_dongle/vendor/src/rng_service.h"
s = io.open(p, encoding="utf-8").read()
old = """extern uint64_t g_rng_bytes;   /* 累计产出字节数 */
extern uint32_t g_rng_err;     /* 累计 RNG 错误（SECS/CECS）次数 */"""
new = """extern uint64_t g_rng_bytes;   /* 累计产出字节数 */
extern uint32_t g_rng_err;     /* 累计 RNG 错误（SECS/CECS）次数 */
extern uint32_t g_rng_bad;     /* 累计协议错误（malformed 请求 / RX 超长帧），STAT 第 4 字段 */"""
assert s.count(old) == 1
s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("rng_service.h OK")

# ============ rng_service.c：严格解析 + bad 计数 ============
p = "firmware/rng_dongle/vendor/src/rng_service.c"
s = io.open(p, encoding="utf-8").read()

pairs = [
("""uint64_t g_rng_bytes = 0;
uint32_t g_rng_err   = 0;""",
 """uint64_t g_rng_bytes = 0;
uint32_t g_rng_err   = 0;
uint32_t g_rng_bad   = 0;     /* P1-2/P1-3：协议错误计数（malformed / 超长帧） */"""),
# 严格解析
("""    /* ---- $?RND,<n> ---- */
    if (len >= 6 && strncmp(line, "$?RND,", 6) == 0)
    {
        uint32_t n = 0;
        int i = 6;
        while (i < (int)len && line[i] >= '0' && line[i] <= '9')
        {
            n = n * 10u + (uint32_t)(line[i] - '0');
            i++;
        }
        if (n < 1u) n = 1u;
        if (n > RNG_MAX_REQ) n = RNG_MAX_REQ;

        if (rng_service_bytes(s_obuf, n) == 0)""",
 """    /* ---- $?RND,<n> ---- P1-2：严格解析——数字必须完整到行尾、n∈[1,RNG_MAX_REQ]，
     * 空数字 / 非数字 / 尾随字符 / 溢出超上限一律 $!ERR + 计数，绝不静默修正。 */
    if (len >= 6 && strncmp(line, "$?RND,", 6) == 0)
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
            uart1_send((const uint8_t *)"$!ERR\\r\\n", 7);
            return;
        }

        if (rng_service_bytes(s_obuf, n) == 0)"""),
# 未知命令：计数
("""    /* 未知命令：忽略（不回显，避免干扰主机解析） */
}""",
 """    /* 未知命令：计数（P1-2 错误可观测），仍不回显避免干扰主机解析 */
    g_rng_bad++;
}"""),
]
for old, new in pairs:
    assert s.count(old) == 1, old[:60]
    s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("rng_service.c OK")

# ============ main_dongle.c：RX overflow + FI 严格校验 + STAT 第4字段 ============
p = "firmware/rng_dongle/src/main_dongle.c"
s = io.open(p, encoding="utf-8").read()

pairs = [
# ISR：超长置 overflow 位；行尾遇 overflow 丢整行计数
("""            if (r == '\\r' || r == '\\n')
            {
                if ((g_usart_rx_sta & 0x3FFFu) != 0u)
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
                /* 超长：丢弃多余字节（保持行内前 199 B），不置错误位——协议层会拒 */
            }""",
 """            if (r == '\\r' || r == '\\n')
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
            }"""),
# FI 严格校验（P2-2）：$?FI,<单个 1-4 数字>
("""        else if (len >= 6 && strncmp(line, "$?FI,", 5) == 0)
        {
            g_usart_rx_sta = 0;
            uint8_t code = (uint8_t)(line[5] - '0');
            rng_service_fi(code);
            char ack[] = "$!FI, \\r\\n";              /* 回显注入码，主机据此确认 */
            ack[5] = (char)('0' + code);
            uart1_send_str(ack);
        }""",
 """        else if (len == 6 && strncmp(line, "$?FI,", 5) == 0
                 && line[5] >= '1' && line[5] <= '4')     /* P2-2：严格单数字 1-4，负例不执行 */
        {
            g_usart_rx_sta = 0;
            uint8_t code = (uint8_t)(line[5] - '0');
            rng_service_fi(code);
            char ack[] = "$!FI, \\r\\n";              /* 回显注入码，主机据此确认 */
            ack[5] = (char)('0' + code);
            uart1_send_str(ack);
        }"""),
# STAT 追加协议错误计数（第 4 字段；主机 _stat_health 按 parts[1..3] 解析，向后兼容）
("""    at = u32_ascii((uint32_t)rng_service_healthy(), buf, at);
    buf[at++] = '\\r';
    buf[at++] = '\\n';""",
 """    at = u32_ascii((uint32_t)rng_service_healthy(), buf, at);
    buf[at++] = ',';
    at = u32_ascii(g_rng_bad, buf, at);        /* P1-2/P1-3：协议错误计数（可观测） */
    buf[at++] = '\\r';
    buf[at++] = '\\n';"""),
]
for old, new in pairs:
    assert s.count(old) == 1, old[:60]
    s = s.replace(old, new)
# main_dongle 引用 g_rng_bad 需 extern
old = """/* rng_service.c 依赖的两个符号（语义见 include/SYSTEM/usart/usart.h） */"""
new = """extern uint32_t g_rng_bad;     /* 协议错误计数（rng_service.c 定义） */

/* rng_service.c 依赖的两个符号（语义见 include/SYSTEM/usart/usart.h） */"""
assert s.count(old) == 1
s = s.replace(old, new)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("main_dongle.c OK")
