# STM32H743 Slot Machine (True-Random Driven)

中文版：[README.md](README.md)

A standalone project that depends only on a single **STM32H743** (CH340 serial, protocol 1.1 `$?RND1,<n>,<seq>`, compatible with legacy protocol 1.0 `$?RND,<n>`); it does not depend on any other dev board or project.

Core idea: **The STM32H743 on-chip TRNG provides physical true-random entropy**. On the **online** path those bytes are supplied directly to the game's random-consumer modules over the serial bridge; on the **offline** path (entropy snapshot / seed pool / explicit OS CSPRNG) a **ChaCha20 DRBG** expands the sample into a random stream. The five games (`slot_machine.html` slot machine, `baccarat.html` baccarat, `dice.html` Sic Bo, `blackjack.html` blackjack, `texas_holdem.html` Texas Hold'em) use these bytes to drive the complete game logic — reels / dealing, payout, scoring, and rendering all happen on the host. The true-random source only decides "which cell a reel stops on / which card is dealt"; the symbol distribution and payout table determine the long-term probabilities.

---

## 1. STM32H743 Hardware & Firmware

- **Main MCU**: STM32H743VIT6, with a built-in **TRNG** (True Random Number Generator, based on an analog ring oscillator).
- **Communication**: CH340 serial (USART1, 115200 8N1).
  - Identification / diagnostics: `$?PING` → `$!PONG`; `$?VER` → `$!VER,RNGDONGLE-1.1`; `$?STAT` → `$!STAT,<total bytes>,<errors>,<health latch>,<protocol errors>` (`$?VER`/`$?STAT` are specific to the minimal firmware).
  - **Protocol 1.1 (current production version)**: `$?RND1,<n>,<seq>` → `$!RND1,<seq>,<n>*HH\r\n` + `n` payload bytes + 4-byte CRC32 (little-endian, standard 0xEDB88320). The header echoes the sequence number; the host verifies header XOR, sequence, length and payload CRC32.
  - **Protocol 1.0 (legacy firmware compatibility)**: `$?RND,<n>` → `$!RND,<n>*HH\r\n` + `n` raw payload bytes. Used only when `$?VER` gets no response but `$!PING` is alive (old firmware does not implement VER).
  - **Capability negotiation**: the host queries `$?VER` during `open()` to decide the protocol version. `RNGDONGLE-1.1` enables sequence + CRC32; `RNGDONGLE-1.0` uses v1.0. A malformed VER response, or no VER response and no PING response, aborts that connection attempt (reconnect and renegotiate). At runtime, empty/malformed frames are retried and **never** cause a downgrade that would drop CRC protection.
- **Firmware** (minimal firmware in `firmware/`, RNG dongle; prebuilt in `firmware/prebuilt/`): RNG + serial only. The current default build uses about **4,284 B** flash; flashing (download + reset) takes about **2.45 s**; measured serial throughput is about **9.6 KB/s** (all figures from the latest hardware acceptance record).
  - The prebuilt files are still named `rng_dongle-1.0.{bin,elf}` — a **historical artifact name** kept for CI hash verification and flashing-script compatibility. The actual firmware protocol version is reported by `$?VER` and is currently **`RNGDONGLE-1.1`**.
  - Strict decimal parsing (`rng_parse.h`) is shared by v1.0/v1.1; 32-bit overflow inputs (e.g. `4294967296`/`4294967297`) are rejected with `$!ERR`.
- **Opening the serial port does not reset the board**: set `dtr=True, rts=False` before `open()`, to avoid the RTS (NRST) low pulse accidentally resetting the board.
- **Read-only operations**: the bridge only sends `$?PING` / `$?VER` / `$?STAT` / `$?RND[,1],<n>[,<seq>]`; it does not write flash, touch option bytes, or toggle BOOT0/NRST.
- **Serial exclusivity**: the bridge holds the CH340 exclusively while running; other programs cannot open it at the same time.

---

## 2. Games

This project now includes **five games**, all driven by the same STM32H743 physical true-random source:

