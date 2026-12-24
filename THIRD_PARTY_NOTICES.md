# 第三方组件声明（Third-Party Notices）

本文件记录本仓库随附第三方组件的来源、版本线索与授权核实结果，配合根目录 [`LICENSE`](LICENSE) 与 [`README.md`](README.md) 第 9 节 / [`README_EN.md`](README_EN.md) 第 9 节使用。

> **声明文件本身不构成授权。** 各组件的实际权利义务以随组件保留的许可证文本及上游授权为准；若某项无法确认授权条件，不得默认自由使用、修改或再分发，须先核实上游许可。

## 1. 核实依据

- **ST 上游**：`STMicroelectronics/STM32CubeH7` 的 `v1.11.0` 标签：`LICENSE.md`（组件许可证表）以及 `Drivers/` 下各组件目录自带的 `LICENSE.md` / `LICENSE.txt`。
  - `LICENSE.md` 明确列出：`CMSIS` → Apache License 2.0（ARM Limited）；`CMSIS Device` → Apache License 2.0（ARM Limited - STMicroelectronics）；`STM32H7 HAL` → BSD-3-Clause（STMicroelectronics）。
- **ARM 上游**：`ARM-software/CMSIS_5` 的 `5.3.0` 标签：`LICENSE.txt`（Apache-2.0）。
- **本地匹配情况**：`CMSIS/Include/cmsis_version.h` 声明 `__CM_CMSIS_VERSION = 5.3`，`core_cm7.h` 与上游 v1.11.0 对应文件 SHA-256 一致；`stm32h7xx_hal.h` / `stm32h743xx.h` 与上游 v1.11.0 最接近，存在少量本地适配差异（如 `REV_ID_Z/A/X` 宏、`__CM7_REV` 等）。这些差异属于本项目适配，不改变各组件的上游许可证归属。

## 2. 已核实授权的组件

| 组件 | 本地路径 | 上游来源 | 版本 / 版权线索 | 许可证 | 随附许可证文本 |
|---|---|---|---|---|---|
| CMSIS Core(M) | `firmware/rng_dongle/vendor/third_party/CMSIS/Include/` | `ARM-software/CMSIS_5` | CMSIS Core(M) 5.3.0；文件头 `SPDX-License-Identifier: Apache-2.0`，Copyright (c) 2009–2018 Arm Limited | Apache-2.0 | [`CMSIS/LICENSE.txt`](firmware/rng_dongle/vendor/third_party/CMSIS/LICENSE.txt) |
| CMSIS Device (ST STM32H7xx) | `firmware/rng_dongle/vendor/third_party/CMSIS/Device/ST/STM32H7xx/` | `STMicroelectronics/STM32CubeH7` | 与 v1.11.0 相近；文件版权 2017 / 2019 STMicroelectronics | Apache-2.0（ARM Limited - STMicroelectronics） | [`CMSIS/Device/ST/STM32H7xx/LICENSE.md`](firmware/rng_dongle/vendor/third_party/CMSIS/Device/ST/STM32H7xx/LICENSE.md) |
| STM32H7 HAL Driver | `firmware/rng_dongle/vendor/third_party/STM32H7xx_HAL_Driver/` | `STMicroelectronics/STM32CubeH7` / `STMicroelectronics/stm32h7xx-hal-driver` | 与 v1.11.0 相近；文件版权 2017 / 2021 STMicroelectronics | BSD-3-Clause | [`STM32H7xx_HAL_Driver/LICENSE.md`](firmware/rng_dongle/vendor/third_party/STM32H7xx_HAL_Driver/LICENSE.md) |
| HAL 配置头文件 | `firmware/rng_dongle/vendor/src/stm32h7xx_hal_conf.h` | ST HAL 配置模板改编 | Copyright (c) 2017 STMicroelectronics | BSD-3-Clause | 同上（HAL 组件 `LICENSE.md`） |

`firmware/rng_dongle/vendor/` 下其余文件（`src/startup_gcc.s`、`src/syscalls.c`、`src/rng_service.*`、`cmake/arm-none-eabi.cmake`）为本项目自研代码，随项目主体采用 Apache-2.0。

## 3. 音效素材（`sfx/`，公开分发前需收尾）

`sfx/` 下 10 个 MP3 按核实程度分为两类。**仓库内未附带逐项许可证文本**，且文件名中的 `freesound_community` 是 Pixabay 上的素材发布账户线索，实际作者见下表。

### 3.1 来源与许可已识别，独立文件再分发限制待确认（7 项）

