---
paths:
  - "server/src/lib/tools/cuDualLoop.ts"
  - "server/src/lib/tools/cuDualTools.ts"
  - "server/src/lib/tools/cuLineProtocol.ts"
  - "server/src/lib/tools/cuAppendMemory.ts"
---

# 非实时双模循环（cuDualLoop S1/S2）细则

> 改双模 S1/S2 循环、行协议、共享记忆、smart 核验或现场指导注入前必须完整遵守。
> 本文件为 .claude/rules 按需规则：只在工具读/写/搜索命中 frontmatter paths 的路径时自动注入（附在工具结果尾部，不进 system 前缀）。规则与根 AGENTS.md 全局红线同等遵守，冲突时以根红线与代码最新实现为准。

- **共享记忆**：`useCuDualLoop = cuTurnActive && !rtModel && isCuFreeMode() && !resumeState && modelCanSee && cfg.cu_dual_loop !== false`；默认 `max_steps_per_task=36`（`body.max_rounds` 覆盖），0 动作遇鉴权/配额硬失败 `fallbackRecommended:true` 回落；正文 `delta` 只发一次。S1/S2 共用一份紧凑 `buildCuDualSharedSystemPrompt()`（只写语法/坐标/准星/安全底线/不盲重，**不加场景补丁**）与同一 `CuAppendMemory`（同一 `prompt_cache_key`，严格 `user→assistant` 追加，超 90% 成对驱逐旧轮压成无图摘要到 50%）。S2 的 user 与 assistant JSON 写回 memory（**绝不写 thinking**），下轮 S1 走 `fromReflect`。`dualMemoryPool` 按 `convId::model` 跨任务复用（2h/≤16），结束 `pruneOldImages(3)`。跨会话规则唯一来源是手动 `cu_custom_instructions`；**自动经验卡与 `cuSkillCards.ts` 已删，不得恢复**。

- **固定显示器抓帧**：`captureFrame` 传 `monitor: dualMonitorIdx` 走 `screen model_only` BitBlt（不用 `print_window` 跟随小窗）；`dualMonitorIdx` 初始/重选按 `displays`+`fg_info` 选目标所在非 Skydive 屏，仅 `focus_app` 成功或收到现场指导注入时置 null 重选。`mapCuFramePoint` 按当前帧物理矩形换算 `relative:false`；越界/负坐标/非数字**拒绝不调 `runTool`**（不 clamp 不坍缩 `(0,0)`）。准星仅本段有指针动作且落点在图内按比例画。SSE `cu_dual_start` 只发 `summary` 不发 `goal`。

- **行协议与执行**：官方命令集加 `long_press`/`click_text`/`type_enter`/`file_paste "路径"`（映射 `key(ctrl+v, files)`，`groupable:false`），无 macOS overlay 原语；`type`/`type_enter` 用 `tok.join(' ')`。流式逐行执行不插截图：同屏确定不切窗口可连写 2~5 行（中间不写 `wait`），布局跳转/长按/`groupable:false` 后断队列；每轮结束 `postActionSettleMs`（默认 100ms）后抓帧。失败/`partial`/`fg_changed`/`after_is_dialog`/接管即截停清空剩余队列；`appendAssistant` **只写真实执行/消费过的行**；`mouse_down` 在 `finally` 兜底 `mouse_up`；非 GUI 步清 `recentSignatures`。打字/保存前核对目标窗口标题/标签页（多标签先切对标签）。

- **`smart` 核验与 `done`**：S1 `off` 首 token 超时 8s（只重试同模型）、429 退避 0.5s+抖动（`retry-after` 优先）；解析到 `done` 停队列但继续读到流尾拿 usage（1.5s 兜底取消），缺失用 `estimateCuMessagesTokens`（文本+900/图）。`reflectMode` 默认 `'smart'`（`cfg.cu_dual_reflect_mode`，`'always'` 每次 done 跑 S2）：干净 `done` 不跑 S2，只在非人工闸门 `escalate`、失败、周期重复、`noop`/空停、burst 上限（12）或连续 say（先本地提示续跑 ≤2 次）触发 S2；纯非 GUI 问答跳过。干净 `done` 内 `verifyOutcome` 对 `isPublishOrSendGoal`/`claimsPublishedOrSent` 只核验一次（`hold` 把判据写回 S1 就地补做 ≤2 次、不增 `s2Steps`；禁发 verified 给「仍在草稿未发表」文案；故障 fail-open；S2 `taskCompleted` 也置已核验），**`chat.ts` 出口不再跑第二次核验**。`doneAfterBlindWait`（有动作又有 `wait` 又 `done`）剥掉 `done` 交回 S1 看新图。意图判定文本截掉 `\n\n【用户附加` 之后部分；`isPublishOrSendGoal` 不裸匹配「文件」。

- **S2 工具与兜底**：`slow_max_tool_rounds` 默认 2；`recall_history` 回放文本+最多 2 张 `frames/` 抽样原图；`run_bash`（`cuDualTools.ts`）有危险命令护栏/30s 杀树/6000 字上限，且**禁 `start`/`Start-Process`/`AppActivate`/`WScript.Shell`/`SendKeys`/`rundll32`/`SetForegroundWindow`**（GUI 启停走 GUI 原语）。S2 思考吃空正文或坏 JSON 走关思考 JSON rescue（`max_tokens:512`、hint 合入末尾 user 保持交替，单任务 ≤4 次，失败给干净中文兜底不泄露英文报错）；S2 超时重试 ≤2 次；连续 2 次传输失败或连续 3 次无新 GUI 进展熔断暂停。

- **防空转与现场改向**：非法/未识别命令反馈进下轮 S1 原地重试 ≤2 次（免 S2）；第 1 次纯 `wait` 留 S1 看新图（不算 GUI 动作），连续第 2 次才交 S2；人工闸门 `escalate "需要人工：原因"` 本地直接 `paused`（0 S2）。`drainSteer` 在回合前/队列前/`wait` 中消费现场指导：取消剩余队列、下轮 S1 user 写 `【用户现场指导 · Live user steering】` 并作废 `activePlan` 跳过错时 S2，发 `{status:'injected', text}`。Skydive `routeTip` 只用行协议命令（`open_app`/`click`/`file_paste`/`type`/`press ENTER`）；`opts.cuMode` 且本对话正流式时 `desktop/src/lib/chat.ts` 用 `conv.resumeTasks`+`injectChatMessage` 注入运行中任务（补气泡 `saveStore(true)`），不丢任务。