- **Slot machine (`slot_machine.html`)**: 5 reels × 3 visible rows per spin (top / middle / bottom), 9 paylines total, with `wild` and `scatter`; reels, payout, scoring, and rendering all run on the host.
- **Baccarat (`baccarat.html`)**: shares the same random chain and the same wallet with this project, also driven by H743 physical entropy.
- **Sic Bo (`dice.html`)**: three dice per round, sharing the same random chain and the same wallet as the other games.
- **Blackjack (`blackjack.html`)**: shares the same random chain and the same wallet as the other games, also driven by H743 physical entropy.
- **Texas Hold'em (`texas_holdem.html`)**: a fifth game category added to this project, sharing the same H743 random chain and the same wallet as the other games.

The only difference between the five games is "how they consume the random bytes" (reel distribution / payout table / dealing rules); **the true-random source only decides "where the next outcome lands / which card is dealt", while the long-term probability is determined by the game rules and is independent of the random source**.

### Mapping random bytes to game outcomes

- **Slot machine**: reel stops are mapped with `byte % 64` (5 bytes per spin = 5 reels); 256 is divisible by 64, so every stop has the same number of source bytes — no modulo bias.
- **The other four games (card games, Sic Bo, etc.)**: all use `rndInt(k)` from `core/random.js` — **16-bit rejection sampling** (read a `u16`, discard the `65536 % k` tail, then take modulo), eliminating modulo bias. Texas Hold'em deals **without replacement** (`rndInt(deck.length)`, then remove the card from the deck).
- Abnormal stream guard: if rejection sampling fails 512 times in a row (e.g. a stream stuck in the rejected range), it throws `DATA:entropy bias`; the deal/roll flow catches it and **refunds the whole round**. It never loops forever and never falls back to `Math.random()`. `Math.random` is only used for UI/animation jitter or NPC action timing, never for dealing, reel stops or settlement.

### True-Random Driven: Why the H743 Hardware TRNG

During early development we evaluated multiple entropy sources (hardware TRNG / host OS CSPRNG / preset random seed tables) and finally chose the **on-chip TRNG of the STM32H743** as the physical entropy source. Core advantages:

- **True physical entropy, not algorithmic pseudo-randomness**: the H743 TRNG is a hardware peripheral sampling an on-chip **analog ring oscillator**; entropy comes from physical noise and is theoretically **unpredictable and non-reproducible**; distinct from browser `Math.random` or any "seed table" (with the seed you can replay the entire stream).
- **Built-in hardware health self-test + health latch**: at boot the firmware samples 512 bytes for self-test (all-identical / mono-bit frequency / longest run) and only opens the supply latch if all pass. Every sample checks **SECS / CECS** (seed / clock error) in the status register: seed errors follow the RM0433 sequence (clear SEIS → discard 12 words → re-check), clock errors verify HSI48 → clear CEIS → wait for CECS to clear automatically; recovery failure or more than 4 retries enters FAULT and closes the latch — **all further requests are refused**. Self-test/fault state is reported via `$?STAT`, which the host must read to judge entropy-source health (`$?PONG` only means the board is online).
- **Independent of the host**: the TRNG is a dedicated chip peripheral, unaffected by host CPU load, OS state, or process scheduling. **The default chain does not fall back to the host OS CSPRNG either** — the offline scenario is served by an **offline sample demo mechanism**: H743 physical entropy is captured into sample files beforehand, and the offline bridge reads only those samples and expands them with the ChaCha20 DRBG. It never occupies the serial port, coexists with the online bridge, and runs the full demo with no board attached. A fixed sample means a reproducible sequence, so this path is for demos / auditable replay only, never the sole entropy source for a real draw.
- **Two random chains, with separated responsibilities**:
  - **Online (H743 direct supply)**: TRNG → USART1/CH340 → HTTP `/rnd` → game consumer modules. Bytes are passed through **as-is** — no ChaCha20 DRBG and no whitening.
  - **Offline (snapshot / seed pool / OS CSPRNG)**: sample or seed → KDF / **project-defined DRBG built on RFC 8439 ChaCha20** → HTTP `/rnd` → game. The DRBG **rekeys after each `generate()` call** (not after every internal 64-byte block), giving backtracking resistance (later output cannot reveal earlier output). It reseeds when new external entropy is available (by default attempted every 8192 B; if none is available it only increments `reseed_misses` and never pretends to have reseeded).
