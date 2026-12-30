---
paths:
  - "server/src/llm.ts"
  - "server/src/failover.ts"
  - "server/src/config.ts"
  - "server/src/lib/llm/**"
  - "server/src/routes/**"
  - "server/src/chat.ts"
---

# LLM 协议、思考下发、流式重试与计费细则

> 改后端 LLM 接入、运营商配置、思考参数、流式重试、failover 或计费前必须完整遵守以下规则。
> 本文件为 .claude/rules 按需规则：只在工具读/写/搜索命中 frontmatter paths 的路径时自动注入（附在工具结果尾部，不进 system 前缀）。规则与根 AGENTS.md 全局红线同等遵守，冲突时以根红线与代码最新实现为准。

- **双协议**：`providers[].protocol` 支持 `'openai'`（默认）与 `'anthropic'`（`/v1/messages`），双端运营商表单可选。URL/Header 统一走 `config.ts` 的 `chatCompletionsUrl`/`modelsUrlFor`/`llmHeaders`/`providerProtocol`，请求/响应与 SSE 转换在 `lib/llm/transport.ts`（角色严格交替、`cache_control`、`__replaceArgs`）。主对话、`llmOnce`/`llmOnceDetailed`、`generateSummary`、`runSubAgent`、测速、`/models` 全走双协议。`apiRoot`/`anthropicApiRoot` 均拒 `wss://` 并剥 `/chat/completions` 等后缀；UA `AIVoice/1.2`；Anthropic `llmOnce` 不打 `cache_control`。`llmOnceDetailed` 思考参数 400 自适配≤3 次（每次报 onUsage），额度错误不重试；`saveConfig` 临时文件 renameSync 原子替换，`loadConfig` 缓存按 `configPath` 隔离。

- **模型归属**：`providerForModel` 在 `active.provider + active.model` 下只认 `active.provider`（`resolveThinking`/`modelCanSee` 同），不借别家同名模型。手动模型记 `manual_models` 不被 `/models` 冲掉；`/model_meta` 手填 `caps` 标 `caps_source:'manual'`（`caps:null` 恢复自动）。`capsSave`/`capsClear` 必须重读最新 `config.json` 只改 `model_caps`，禁止旧快照整份覆盖。切运营商时 `normalizeConfig` 替换或清空 `vision_model`/`cu_aux_model`（asr/tts 仍回落）。RPM 按 `${pid}|${model}` 分窗。`failover` 候选直读 `model_meta` 预排序（禁 O(N²)），`pickFailoverModel` 用 `isNonChatFailoverModel` 过滤 `:batch`/`:tee`/绘图/TTS/ASR/realtime/音乐等非同步对话模型。

- **思考强度下发（`lib/llm/thinkingWire.ts`）**：把档位编码为 `reasoning_effort` / `thinking(+budget)` / `enable_thinking(+budget)`（DeepSeek `off` 为 `reasoning_effort:'none'`），保证 `max_tokens` 高于 `thinking_budget`（OpenAI 推理模型用 `max_completion_tokens` 去非 1 温度）；effort 风格（deepseek/gpt 等）high/xhigh 在主对话里也按档给输出下限（28672/49152，DeepSeek high 实测思考可达 2 万+ tokens；工作区非 CU 编程轮未显式传参基础下限 32768、不受全局 `cfg.max_tokens` 压低；所有显式 `body.max_tokens` 不强抬；上游上限更低时 400 自适配并记入 `LEARNED_MAX_TOKENS` 按 运营商|模型 缓存，后续轮次不再重复撞 400）。思考硬闸按档位（仅防失控保险丝，不再把 DeepSeek 常态思考掐掉重烧）：off/low/medium 4.8 万字符、high 8 万、xhigh 16 万、persistent 无限（`body.reasoning_hard_cap` 可覆盖）；非 off 档空正文且 `finish_reason=length` 时先保持原档抬 `max_tokens` 续答一次（同档抬预算不暗降档），仍空或思考硬闸触发一律用一次性 `off`（`reasoning_effort:'none'`）兜底（DeepSeek low/medium 实测仍思考上万字、不能当保底档），重试提示合入末尾已有 user 消息避免连续相邻 user 破坏角色交替。非 deepseek effort 模型 xhigh/persistent 映射 high 时标 `clamped` 并发 `thinking_adapted` 提示，不静默降级。400/422 仅命中 `isThinkingParamError` 最多重试 3 种编码，成功写入 `model_meta[model].thinking_wire`（`levelParams`/`levelClamped`/`levelApplied`/`levelNotes` 逐档位合并，只动 `thinking_wire`）。不支持关思考的模型落最低合法档并发 SSE `thinking_adapted`（toast + `live.note`），主档不变。K3 裸 ID `off`→最低 `low` 标 `clamped`。

