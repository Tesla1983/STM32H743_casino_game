"""老虎机 RTP 标定（与 slot_machine.html 逻辑逐行对齐）。

模型（2026-11 对齐真机）：
  - 5 条 64 格虚拟条带（REEL_COUNTS 决定每轮符号分布，scatter 每轮 2 格）
  - 9 条 payline，wild 百搭，scatter 任意位置 ≥3 触发 15 次免费转
  - 免费转期间线奖 ×3（scatter 派彩不参与乘数）
  - 真实机三变量投注模型：总注 = 线数 × 每线币数 × 面额；
    RTP 与注额无关，这里用「每线 1 单位」等价计算
  - 真随机字节 -> 停位(byte%64)；这里用伪随机等价模拟（分布只看均匀性，不影响 RTP）

用法：
  py -3.12 rtp_sim.py [N] [LINES]
    N     样本数，默认 1_000_000
    LINES 激活线数 ∈ {1,3,5,7,9}，默认 9
  例：py -3.12 rtp_sim.py 500000 3
"""
import random
import sys

WILD = "wild"
SCAT = "scatter"
SYM_ORDER = ["seven", "diamond", "bell", "bar", "cherry", "lemon", "star", "wild", "scatter"]

REEL_COUNTS = [
    {"seven":2,"diamond":3,"bell":4,"bar":6,"cherry":15,"lemon":16,"star":14,"wild":2,"scatter":2},
    {"seven":2,"diamond":3,"bell":5,"bar":7,"cherry":14,"lemon":15,"star":13,"wild":3,"scatter":2},
    {"seven":3,"diamond":4,"bell":5,"bar":7,"cherry":14,"lemon":14,"star":12,"wild":3,"scatter":2},
    {"seven":2,"diamond":3,"bell":5,"bar":7,"cherry":14,"lemon":15,"star":14,"wild":2,"scatter":2},
    {"seven":3,"diamond":4,"bell":6,"bar":8,"cherry":14,"lemon":14,"star":12,"wild":1,"scatter":2},
]

def build_reel(counts):
    # 展开成 64 格多重集，再用与 64 互质的步长 31 均匀落位（i*31 mod 64 是全排列），
    # 保证每格恰好一个符号、无覆盖，实际条带严格等于 REEL_COUNTS。
    bag = []
    for sym in SYM_ORDER:
        bag.extend([sym] * counts.get(sym, 0))
    assert len(bag) == 64, len(bag)
    return [bag[(i * 31) % 64] for i in range(64)]

REELS = [build_reel(c) for c in REEL_COUNTS]

LINES = [
    [1,1,1,1,1],[0,0,0,0,0],[2,2,2,2,2],
    [0,1,2,1,0],[2,1,0,1,2],
    [0,0,1,2,2],[2,2,1,0,0],
    [1,0,0,0,1],[1,2,2,2,1],
]
LINES_N = len(LINES)

# 加入扩展 WILD 后重新标定（约 ×0.80），把 RTP 拉回 ~95%
PAY = {
    "seven":[31,118,590], "diamond":[14,58,295], "bell":[11,31,118],
    "bar":[7,17,90], "cherry":[7,14,58], "lemon":[3,11,47], "star":[3,11,47],
}
SCAT_PAY = {3:2, 4:9, 5:46}
FREE_TRIGGER = 15
FREE_MULT = 3
MAX_WIN_MULT = 5000     # 单局封顶 = 5000 × 总注（与前端一致；JACKPOT 另计）


def grid_from(pos):
    g = [[None]*5 for _ in range(3)]
    for r in range(3):
        for i in range(5):
            g[r][i] = REELS[i][(pos[i] - (1 - r)) % 64]
    return g


def eval_line(g, line, bet_per_line):
    target = None
    matched = 0
    for i in range(5):
        s = g[line[i]][i]
        if s == WILD:
            matched += 1
        elif s == SCAT:
            break                       # scatter 不参与 payline，只在任意位置触发免费转
        elif target is None:
            target = s
            matched += 1
        elif s == target:
            matched += 1
        else:
            break
    if matched >= 3:
        sym = "seven" if target is None else target
        return PAY[sym][matched - 3] * bet_per_line
    return 0


def expand_wilds(g):
    """扩展 WILD：某列出现 WILD 时整列（除 SCATTER 外）视为 WILD（与前端一致）。"""
    e = [[None] * 5 for _ in range(3)]
    for i in range(5):
        has = (i in (1,2,3)) and (g[1][i] == WILD)   # 仅中间三列的中行 WILD 触发整列扩展
        for r in range(3):
            e[r][i] = WILD if (has and g[r][i] != SCAT) else g[r][i]
    return e