- **Statistical audit tooling (capability vs. actual evidence kept separate)**: the project ships `rng_audit.py` (256-bin chi-square / mono-bit / runs / serial correlation / bit autocorrelation / KS / entropy / compression / game-mapping fairness, etc.) for offline statistical checks of raw streams, entropy snapshots or game logs.
  - The latest hardware acceptance (H743/CH340, 16 KB serial sample) recorded: 0 bad frames, entropy estimate 7.9885 bits/byte (finite-sample MLE expectation for 16 KB is about 7.9888), chi-square z=+0.29.
  - The 200 KB audit stream in CI is generated by `os.urandom` for tool self-tests — it is **not** H743 hardware output.
  - **16 KB statistics do not prove min-entropy and are not NIST SP 800-90B certification**; the project makes no "full entropy certification" claim.

In one sentence: **the online chain supplies H743 physical random bytes directly; the offline chain expands samples with ChaCha20 DRBG** — the two chains are clearly separated, and neither silently substitutes the host OS CSPRNG by default.

#### Horizontal Selection: The Lottery-Class-Device Perspective

The core requirement of lottery-class devices such as lottery machines and slot machines is **unpredictable outcomes + uniform distribution** — so that every participant has equal odds and neither the player nor the operator can manipulate the result. This is fundamentally different from financial cryptography or key generation: such devices usually **do not need the "full entropy" bar** (every bit carrying 100% true randomness). A hardware RNG that passes standard statistical randomness tests and shows no obvious pattern or bias is sufficient (except in strictly regulated gambling equipment, which may carry mandatory certification).

Against this backdrop, re-evaluating four common MCUs with a TRNG:

| Chip | Random-number quality (key evidence) | Fit for lottery-class devices |
| :--- | :--- | :--- |
| **STM32H743** | On-chip hardware TRNG; ST lists it under NIST SP 800-22 test applicability (not an SP 800-90B certified part) | **Ample quality, with performance to spare**. Its RNG quality far exceeds typical needs and provides a solid fairness foundation; ST application note AN4230 lists it among applicable products for SP 800-22 statistical tests. **Note**: H743 is not in AN4230's SP 800-90B certificate table (which covers H7Rx/7Sx and others), and this project has not performed SP 800-90B min-entropy evaluation, so no "full entropy certification" is claimed. |
| **ESP32-S3** | Very high measured entropy (≈7.9998 bit/Byte), no official full-entropy cert. | **A strong candidate with excellent cost-performance**. Its physical entropy quality is more than enough for lottery use, and the integrated Wi-Fi/Bluetooth simplifies networking and remote management, sharply cutting system cost and complexity. |
| **RA6E2** | Clearly quantified entropy (0.872315 bit/bit), with an internal evaluation report | **A balanced choice that fits the function**. The official material lists "lottery-class devices" as a typical TRNG application, with data-backed reliable randomness; as an entry-level MCU it may also have a cost edge. |
| **RP2350** | Has a dedicated TRNG, but little public quantified-entropy data | **An option needing extra validation**. Community discussion notes its ROSC-based scheme may yield lower-quality randomness and needs careful configuration; for scenarios with explicit fairness requirements, choosing it means taking on more verification work yourself. |

**Selection advice**: the logic should shift from "pursuing the absolute highest quality" to "finding the best balance of cost, integration, and development convenience while meeting the fairness bar."