以下 7 个文件均可对应到 Pixabay 具体素材页，适用 [Pixabay Content License](https://pixabay.com/service/license-summary/)（免费使用、复制、修改，无需署名；但**禁止以独立素材形式销售或分发**）：

> "You cannot sell or distribute Content (either in digital or physical form) on a Standalone basis. Standalone means where no creative effort has been applied to the Content and it remains in substantially the same form as it exists on our website."
> 完整条款见 [Pixabay Content License / Terms](https://pixabay.com/service/terms/)。

| 本地文件 | Pixabay 素材页 | 实际作者 | 发布日期 |
|---|---|---|---|
| `sfx/cash-register-kaching-sound-effect-125042.mp3` | [Cash Register (Kaching) – 125042](https://pixabay.com/sound-effects/cash-register-kaching-sound-effect-125042/) | Modestas123123 | 2022-11-05 |
| `sfx/freesound_community-dj-airhorn-sound-39405.mp3` | [DJ airhorn sound – 39405](https://pixabay.com/sound-effects/dj-airhorn-sound-39405/) | pfranzen (Freesound) | 2022-06-09 |
| `sfx/freesound_community-rolling-dice-2-102706.mp3` | [Rolling dice 2 – 102706](https://pixabay.com/sound-effects/rolling-dice-2-102706/) | nettimato (Freesound) | 2022-09-05 |
| `sfx/mfcc-party-celebration-event-620910.mp3` | [Party Celebration Event – 620910](https://pixabay.com/sound-effects/party-celebration-event-620910/) | MFCC | 2026-10-19 |
| `sfx/oxidvideos-placing-poker-chips-522515.mp3` | [Placing poker chips – 522515](https://pixabay.com/sound-effects/placing-poker-chips-522515/) | OxidVideos | 2026-04-21 |
| `sfx/oxidvideos-shuffling-deck-of-cards-522518.mp3` | [Shuffling Deck of Cards – 522518](https://pixabay.com/sound-effects/shuffling-deck-of-cards-522518/) | OxidVideos | 2026-04-21 |
| `sfx/oxidvideos-taking-playing-card-3-522513.mp3` | [Taking playing card 3 – 522513](https://pixabay.com/sound-effects/taking-playing-card-3-522513/) | OxidVideos | 2026-04-21 |

**状态：独立文件再分发限制待确认。** 这些 MP3 当前以原始单文件形式直接放在公开仓库的 `sfx/` 目录，由游戏页面单独加载；仅凭页面 "Free for use" 不能推定允许作为独立文件随源码再分发。正式公开分发前须核实该使用方式是否符合 Pixabay 条款，或替换为明确允许随软件再分发（如 CC0）的音效、或取得相应授权。

### 3.2 来源与许可仍未确认（3 项）

| 本地文件 | 现有线索 |
|---|---|
| `sfx/spin.mp3` | ID3 标注 2020、Copyright 2020，描述为 "Video game slots - progressive slots and classic fruit machine slot game - symbol accent - bright melodic clang - with short descending cinematic drop"；该描述与商业音效库 SoundSnap 目录条目一致，未发现可自由再分发授权记录 |
| `sfx/win.mp3` | 无 ID3 许可/作者声明 |
| `sfx/free.mp3` | 无 ID3 许可/作者声明 |

**状态：授权未确认。** 不得默认可自由再分发。优先查找原始来源与下载时的授权凭证；确实无法确认时，替换为项目自制或明确允许随软件再分发的音效。

## 4. 图片资源来源清单

| 资源 | 来源 / 授权 | 状态 |
|---|---|---|
| `assets/cards/*.webp`（56 张：52 点数 + 2 王牌 + 2 牌背） | 源自 [`AustinGabriel/Public-Domain-and-CC0-Playing-Cards`](https://github.com/AustinGabriel/Public-Domain-and-CC0-Playing-Cards)（**CC0-1.0**），经缩放至 330 px 宽、WebP q86 转换；处理记录见 [`docs/DERIVED_RANDOM_HTML_GAME_GUIDE.md`](docs/DERIVED_RANDOM_HTML_GAME_GUIDE.md) §7 | **已核实**：CC0-1.0 允许使用、修改与再分发；原始 PNG 未入库 |
| `assets/hand-ranks.jpg` | 德州扑克牌型等级图示，引入提交 `b7cd056` 未记录来源/作者/许可，文件内无许可声明 | **来源未记录、待核实**：需确认是否自制或改编第三方图片；若无法确认，应替换为自制图示或已授权素材 |
| `assets/ui.css` | 项目自研样式表 | 项目自有（Apache-2.0） |

## 5. 分发约定

1. 再分发或修改时**不得删除**上述许可证文件、原文件头版权声明与 SPDX 标记。
2. 根目录 Apache-2.0（[`LICENSE`](LICENSE)）仅覆盖本项目自研代码、脚本与文档，不自动覆盖第三方组件与素材。
3. BSD-3-Clause 要求源代码分发保留版权声明、条件与免责声明，且未经 ST 书面许可不得使用其名称背书或推广衍生产品；Apache-2.0 要求保留版权/专利/归属声明，并对修改过的文件标注变更。
4. 第 3 节音效与 `assets/hand-ranks.jpg` 属于公开分发前须收尾的授权事项；`THIRD_PARTY_NOTICES.md` 仅作记录，不能替代许可证授权。
