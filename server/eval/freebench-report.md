# 免费模型性能测试报告

- 时间：2026-12-18T02:01:20.449Z；链路：本机 8080 → 运营商（RPM 闸门/failover/重试全真）
- 样本：56 次（28 个模型 × 2 场景）；成功 44 / 失败 12

## 场景A：短回答延迟（首字节 = 软件+网络+上游排队+首字）

| 指标 | 数值 |
|---|---|
| 首字节 中位 / p90 | 168ms / 233ms |
| 端到端 中位 / p90 | 4255ms / 8565ms |
| 服务端实测首字(gen前) 最小值≈软件+网络地板 | 9ms |

## 场景B：生成吞吐（数到 80）

| 指标 | 数值 |
|---|---|
| tok/s 中位 / p10 | 69 / 16 |
| 端到端 中位 / p90 | 5228ms / 30033ms |

## 失败分布

- 其他错误：10
- 限流(429)：1
- 超时：1

## 全量明细（按场景A端到端排序）

| 模型 | 服务方 | 场景A首字 | 场景A全程 | 场景B tok/s | 场景B全程 | 限流 | failover | 备注 |
|---|---|---|---|---|---|---|---|---|
| d3-flash | - | 141ms | 412ms | - | 820ms | 0 | 0 | ⚠ 上游返回 400（AMD / d3-flash） 上游返回 400（AMD / d3-flash） |
| d3 | - | 247ms | 543ms | - | 617ms | 0 | 0 | ⚠ 上游返回 400（AMD / d3） 上游返回 400（AMD / d3） |
| Clef | - | 246ms | 659ms | - | 677ms | 0 | 0 | ⚠ 上游返回 400（AMD / Clef） 上游返回 400（AMD / Clef） |
| MiniCPM5-2B | AMD | 187ms | 774ms | 102 | 1998ms | 0 | 0 |  |
| MiniCPM-V-4.7-35B-A3B | AMD | 170ms | 906ms | 77 | 4863ms | 0 | 0 |  |
| scaledown/toolcall:free | - | 23ms | 921ms | - | 521ms | 0 | 0 | ⚠ 上游返回 400（openrouter / scaledown/toolcall:free） 上游返回 400（openrouter / scaledown/toolcall:free） |
| scaledown/toolcall-fast:free | - | 23ms | 1121ms | - | 557ms | 0 | 0 | ⚠ 上游返回 400（openrouter / scaledown/toolcall-fast:free） 上游返回 400（openrouter / scaledown/toolcall-fast:free） |
| Qwen3.8-Flash-Next | AMD | 186ms | 1766ms | 83 | 3616ms | 0 | 0 |  |
| MiniCPM-V-4.7-1B | AMD | 168ms | 2699ms | 60 | 4787ms | 0 | 0 |  |
| liquid/lfm-3-1.7b:free | AMD | 23ms | 2812ms | 102 | 5228ms | 2 | 2 |  |
| nvidia/nemotron-3.5-lightning:free | AMD | 24ms | 3325ms | 69 | 5885ms | 2 | 2 |  |
| ~z-ai/glm-latest:free | AMD | 22ms | 3355ms | 89 | 4464ms | 2 | 2 |  |
| google/gemma-4-31b-it:free | AMD | 9ms | 3364ms | 112 | 4796ms | 2 | 2 |  |
| nvidia/nemotron-3-ultra-550b-a55b:free | AMD | 22ms | 3446ms | 93 | 4827ms | 2 | 2 |  |
| z-ai/glm-5.3:free | AMD | 23ms | 3896ms | 119 | 6829ms | 2 | 2 |  |
| DeepSeek-V4-Flash | AMD | 233ms | 3904ms | 36 | 5031ms | 0 | 0 |  |
| recursive/flint-v1.1:free | AMD | 23ms | 4255ms | 56 | 6161ms | 2 | 2 |  |
| MiMo-V2.6-Flash | AMD | 331ms | 4730ms | 16 | 30033ms | 0 | 0 |  |
| GLM-5.3-Flash | AMD | 229ms | 4769ms | 53 | 5661ms | 0 | 0 |  |
| Gemma-4-31B-IT | AMD | 330ms | 4796ms | 10 | 59882ms | 0 | 0 |  |
| google/gemma-4-26b-a4b-it:free | AMD | 10ms | 6103ms | 69 | 4975ms | 2 | 2 |  |
| Qwen4-35B-A3B | AMD | 191ms | 6316ms | 56 | 4659ms | 0 | 0 |  |
| nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free | AMD | 22ms | 6318ms | 109 | 4471ms | 2 | 2 |  |
| nvidia/nemotron-3.5-super-vl:free | AMD | 21ms | 6328ms | 54 | 6907ms | 2 | 2 |  |
| DeepSeek-V4.1-Flash | AMD | 125ms | 8565ms | 16 | 11237ms | 0 | 0 |  |
| Qwen3.8-27B | AMD | 181ms | 11984ms | - | 150018ms | 0 | 0 | ⚠  超时(150s) |
| Hy4-flash | easydata | 209ms | 45302ms | 11 | 70672ms | 2 | 3 |  |
| ~recursive/flint-latest:free | AMD | 9ms | 62558ms | 43 | 7337ms | 2 | 3 | ⚠ 「~recursive/flint-latest:free」被限流（429，免费/试用档最常见，等几十秒通常恢复） → 网络错误（This operation was aborted） → 模型不存在（可能已下架）（已自动切换 2 次）。 上游故障通常是持续性的，请稍等 1-2 分钟重试，或在「设置 → 模型」手动换一个模型。 首发是限流的话，等几十秒点「重试」通常能恢复。 |