- **Hardware TRNG + project-built statistical audit** (commercial / regulated environments): **STM32H743VIT6** is a solid choice — the on-chip TRNG plus this project's statistical tests (chi-square / frequency / runs / autocorrelation / entropy) form a reproducible fairness evidence chain. Note this is not equivalent to NIST SP 800-90B entropy-source certification; if that level of endorsement is required, perform an SP 800-90B evaluation per AN4230 for the specific part, or select a model already in the certificate table.
- **High cost-performance + system integration** (smart lottery machines needing networking / remote management): **ESP32-S3** is a strong contender — its measured randomness fully meets the need, and the built-in wireless greatly simplifies the design.
- **Cost-sensitive + needing clear, data-backed reliability**: **RA6E2** fits well — officially recommended for lottery devices, with quantified entropy sufficient to prove fairness.

> **Key reminder**: the common industry practice is "use a hardware TRNG as a seed to drive a software CSPRNG and reseed periodically" to balance throughput and state forward security. In this project the **online path supplies raw hardware bytes directly** (measured throughput about 9.6 KB/s, enough for this game's consumption rate); only the **offline path** uses the ChaCha20 DRBG for expansion.

Two access methods: **Online** — the host sends `$?RND1` (or legacy `$?RND`, depending on negotiated protocol) to fetch physical bytes in real time; **Offline** — the **offline sample demo mechanism**: H743 physical entropy is captured into sample files beforehand, and the offline bridge reads only the file, does not occupy the serial port, and can coexist with the online bridge. Two kinds of samples are available: `random_raw.bin`, shipped with the repository (1 MB of true-random bytes sampled from the H743 hardware TRNG, split into 256-byte segments that feed the seed pool + ChaCha20 DRBG — **a full demo works with no board**), and `h743_entropy.json` (an entropy snapshot taken by `h743_snapshot.py` while the serial port is idle; `start_casino.py` keeps it valid and re-samples it while the serial port is idle when missing / older than 30 days / failing verification, otherwise falling back to the `random_raw.bin` seed pool). An **explicit** OS CSPRNG offline mode is also available (`--offline --entropy os`: no board, no file, not reproducible); it is **not a default source**, `start_casino.py` never enables it automatically, and it is never silently substituted when the H743 fails. **The default chain has no OS CSPRNG fallback**: when both the online and offline sources are unavailable, the round is cancelled and the wager refunded in full.

---

## 3. Running

Requirements: **Python 3.12+** and the dependencies in `requirements.txt` (`pyserial`):

```bash
py -3.12 -m pip install -r requirements.txt
```

> On the development machine the default `python` may not be the interpreter with pyserial, so examples use `py -3.12`; substitute whatever Python 3.12 command your machine provides.

```bash
# One-click start (recommended): launch the two H743 random-source bridges + open the game page
py -3.12 start_casino.py
#   Internally: ① ensure h743_entropy.json is available (re-sample during serial idle if
#      missing / older than 30 days / checksum fails); ② start online bridge 8765
#      (H743 serial direct supply, --entropy off); ③ start offline bridge 8770
#      (--offline --entropy file snapshot + DRBG; falls back to the seed pool
#      --offline --entropy off when the snapshot is unavailable, no serial port);
#      ④ open slot_machine.html; ⑤ act as watchdog (Ctrl+C ends both bridges together).
#      Optional: --no-browser to start bridges only, without opening the page.
```

---

## 4. Random-Source Runtime Mode Matrix

| Mode | How to start | Random source | Degradation behaviour | Use case |
|---|---|---|---|---|
| Demo (default) | `py -3.12 trng_server.py` (online 8765) or `py -3.12 trng_server.py --offline ...` (offline 8770) | Online: H743 serial direct supply; offline: H743 snapshot + DRBG (seed pool + DRBG when snapshot unavailable) | Degraded state allowed; insufficient buffer / board offline → 503; fetch failure triggers a full round refund in the game | Demo, development |
| **strict (real draw)** | `py -3.12 trng_server.py --strict` | **Only** online healthy H743 direct supply | Board offline/unhealthy, insufficient buffer, or offline mode → **503 refusal**, never silently degraded | Real draws, regulated scenarios |
| Offline replay (H743 snapshot) | `py -3.12 trng_server.py --offline --entropy file` | H743 snapshot + ChaCha20 DRBG (reproducible = predictable) | Refused under strict | Offline demo, audit replay |
| Offline seed pool | `py -3.12 trng_server.py --offline --entropy off` | `random_raw.bin` seed pool + ChaCha20 DRBG (reproducible) | Refused under strict | Board-less demo / comparison |
| Offline OS CSPRNG (explicit) | `py -3.12 trng_server.py --offline --entropy os` | Host OS CSPRNG seeding + ChaCha20 DRBG (not reproducible) | Refused under strict; never auto-enabled by the default startup flow | No board, no file, non-reproducible stream |

Under strict mode `/status` reports `"strict": true`; when the game's random fetch is refused (`DATA:entropy bias` or HTTP failure) it takes the existing refund path (full round refund) and never falls back to `Math.random()`.

---

## 5. Auditing Historical Game Results (`--source game`)

Export the rounds you want to check as CSV / JSONL, then run result-level statistics with `rng_audit.py` (this is **not** a random-stream simulation):

```bash
# Sic Bo: CSV with only the result column (sum 3..18)
py -3.12 rng_audit.py audit/last10.csv --source game --game dice \
  --json audit/last10_report.json --md audit/last10_report.md
# Other games: omit --game dice for generic integer-result statistics
py -3.12 rng_audit.py audit/last10.csv --source game --json audit/report.json
```

- **Input formats**
  - CSV: a single result column (an optional `result` header is fine). The script treats **every parseable numeric cell** as a result — do not mix in round IDs, bets, timestamps or other numeric columns.
  - JSONL: one round per line, e.g. `{"round_id":101,"game":"dice","result":8}`; the script reads the `value` / `outcome` / `result` field and ignores the rest, so extra context is fine.
- **Checks**: generic integer results get frequency chi-square (uniform baseline), Shannon entropy, lag-1 autocorrelation between consecutive rounds and a runs test; with `--game dice` and all values in 3..18 they switch to the Sic Bo theoretical triangular distribution: entropy against the theoretical entropy (3.599 bits) and sum-distribution chi-square (`GAME-SUM`), so normal Sic Bo is no longer falsely flagged against a uniform baseline. Autocorrelation is judged by significance (`p≥α`); the runs test splits high/low at the **theoretical median** (10.5 for Sic Bo; the range midpoint otherwise). Lag-1 / runs need `n≥20`, the sum-distribution check needs `n≥100`; below that they are reported as `INFO 样本过少` (too few samples) and skipped.
- **Scope & limitations**
  - `--game` currently supports `dice` only; other games get generic integer-result statistics, which cannot directly validate slot payout tables, baccarat payouts or Texas Hold'em hand distributions.
  - `--sim-rounds` only affects random-stream simulation (raw / snapshot / mapping layer), not `--source game`; there is no `--last 10` option — export or slice the last 10 rounds yourself.
  - **10 rounds is far too small**: it can only check log format, obvious anomalies and consecutive repeats, not prove randomness fairness; chi-square and entropy on 10 samples have very limited value (and if some bins in the observed range never appear, it may even report a stricter FAIL). The process exits non-zero if any `HIGH`/`CRITICAL` finding is raised, but on tiny samples that should not be treated directly as a fairness problem.

---

## 6. In-Page RNG Audit Log (Automatic Recording + Export)

All five game pages share `core/rng_audit.js`; each finished round appends one record of that hand's random consumption (stored in `localStorage`, ring-buffered to the latest 500 rounds):

- **Fields**: timestamp (t/iso), game, hand/tx id, bytes consumed in this hand `bytes` (counted by actual `u16` consumption; prefetch `fetched`/batch count recorded separately), mapped `result` and `detail` (dice, cards, reel stops, payouts, etc.), bridge status (mode/ok/strict/buffered/port/proto), and anomaly-refund flag `refunded` with a unified reason (`source_unavailable` / `entropy_bias` / `settle_failed`, etc.).
- **Status bar**: the bottom-left of every page shows the current source (online/offline), readiness, buffered bytes, strict flag, protocol version and recorded round count, with **CSV / JSON / Clear** buttons; bridge probes refresh it automatically. The strict health gate is unified in `CasinoCore.RngAudit.strictDenied`.
- **Auditing exported data**: JSON is the full log; CSV is a wide table (all bridge columns included). Before `rng_audit.py --source game`, extract a single-column result CSV (the helper skips refunds and non-integer results):

```bash
py -3.12 tools/verify/audit_log_extract.py rng_audit_xxx.json --game dice --out audit/last.csv
py -3.12 rng_audit.py audit/last.csv --source game --game dice --json audit/report.json --md audit/report.md
```

> Note: `bytes` is the random consumption of that hand (Sic Bo: 3 animation-turn u16s + 3 dice u16s = 12 B; slot: 5 B per spin; card games: a triggered whole-shoe shuffle is attributed to the hand that triggered it, otherwise 0 B). The audit log lives in the local browser and is not synced to the repository.

---

## 7. Long-Run Fairness Pipeline (100k–1M Hands: RTP / Variance / Max Drawdown)

`fairness_pipeline.py` runs all five games under the same random-consumption semantics and reports per game: **RTP (with 95% CI)**, **house edge**, **per-hand net variance/std**, **max drawdown of the player equity curve**, and fairness checks (RTP z-test, distribution chi-square, lag-1 autocorrelation, runs, entropy), written to both JSON and Markdown:

```bash
# Offline seed pool: consumes the next 256 B segment (table name/SHA-256/segment index recorded)
py -3.12 fairness_pipeline.py --hands 100000 --source seedpool \
  --json reports/fairness_100k.json --md reports/fairness_100k.md
# Fixed seed (fully deterministic; reproduce with --seed-hex from source.segment_hex)
py -3.12 fairness_pipeline.py --hands 20000 --source fixed --seed ci-fairness-v1 --alpha 0.001
# Real H743 serial stream (strict protocol 1.1/1.0, 4096 B batches; ~minutes for 100k hands)
py -3.12 fairness_pipeline.py --hands 20000 --source h743 --games dice
```

- **Game semantics**
  - Blackjack: 6 decks, 75% cut, S17, basic strategy (double any two / DAS / re-split to 4); theory RTP 99.5974% (house edge 0.4026%).
  - Slot: 9 lines, full free-spin chain; stops = `byte % 64`; reference RTP 93.98% (mean of 3×1M calibration runs, not analytic).
  - Baccarat: 8 decks (416 cards), reshuffle under 26, standard drawing; RTP reported for Player / Banker commission / Banker commission-free (default) / Tie, with commission-free Banker as the financial headline.
  - Sic Bo: 3 dice, 15 bet spots (big/small/odd/even/triple/sums/single) compared against analytic RTP from the 216 equiprobable outcomes; headline bet is Big.
  - Texas Hold'em: no house RTP; only 7-card hand-category frequencies vs exact `C(52,7)` probabilities, rank/suit uniformity and serial independence.
- **Checks & verdict**: default `--alpha 0.001` (conservative for 40+ tests); any `p<α` is `FAIL` with exit code 1. Verdict and severity are computed separately: a PASS with `α≤p<0.1` keeps a **LOW** advisory (visible in the overview "max severity" column); LOW does not fail, it only flags borderline statistical signals.
- **Standard-error semantics (v1.2, cluster-robust ratio estimator)**: Blackjack / Baccarat treat the **complete shoe as a cluster Block** — draws within one shoe are sampled without replacement, so the per-hand i.i.d. assumption does not hold; SE = √(B/(B−1)·ΣU_b²)/ΣW_b where U_b = N_b−(R̂−1)·W_b is the within-shoe residual (N_b = shoe net, W_b = shoe wager, B = number of shoes). This matches the RTP point estimate (Σreturns/Σwagers) as a **weighted ratio estimator** — shoes are weighted by their actual wager volume; with equal-weight shoes the new SE equals the old shoe-level std/√B times √(B/(B−1)) (the old formula used population variance /B, while the new one carries the B/(B−1) finite-sample correction — they are not strictly identical). Falls back to per-hand with a note when B < 30; the final shoe that never reaches the cut card is counted and flagged as `shoe_trunc_blocks`. Sic Bo / Slot are per-round independent and keep per-hand std / √n. Per-hand variance and equity-curve max drawdown are descriptive only and never drive grading.
- **Random-consumption semantics**: Sic Bo consumes 3×`rndInt(6)` (faces) + 3×`rndInt(2)` (animation turns, same as the page's `spinTo`) ≈ 12 B per round, matching the page order; slot consumes 5 B per spin (`byte % 64`); card games shuffle whole shoes with Fisher-Yates.
- **CI**: `tools/verify/fairness_pipeline_test.py` checks rejection sampling / analytic Sic Bo RTP / 7-card categories / fixed-seed determinism / unequal-weight-shoe cluster-robust SE exact solutions / LOW severity separation / Sic Bo 12 B consumption; CI also runs a 20k-hands-per-game fixed-seed smoke pipeline.
- **Boundary**: this report only verifies mapping-layer statistical fairness and long-run convergence; it **is not a min-entropy assessment and does not constitute SP 800-90B or any gambling regulatory certification**. Seed-pool/fixed modes are deterministic and reproducible; unpredictability depends on keeping seed material secret and rotating segments per session.
- **Archived reports & their scope**: `reports/fairness_100k.{md,json}` is the **seed-pool** run (DRBG derived from the public demo `random_raw.bin` table, reproducible) — it validates simulators, rule mapping and reproducibility; `reports/fairness_h743_100k.{md,json}` is a **real H743 serial** run of all five games, 100k hands each (protocol 1.1; all five games share one sequential byte stream, split per game via `source.offset_start/end_bytes`; 41/41 PASS, 5,675,510 B consumed / 5,685,248 B fetched / 1,388 requests); `reports/fairness_h743_dice_100k.{md,json}` is a Sic Bo-only real-device run (20/20 PASS, including 3×`rndInt(2)` animation consumption at 12 B/hand). Each game's `source` block is **per-game**: `offset_start/end_bytes` is that game's exclusive device fetch range (each game prefetches independently and discards its unconsumed tail, which is not carried into the next game); **offsets are zero-based on the first random payload byte of that report run and do not include the device's initial `$?STAT` self-test count after reset (e.g. 512 B); final device STAT = initial self-test count + total bytes fetched in the run (e.g. 512 + 5,685,248 = 5,685,760 B)**; `bytes_fetched` = range length, `bytes_consumed` = bytes actually consumed, `bytes_discarded_after_game` = prefetched tail discarded (9,738 B across the five games), `requests` = requests made by that game. The three are archived separately and must not be conflated: the real-device reports use **one H743 stream** sequentially across games, not five independent hardware entropy channels; the seed-pool report is a reproducible simulation and **must not be presented as real-device validation**; a statistical pass is not a min-entropy assessment or a gaming regulatory certification.

---

## 8. Current Version & Frozen Baselines

| Item | Value |
|---|---|
| Wallet reliability | **STM32H743 Casino Game — Core & Wallet Reliability Release 1.0**, frozen at R35.6 + FI-101 maintenance fix |
| RNG supply reliability | **RNG & Serial Supply Reliability 1.0**, frozen baseline `afbbd72b` (includes P2-1 overflow fix, P2-2 capability negotiation, end-to-end hardware acceptance) |
| Subsequent maintenance | Documentation/test cleanup from `2d3f5f02` onward is maintenance only; milestones are not reopened |
| Firmware protocol version | `RNGDONGLE-1.1` (query via `$?VER`); compatible with legacy `RNGDONGLE-1.0` |
| Prebuilt images | `firmware/prebuilt/rng_dongle-1.0.{bin,elf}` (historical filename, contains 1.1 firmware; SHA-256 in `SHA256SUMS.txt`) |
| Fairness pipeline | `fairness_pipeline.py` **v1.2** (shoe-level cluster-robust ratio SE, truncation flag by remaining cards, LOW advisory separated from verdict); reports `reports/fairness_100k.*` (seedpool), `reports/fairness_h743_100k.*` (H743 all five games, 100k each) and `reports/fairness_h743_dice_100k.*` (H743 Sic Bo only) archived separately |
| **R35 delivery baseline** | Code commit **`62b5062c3f11de4385ff3635c9d15b45ac774836`**, tag **`r35-baseline`** (CI #86 all 3 jobs green; prebuilt `.bin` SHA-256 `b2c9746c…6cd6` matches `SHA256SUMS.txt`) |
| CI coverage (kept after R35) | Wallet IDB 141, fault injection 215, e2e tabs 48, capacity stress, shoe-cut × wallet boundary 10, log extractor 11, Python audit self-proofs and 20k-hand pipeline regression |

- **Maintenance convention**: use `r35-baseline` as the reference for incremental audits; documentation/test maintenance does not automatically expand into full test-suite rewrites. Wallet reliability, RNG supply reliability and fairness statistics milestones stay frozen and are not reopened.
- **Physical H743 re-verification (2026-12-24)**: after an SWD reset gave a clean baseline, `$?VER`→`RNGDONGLE-1.1` and `$?STAT` read 512 B / errors 0 / latch 1 / protocol errors 0; 100k Sic Bo hands on COM9 passed all 20 checks (RTP 96.8860%, p=0.287), with the device byte counter closing exactly at 512 + 1,200,128 = 1,200,640 B against bytes fetched, and err=0 / bad=0 / latch=1 throughout; `reports/fairness_h743_dice_100k.*` was refreshed from this run.
- **Physical H743 five-game re-verification (2026-12-24)**: after another SWD reset, 100k hands per game across all five games (one shared sequential real-device stream, protocol 1.1) passed all 41 checks (5,675,510 B consumed / 5,685,248 B fetched / 1,388 requests), with `$?STAT` closing exactly at 512 + 5,685,248 = 5,685,760 B and err=0 / bad=0 / latch=1; report `reports/fairness_h743_100k.*` (Hold'em `FAIR-HOLDEM-CAT` p=0.045 is a LOW advisory, non-failing).
- **Known CI maintenance note (non-blocking)**: GitHub now runs legacy actions (`checkout@v4` / `setup-node@v4` / `setup-python@v5`) on Node 24 by force, emitting Node 20 deprecation warnings; tracked for a future unified upgrade and does not affect this delivery baseline.

## 9. License & Third-Party Components

- **Project code**: the project's own source code, scripts and documentation are licensed under **Apache-2.0**; see [`LICENSE`](LICENSE) at the repository root. This license covers only the project's own work and does not automatically extend to third-party components.
- **Third-party components**: STM32 HAL, CMSIS, ST vendor code under `firmware/rng_dongle/vendor/` and other third-party assets **remain governed by their own copyright headers and license terms** and are not automatically relicensed under the root Apache-2.0. For example, some CMSIS headers carry `SPDX-License-Identifier: Apache-2.0`, while ST HAL headers defer to that component's bundled LICENSE file or state "AS-IS" if none is supplied. "AS-IS" is a warranty disclaimer, **not** a grant of rights to freely use, modify or redistribute. Verify authorization in this order:
  1. A license file is bundled → follow that license.
  2. The source contains an explicit grant of rights → comply with the stated terms.
  3. Only a copyright notice is present (no grant), or the grant cannot be confirmed → treat as "authorization unconfirmed"; do not assume free redistribution; verify the upstream license first.

  **Do not remove third-party license files or copyright notices** when redistributing or modifying. Verified component sources, versions and license texts, plus the authorization classification of `sfx/` audio and `assets/` image resources, are listed in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

> This project is a hardware entropy-source engineering demo. It does not constitute any gambling regulatory certification, SP 800-90B certification, or third-party security certification. 16 KB sample entropy/chi-square statistics only show that the supply chain and health latch work; they **do not prove min-entropy**.
