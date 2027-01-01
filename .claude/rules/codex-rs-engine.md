---
paths:
  - "server/src/coreCodex/**"
  - "server/test-codex-bridge.mjs"
---

# Codex Rust 内核接入（Fork 官方 codex-rs）网关与桥接细则

> 改 Codex 引擎开关、Responses 转换网关、官方 app-server 子进程客户端时必须遵守。
> 目标：内核 100% 用原版 Codex Rust 逻辑，TS 侧负责模型协议网关与外围业务适配；现有功能绝不允许因接入 Codex 而损坏。

- **默认 legacy 与显式隔离（最高优先级）**：`engineSwitch.ts` `resolveAgentEngine` 默认返回 `'legacy'`（走现有 `chat.ts`），仅 `body.agent_engine==='codex-rs'` 或 `cfg.agent_engine==='codex-rs'`（或环境变量 `AIVOICE_AGENT_ENGINE='codex-rs'`）显式开启才返回 `'codex-rs'`；`body.agent_engine==='legacy'` 永远强制回旧引擎。`cu_mode:true`、CU 实时语音、语音模式与 checkpoint 恢复轮**一律留在 legacy**，绝不因全局开启 Codex 把 CU 拉进新引擎。未经用户明确灰度，不得把 `agent_engine` 默认值改成 `codex-rs`。
- **Codex 0.180.0 只讲 Responses**：锁定官方 tag `rust-v0.180.0`（commit `cc8ab2ea`）。其 `model-provider-info` 的 `WireApi` 仅含 `Responses`，配 `wire_api="chat"` 直接报错拒绝加载——**必须**让 Codex 的自定义 `model_providers` `base_url` 指向本地网关 `/internal/codex/v1`，`wire_api="responses"`，由 `responsesGateway.ts` 转协议。
- **协议转换桥单一职责与复用**：`responsesBridge.ts` 只做 Responses ⇄ OpenAI Chat Completions 转换；上游 Anthropic `/v1/messages`、WorkBuddy/ZCode/OpenCode 本地中转 URL 与 Header、思考参数 `thinkingWire`、`paramAdapt` 学习偏好（`omitTemperature`/`maxTokensKey`/`omitStreamOptions`/`omitPromptCacheKey`）一律复用 `config.ts`、`llm.ts` 与 `lib/llm/transport.ts`（`buildChatRequestBody`/`openAIToAnthropicBody`/`AnthropicStreamTranslator`/`parseNonStreamChatResponse`），**禁止在 `coreCodex` 里另写一套 Anthropic 转换器**。
- **Codex SSE 解析器事实（来自 `codex-api/src/sse/responses.rs`）**：
  - `response.function_call_arguments.delta` 被 Codex 忽略（unhandled），工具参数只从 `response.output_item.done` 的 `item.arguments` 读取——转换器本地累加完整参数，`done` 一次性给全，`ChatToResponsesTranslator.finish()` 返回时必须包含关闭 item 的 `output_item.done` 事件（曾漏返 `out` 导致工具被吞，已有断言防回归）。
  - `response.reasoning_summary_text.delta` 必须带数字 `summary_index`；`response.output_item.done` 的 `item` 必须能被 `codex_protocol::ResponseItem` 反序列化（`reasoning` 带 `encrypted_content: ""` 与 `summary` 数组）。
  - `response.completed` 的 `response` 必须有 `id`，`usage` 必须含 `input_tokens`、`output_tokens`、`total_tokens`（缺 `id` 会导致 Codex 解析报 Stream error）。
  - 错误语义：额度耗尽/402 必须映射 HTTP 402 + `error.code='insufficient_quota'`（Codex 遇额度即停）；上下文超长（含 413）映射 HTTP 400 + `error.code='context_length_exceeded'`（Codex 据此触发原生 auto-compact）；429 映射 `rate_limit_exceeded`；SSE 内嵌 `error` 对象必须转为失败事件，绝不吞成空正文。
- **内部网关安全红线**：`/internal/codex/v1/*` 不走 `/api/` 口令中间件，因此必须同时校验「socket 真实来源为回环 IP」与「`Authorization: Bearer <internalToken>`」定长一致。`internalToken` 每次服务启动在内存随机生成（`newGatewayInternalToken()`），**绝不写入 `config.json`、绝不进 `publicConfig`、绝不在 `/api/codex/status` 返回原文**（仅返回 sha256 前 12 位指纹）。Codex 侧通过 `CODEX_HOME/config.toml` 的 `env_key` + 进程环境变量拿 token，不把明文 token 写进 `config.toml`。
- **官方协议类型与许可证**：`server/src/coreCodex/protocol/` 为 `codex app-server generate-ts` 生成的官方 ts-rs 类型（849 个纯类型文件，来源与 commit 见同目录 `ORIGIN.json`），许可证副本在 `server/src/coreCodex/LICENSE-CODEX-APACHE2.txt`。**不要手改生成类型**；升级官方 Codex 版本时用同版本 `codex.exe` 重新生成并同步更新 `ORIGIN.json`。所有导入一律 `import type`，保持 esbuild 运行时零体积。
- **子进程与 CODEX_HOME 隔离**：`CodexAppServerClient` 用 `codex.exe app-server --stdio`，`CODEX_HOME` 必须指向 `dataDir` 下独立目录（**绝不用用户本机 `~/.codex`**，避免覆盖用户自己的 Codex 配置或触发其登录态冲突）；stdout 按 UTF-8 流式解码 + `\n` 切分 JSON 行，stderr 必须异步持续消费防管道塞满死锁；`initialize` 后必须发 `initialized` 通知；收到服务端反向请求（`id`+`method` 同时存在）必须回包，无业务处理器时审批类默认 `decline`，绝不能挂起不答。`close()` 先 `stdin.end()` 优雅退出再兜底 `kill()`。
- **二进制与官方包目录布局（打包红线）**：开发期通过 `@openai/codex@0.180.0`（npmmirror 有 `win32-x64` 预编译包）获取官方 `codex.exe`。官方包自包含布局（`codex-package.json`）在 `vendor/<triple>/` 下：`bin/codex.exe`、`bin/codex-code-mode-host.exe`、`codex-resources/`（含 `codex-command-runner.exe`、`codex-windows-sandbox-setup.exe` 等）与 `codex-path/`（含 `rg.exe`）——将来 Electron `extraResources` 打包时**必须整棵 `vendor/<triple>/` 目录原样保留相对布局**，不能只拎一个 `codex.exe` 单文件。
- **本机环境注意事项**：Windows 本机 Defender AMSI 若拦截 `computer-use.ps1`（报 `ScriptContainedMaliciousContent`），CU 真实 PS daemon 无法启动；测试严禁依赖真实截屏（已统一用 `_testHooks.captureCuDualFrame` 注入起始帧）。思考流中 `detectThinkStall` 的「意图句堆叠」检测不得带长度硬杀（长度兜底归 `reasoningCapChars` / `reasoning_capped` 管）。
- **测试与 CI 守卫**：离线测试 `server/test-codex-bridge.mjs` 已入 `npm test` 链（末尾）。A/B/C 层为纯本地 mock（任何机器与 CI 必跑）；D 层真拉起官方 `codex.exe` 跑「对话 + 真实 shell 工具闭环」，在 `process.env.CI` / `GITHUB_ACTIONS` 为真或找不到二进制时必须 `skip` 而非报错，绝不让云端 CI 红。
