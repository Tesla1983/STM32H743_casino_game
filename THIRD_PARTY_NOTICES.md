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

## 3. 待核实项：音效素材（授权未确认）

`sfx/` 下 10 个 MP3 为第三方音效素材，文件名与 ID3 信息指向 Freesound 等社区来源，仓库内**未附带逐项许可证文本**：

| 文件 | 来源线索 |
|---|---|
| `sfx/cash-register-kaching-sound-effect-125042.mp3` | 文件名含来源素材 ID `125042` |
| `sfx/freesound_community-dj-airhorn-sound-39405.mp3` | Freesound community，素材 ID `39405` |
| `sfx/freesound_community-rolling-dice-2-102706.mp3` | Freesound community，素材 ID `102706` |
| `sfx/mfcc-party-celebration-event-620910.mp3` | 文件名含来源素材 ID `620910` |
| `sfx/oxidvideos-placing-poker-chips-522515.mp3` | 作者 `oxidvideos`，素材 ID `522515` |
| `sfx/oxidvideos-shuffling-deck-of-cards-522518.mp3` | 作者 `oxidvideos`，素材 ID `522518` |
| `sfx/oxidvideos-taking-playing-card-3-522513.mp3` | 作者 `oxidvideos`，素材 ID `522513` |
| `sfx/spin.mp3` | ID3：2020，Copyright 2020，无明确许可声明 |
| `sfx/win.mp3` | 无许可声明 |
| `sfx/free.mp3` | 无许可声明 |

**状态：授权未确认。** 不得默认这些素材为 CC0 或可自由再分发。正式公开分发源码/二进制前，须按素材 ID 向上游核实具体许可（CC0 / CC-BY / CC-BY-NC 等），按许可要求补齐署名与许可证文本，或在无法确认时替换为已授权素材。

## 4. 分发约定

1. 再分发或修改时**不得删除**上述许可证文件、原文件头版权声明与 SPDX 标记。
2. 根目录 Apache-2.0（[`LICENSE`](LICENSE)）仅覆盖本项目自研代码、脚本与文档，不自动覆盖第三方组件与素材。
3. BSD-3-Clause 要求源代码分发保留版权声明、条件与免责声明，且未经 ST 书面许可不得使用其名称背书或推广衍生产品；Apache-2.0 要求保留版权/专利/归属声明，并对修改过的文件标注变更。
4. 若某组件的再分发许可未确认（如第 3 节素材），应先核实上游许可再决定是否随仓库公开分发；`THIRD_PARTY_NOTICES.md` 仅作记录，不能替代许可证授权。