- **400 与流式**：SSE EOF 无 `finish_reason` 且正文/工具全空或无 `[DONE]` 半截断开判 `stream_eof_no_finish` 原地重试一次（有 `[DONE]` 不误判，重试前 `turn_reset`）；`handleFailure` 中思考自适配、max_tokens 键转换、stream_options 与收尾轮 tool_choice 自适配排在 `isToolsUnsupportedError`（不含裸 unsupported 与 tool_choice 报错）与温度/缓存剥离前；`model_caps.tools=false` 只在明确工具报错写。`body.max_tokens` 优先不强抬；`isContextWindowError` 不用裸 `maximum` 误判。支持 CRLF SSE、非 SSE JSON 回退、SSE 内嵌 `error` 报错。

- **重试与记账**：断流重试、思考降档、空正文续答、伪工具、Completion gate、CU 防早停重试前发 SSE `turn_reset`（双端清 `full/heldText/speakBuf` 置 `resetPending`）。每次真实 HTTP 尝试（含失败/取消）都入账；无 `usage` 估算补账标 `usage.estimated`；`usage_log` 按 `model/provider` 分桶计价（部分未定价标 `cost_partial_unpriced`），核验/定位经 `lib/llm/auxUsageLog.ts` 补记。`UPSTREAM_TIMEOUT` 是流期间总截止（非 CU 工作区编程默认放宽到 15 分钟让深思考想完，其余非 persistent 5 分钟，`body/cfg.upstream_timeout_ms` 可覆盖；死连接仍由 60s 流空闲超时抓）；计数含 `tool_calls`；`llmOnce` 用 `onError` 防串扰。**「没额度就停止」**：遇 402 或 `isQuotaExhausted` 立即终态停止，不重试也不 failover/备选模型换 Key（`ws_agents`/`ws_workflow`/`cuDecide`/双模 S1/S2 同样额度即停熔断队列；双模 S1 解析 SSE 内嵌 `ev.error` 不吞成空输出）；`model_locked` 为真时默认不 failover 换模型/换家（原地重试耗尽报错；可选 `same_model_failover:true`（body 或 cfg/routing）仅在同名模型（大小写归一）的健康运营商渠道间容错切换，绝不换模型名，默认 false），未锁定 failover 后重算 `ctxTokens`/`usable` 并超预算整组收缩。`POST /api/config` 支持显式 `routing.model_locked` 布尔解锁。退避与 RPM 排队可被停止中断。

- **计价与摘要**：`estimateCost` 传 `provKey` 优先查 `provider_prices`（`/api/billing/prices` 传 `provider`）再回落 `prices`；缓存写入按 1.25 倍计。摘要记账用实际 `target.model`，`generateSummary` 走 `llmOnceDetailed` 多编码重试并累加用量，`digestLite` 保要点。

- **运营商预设跨机一致（临时措施，用户后续可能取消）**：`server/src/data/providers-preset.json` 入库保存运营商/模型/active/model_caps 快照，**严禁写入 `api_key` 等明文密钥**；`lib/llm/providerPreset.ts` `applyProvidersPreset` 按 `id→name→base_url` 匹配本地旧项保留其非掩码 `api_key`（WorkBuddy 本地 relay Key 本地生成、`base_url` 用当前 `workbuddyRelayBaseUrl()`），对齐 provider 列表并在重启时校正。仅生产入口（`cli.ts`、`electron/main.cjs`）给 `startServer` 传 `applyProviderPreset:true` 才执行（在 `setBoundPort` 之后），测试默认关闭；可用环境变量 `AIVOICE_DISABLE_PROVIDER_PRESET=1` 临时关闭。取消时删 `applyProviderPreset` 传参、`providerPreset.ts` 与 preset JSON 即可。
- **WorkBuddy AI 免费额度运营商（`workbuddy:'ai'`）**：`chatCompletionsUrl`/`modelsUrlFor` 按绑定端口动态指向本机 `/wb-relay/v1`（不走 `/api/` 全局口令，改校验 provider 本地随机 `api_key`）；`lib/llm/workbuddyRelay.ts` 本地 AES-256-GCM 解密 `~/.workbuddy-ai/auth/workbuddy-desktop-ai.info`，protectorKey 缓存于 `dataDir/workbuddy_relay_secret.json`，首次或轮换用 `process._debugProcess`+inspector 读原生 `loggerGet()` 后仅在本次自行开启时用 `process.getBuiltinModule('inspector').close()` 关闭 9229。上游固定 `https://www.workbuddy.ai/v2/chat/completions` 且强制 `stream:true` + 首条 system + `reasoning_effort`，清洗空 `function_call`/`tool_calls`/`finish_reason:''`，非流式请求聚合为 `chat.completion`。**绝不吞错伪造 `[DONE]`**：非 SSE 响应（合法 `chat.completion` 除外）与 `{code:非0,msg}` 错误包一律转显式 `error` 或 HTTP 502，纯空流发 `upstream_empty_stream` 错误（防上层 `empty_reply` 降档追问诱发假汇报）。双端 `ModelSheet.vue` 一键接入走 `POST /api/workbuddy/enable`（需主口令、不自动切 active、零价目），离线测试 `test-workbuddy-relay.mjs` 已入 `npm test`。
