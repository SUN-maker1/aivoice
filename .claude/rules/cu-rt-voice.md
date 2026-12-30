---
paths:
  - "server/src/lib/tools/cuRealtime.ts"
  - "server/src/lib/tools/cuVoiceLive.ts"
  - "desktop/src/lib/cuVoice.ts"
  - "desktop/src/components/PanelComputer.vue"
---

# RT 实时通道与语音全双工细则

> 改 realtime 通道（cuRealtime）、语音全双工（cuVoiceLive/cuVoice）前必须完整遵守 VAD、快照、轮换与防重铁律。
> 本文件为 .claude/rules 按需规则：只在工具读/写/搜索命中 frontmatter paths 的路径时自动注入（附在工具结果尾部，不进 system 前缀）。规则与根 AGENTS.md 全局红线同等遵守，冲突时以根红线与代码最新实现为准。

- **Manual 快照与协议（`lib/tools/cuRealtime.ts`）**：DashScope（`/api-ws/v1/realtime`）与 OpenAI Realtime（`/v1/realtime`）分开适配，`session.update` 被拒降级字段重发。Manual **禁用后台推帧泵**：`ask` 走 `append 0.1s 静音 → commit → 等 committed → response.create`，每次 `committed` 后 priming 复位（下次发图前重补静音防 `append image before append audio`）。整批工具后只抓一次观察帧（`watch(always_frame=true)`，`holdCuPreview` 压预览泵），帧 meta 在 `response.create` 快照；用 `modalities:['text']`、`temperature:0.1`。

- **状态机与提前执行**：每次 `ask` 独立局部 ctx，按 `call_id` 去重、`response_id` 过滤；超时 `response.cancel`+`terminate()` 置 `desynced` 拒绝同 socket 再问；**任何结束分支先补齐每个 `function_call` 的 `function_call_output` 再 break**。仅推迟同帧第二个纯坐标 click/drag，允许 click+type+key 连跑（键前留 80ms），写失败停剩余写步；`focus_app`/`screenshot` 改前台后旧 hwnd 坐标暂缓。`earlyToolHandler` 名单**固定 `focus_app`/`click`/`scroll`/`vision_click`**（严禁加 `type`/`key` 绕过防重）。

- **轮换、池化与 1006**：DashScope `Turn queue`（容量 8）按工具轮累积，`RT_MAX_VIDEO_TURNS_BEFORE_ROTATE=7` 在轮次边界**先关旧 WS 再建新 WS**，用 `state_snapshot`+刚执行结果+目标+新帧一次 commit 交接（不带跨会话 function_call）。`RT_IDLE_CLOSE_MS` 2min，`convId` 池化 `runWithConvLock` 串行；`rtDownMap` 冷却普通 45s/欠费 10min。未执行步的连接错（1006/超时）最多重试 3 次，欠费/`AllocationQuota`/`FreeTierOnly`/`model_not_allowed`/401/403 绝不盲重；握手被拒后 1006 保留原始原因。握手失败 `emit cu_realtime_fallback` 返回 null，仅主模型非 realtime 且无接管时回落标准循环（主模型是 realtime 时如实告知——realtime 走 `/chat/completions` 只回空壳）。

- **RT 坐标、防重与 `finish`**：只收 0~1000 归一化坐标 `rtNormToScreen` 按当前 `frameMeta` 原点+物理宽高换算，**`cu_rt_calib` 仿射已停用**；`rtCoordNum` 非法返回 `NaN` 拦截绝不 `||0`。默认 `RT_VISION_TOOLS`（去 `ui_tree`/`uia`/`click_text` + `RT_COMPACT_DESC`），坐标转物理后 `relative:false`。`rtSendHistory` 120s 文本防重（仅用户明确「再发一遍」等放行，拦截置 `skipAfterDupBlock`）；`finish` 有 `unsubmittedTyped` 与写失败却报成功拦截。`runFinishEvidenceCheck` 只对未确认 `done`/未核验发送调 `cuDecide`，仅明确 `yes:false` 拦一次，故障 fail-open。RT `runTool` 走 `handleDesktopTool` 确认与接管检测。`chat.ts` RT 分支正文只推一次 `{delta}`（旁白 `commentary`）、工具发标准 `tool` 事件、usage 按 `rtModel` 入账；首问附 `historyBrief`，`snapshot.cuModeUntil`（30min）维持暖上下文。`/api/chat` 直连统一走 `runChatTask`+`taskEventStream`。

- **语音全双工（`cuVoiceLive.ts` + `/api/cu/voice` + `lib/cuVoice.ts`）**：千问 `server_vad`（默认静音 650ms/音色 `Tina` 可配），AudioWorklet 16k PCM 上行。**VAD 铁律**：非 `manual` 下 `continueAfterToolOutputs` 只 `requestResponse` 绝不 commit（报 `buffer too small`）；帧泵只在说话窗口 `appendImage`（否则报 `append image before append audio`），静默期只推 `cu_frame` 不抓屏。`speech_started` 递增 `generation` 作废队列+`response.cancel` barge-in；工具入 `toolChain`（写动作 WS 内联 `cu_confirm`，过帧栅栏与成果核验），补齐 `function_call_output` 后再继续。打字插话原子 `appendUserText+requestResponse` 串入 `toolChain` 回执 `cu_voice_text_ack`，前端收 `ok:true` 才落气泡（转录只由主窗口写库）；模型主动 `screenshot` 用 VL 出 ≤70 字描述作结果（不碰音频缓冲）。`cuVoice.ts`：`resetUi` 清 `pausedTakeover`、`stopCuVoice` 无条件清理关 WS、`resumeCuVoice` 乐观清卡且 WS 断开时走 `POST /api/cu/resume`；切会话/离开面板自动停麦，悬浮窗不受 `PanelComputer.vue` 卸载影响。
