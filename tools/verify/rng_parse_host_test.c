/**
 * @file        rng_parse_host_test.c
 * @brief       固件严格请求解析（rng_parse.h）主机测试 —— 审计 P2-1
 *
 * 直接编译固件同一份 rng_parse.h（不复制逻辑），覆盖：
 *   RNG-10 旧协议 $?RND,<n> 的 32 位整数溢出（4294967296 / 4294967297）必须拒绝
 *   RNG-11 新协议 $?RND1,<n>,<seq> 的长度字段溢出必须拒绝
 *   RNG-12 新协议序号 > UINT32_MAX 必须拒绝（4294967296 曾回绕成 0）
 * 另含合法边界（4294967295 序号、n=4096、前导零）与畸形行回归。
 *
 * 构建（CI python-tests job）：
 *   cc -std=c99 -O2 -Wall -Werror -I firmware/rng_dongle/vendor/src \
 *      tools/verify/rng_parse_host_test.c -o /tmp/rng_parse_host_test
 */
#include <stdio.h>
#include <string.h>
#include <stdint.h>

#include "rng_service.h"
#include "rng_parse.h"

static int g_fail = 0;
static int g_total = 0;

static int parse(const char *s, int v11, uint32_t *n, uint32_t *seq)
{
    return rng_parse_request(s, (int)strlen(s), v11, n, seq);
}

static void expect_ok(const char *name, const char *line, int v11,
                      uint32_t want_n, uint32_t want_seq)
{
    uint32_t n = 0xDEADBEEFu, seq = 0xDEADBEEFu;
    int rc = parse(line, v11, &n, &seq);
    int ok = (rc == 0 && n == want_n && (!v11 || seq == want_seq));
    g_total++;
    if (!ok)
    {
        g_fail++;
        printf("FAIL %s: %s rc=%d n=%u seq=%u\n", name, line, rc, n, seq);
    }
}

static void expect_err(const char *name, const char *line, int v11)
{
    uint32_t n = 0, seq = 0;
    int rc = parse(line, v11, &n, &seq);
    g_total++;
    if (rc == 0)
    {
        g_fail++;
        printf("FAIL %s: %s 应拒绝但 rc=0 n=%u seq=%u\n", name, line, n, seq);
    }
}

int main(void)
{
    /* --- 合法基线 --- */
    expect_ok("v1.0 32B", "$?RND,32", 0, 32, 0);
    expect_ok("v1.0 4096B", "$?RND,4096", 0, 4096, 0);
    expect_ok("v1.0 前导零", "$?RND,0007", 0, 7, 0);
    expect_ok("v1.1 seq=0", "$?RND1,1,0", 1, 1, 0);
    expect_ok("v1.1 常规", "$?RND1,512,7", 1, 512, 7);
    expect_ok("v1.1 seq=UINT32_MAX", "$?RND1,4096,4294967295", 1, 4096, 4294967295u);

    /* --- RNG-10：旧协议长度字段 32 位溢出（原实现仅判 >429496729，边界回绕） --- */
    expect_err("RNG-10a $?RND,4294967296", "$?RND,4294967296", 0);
    expect_err("RNG-10b $?RND,4294967297", "$?RND,4294967297", 0);
    expect_err("RNG-10c $?RND,4294967295", "$?RND,4294967295", 0);
    expect_err("RNG-10d $?RND,4294967290", "$?RND,4294967290", 0);
    expect_err("RNG-10e $?RND,99999999999", "$?RND,99999999999", 0);

    /* --- RNG-11：新协议长度字段溢出（旧实现同样边界回绕到 1） --- */
    expect_err("RNG-11a $?RND1,4294967297,0", "$?RND1,4294967297,0", 1);
    expect_err("RNG-11b $?RND1,4294967296,0", "$?RND1,4294967296,0", 1);
    expect_err("RNG-11c $?RND1,4294967295,0", "$?RND1,4294967295,0", 1);

    /* --- RNG-12：新协议序号 > UINT32_MAX（4294967296 曾回绕成 0 被接受） --- */
    expect_err("RNG-12a seq=4294967296", "$?RND1,1,4294967296", 1);
    expect_err("RNG-12b seq=4294967297", "$?RND1,1,4294967297", 1);
    expect_err("RNG-12c seq=9999999999", "$?RND1,1,9999999999", 1);
    expect_err("RNG-12d seq=42949672950", "$?RND1,1,42949672950", 1);

    /* --- 既有严格口径回归（不得因重构放宽） --- */
    expect_err("空长度", "$?RND,", 0);
    expect_err("非数字", "$?RND,abc", 0);
    expect_err("零", "$?RND,0", 0);
    expect_err("超上限 n", "$?RND,4097", 0);
    expect_err("尾随空格", "$?RND,1 ", 0);
    expect_err("尾随字符", "$?RND,32x", 0);
    expect_err("v1.1 缺 seq", "$?RND1,512", 1);
    expect_err("v1.1 空 seq", "$?RND1,512,", 1);
    expect_err("v1.1 空 n", "$?RND1,,7", 1);
    expect_err("v1.1 多余字段", "$?RND1,512,7,9", 1);
    expect_err("v1.1 n 越界", "$?RND1,4097,0", 1);
    expect_err("v1.1 n=0", "$?RND1,0,0", 1);
    expect_err("v1.1 尾随空格", "$?RND1,1,7 ", 1);
    expect_err("前缀不符", "$?RNDX,1", 0);

    printf("rng_parse_host_test: %d/%d 通过\n", g_total - g_fail, g_total);
    return g_fail ? 1 : 0;
}