def evaluate(pos, N, bet_per_line, bet):
    g = expand_wilds(grid_from(pos))
    total = 0
    for li in range(N):                 # 只结算前 N 条激活线
        total += eval_line(g, LINES[li], bet_per_line)
    scat = sum(1 for r in range(3) for i in range(5) if g[r][i] == SCAT)
    scat_win = 0
    if scat >= 3:
        scat_win = SCAT_PAY.get(scat, SCAT_PAY[5]) * bet
        total += scat_win
    return total, scat, scat_win


def play_once(N, bet_per_line, bet):
    pos = [random.randrange(64) for _ in range(5)]
    return evaluate(pos, N, bet_per_line, bet)


def run(n, N, coin=1):
    bet_per_line = coin
    bet = N * coin                                        # 总注（面额与 RTP 无关，取 1）
    cap = MAX_WIN_MULT * bet
    tot = line_base = line_fs = scat_pay = 0.0
    base_trig = retrig = fs_cnt = hits = 0
    s1 = s2 = 0.0                                         # 每局收益(×bet)的一阶/二阶矩
    max_ret = 0.0
    bucket = [0] * 7                                      # 0,(0,1),[1,5),[5,20),[20,50),[50,100),>=100 （×bet）
    for _ in range(n):
        win, scat, scat_win = play_once(N, bet_per_line, bet)
        win = min(win, cap)                               # 单局封顶（与前端一致）
        line = win - scat_win
        line_base += line; scat_pay += scat_win
        spin_total = win
        if scat >= 3:
            base_trig += 1
            free, guard = FREE_TRIGGER, 0
            while free > 0 and guard < 1000:
                free -= 1; guard += 1; fs_cnt += 1
                w2, s2_, s2w = play_once(N, bet_per_line, bet)
                l2 = (w2 - s2w) * FREE_MULT               # 免费转线奖 ×3
                line_fs += l2; scat_pay += s2w
                spin_total += min(l2 + s2w, cap)
                if s2_ >= 3:
                    free += FREE_TRIGGER
                    retrig += 1
        tot += spin_total
        if win > 0:
            hits += 1
        r = spin_total / bet
        s1 += r; s2 += r * r
        if r > max_ret:
            max_ret = r
        if   r == 0:   bucket[0] += 1
        elif r < 1:    bucket[1] += 1
        elif r < 5:    bucket[2] += 1
        elif r < 20:   bucket[3] += 1
        elif r < 50:   bucket[4] += 1
        elif r < 100:  bucket[5] += 1
        else:          bucket[6] += 1
    per = 100 / (n * bet)
    mean = s1 / n
    var = max(0.0, s2 / n - mean * mean)
    std = var ** 0.5
    print(f"配置              : LINES={N} COIN={coin} BET={bet}  (封顶 {MAX_WIN_MULT}x = {cap})")
    print(f"样本数            : {n}")
    print(f"RTP              : {tot * per:.3f}%")
    print(f"线奖(基础)        : {line_base * per:.3f}%")
    print(f"线奖(免费转 ×{FREE_MULT})   : {line_fs * per:.3f}%")
    print(f"scatter 派彩      : {scat_pay * per:.3f}%")
    print(f"线奖合计          : {(line_base + line_fs) * per:.3f}%")
    print(f"免费转触发        : {base_trig/n*100:.3f}%  (约 1/{n/max(base_trig,1):.0f})")
    print(f"再触发            : 1/{n/max(retrig,1):.0f}")
    print(f"平均免费转/触发   : {fs_cnt/max(base_trig,1):.2f}")
    print("---- PAR ----")
    print(f"命中率(任一派彩)  : {hits/n*100:.3f}%  (约 1/{n/max(hits,1):.2f})")
    print(f"波动率(std/注)    : {std:.3f} × bet    (var={var:.2f})")
    print(f"最大单局赢取      : {max_ret:.1f} × bet")
    labels = ["0", "0~1", "1~5", "5~20", "20~50", "50~100", ">=100"]
    print("收益分布(×bet)    : " + "  ".join(f"{labels[i]}:{bucket[i]/n*100:.2f}%" for i in range(7)))


if __name__ == "__main__":
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 1_000_000
    N = int(sys.argv[2]) if len(sys.argv) > 2 else 9
    run(n, N)
