/**
 * @file        rng_parse.h
 * @brief       RNG 命令行的严格十进制解析（固件与主机测试共用同一份实现）
 *
 * 审计 P2-1（RNG 1.0 收尾）：此前 v1.1 / v1.0 各自维护一套 `* 10 + digit`
 * 的溢出判断，且只查 `value > 429496729`——当 value 恰为 429496729 且下一位
 * 数字 > 5 时仍会回绕（如 4294967297 → 1、4294967296 → 0），非法输入可能
 * 被当成合法长度/序号接受。
 *
 * 这里统一为一个严格的 uint32 十进制解析器，并在乘 10 之前同时检查边界：
 *   value > UINT32_MAX/10  或  (value == UINT32_MAX/10 且 digit > UINT32_MAX%10)
 * 溢出即判解析失败（不推进索引、不产出部分值）。
 *
 * 仅依赖 <stdint.h> / <string.h> 与 RNG_MAX_REQ（由 rng_service.h 提供），
 * 不依赖 HAL，可被 tools/verify/rng_parse_host_test.c 在主机上直接编译测试。
 */
#ifndef RNG_PARSE_H
#define RNG_PARSE_H

#include <stdint.h>
#include <string.h>

#ifndef RNG_MAX_REQ
#error "rng_parse.h 需要先包含 rng_service.h（RNG_MAX_REQ）"
#endif

/**
 * 从 s[*ip] 起解析一段连续十进制数字到 uint32。
 *  - 成功：*out = 值，*ndig = 数字位数（>0），*ip 指向首个非数字字符，返回 0；
 *  - 无数字：*ndig = 0，返回 -1；
 *  - 溢出：  *ndig = -1，*ip 停在溢出处，返回 -1（绝不回绕）。
 */
static int rng_parse_u32_dec(const char *s, int *ip, int len,
                             uint32_t *out, int *ndig)
{
    int i = *ip;
    int nd = 0;
    uint32_t v = 0u;

    while (i < len && s[i] >= '0' && s[i] <= '9')
    {
        uint32_t d = (uint32_t)(s[i] - '0');
        /* P2-1：边界必须同时判 —— 429496729*10+6/7/8/9 会回绕 */
        if (v > 429496729u || (v == 429496729u && d > 5u))
        {
            nd = -1;
            break;
        }
        v = v * 10u + d;
        nd++;
        i++;
    }
    *ip = i;
    *out = v;
    *ndig = nd;
    return (nd > 0) ? 0 : -1;
}

/**
 * 解析完整请求行（v1.1: "$?RND1,<n>,<seq>"；v1.0: "$?RND,<n>"）。
 * 严格口径：数字段非空、完整到行尾、无尾随/多余字符、无溢出、
 * n∈[1, RNG_MAX_REQ]、seq∈[0, UINT32_MAX]。
 * 返回 0=合法（写出 *out_n / *out_seq），-1=畸形/越界/溢出。
 */
static int rng_parse_request(const char *line, int len, int v11,
                             uint32_t *out_n, uint32_t *out_seq)
{
    int i, nd;
    uint32_t n = 0u, seq = 0u;

    if (line == 0 || len <= 0) return -1;

    if (v11)
    {
        if (len < 8 || memcmp(line, "$?RND1,", 7) != 0) return -1;
        i = 7;
        if (rng_parse_u32_dec(line, &i, len, &n, &nd) != 0 || nd <= 0) return -1;
        if (i >= len || line[i] != ',') return -1;
        i++;
        if (rng_parse_u32_dec(line, &i, len, &seq, &nd) != 0 || nd <= 0) return -1;
        if (i != len) return -1;
        if (out_seq) *out_seq = seq;
    }
    else
    {
        if (len < 6 || memcmp(line, "$?RND,", 6) != 0) return -1;
        i = 6;
        if (rng_parse_u32_dec(line, &i, len, &n, &nd) != 0 || nd <= 0) return -1;
        if (i != len) return -1;
        if (out_seq) *out_seq = 0u;
    }

    if (n < 1u || n > RNG_MAX_REQ) return -1;
    if (out_n) *out_n = n;
    return 0;
}

#endif /* RNG_PARSE_H */
