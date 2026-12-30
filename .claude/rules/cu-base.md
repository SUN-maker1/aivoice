---
paths:
  - "server/src/lib/tools/computerUse.ts"
  - "server/src/lib/tools/cu*.ts"
  - "server/src/lib/agent/cuThinkRoute.ts"
  - "desktop/src/components/PanelComputer.vue"
  - "desktop/src/lib/cu*.ts"
---

# Computer Use 通用底座与安全线细则

> 开发 CU 桌面操控、感知/UIA、输入、人工闸门、batch 护栏、VFS、IM 技能前必须完整遵守；运行期 CU 入口只认显式 cu_mode:true。
> 本文件为 .claude/rules 按需规则：只在工具读/写/搜索命中 frontmatter paths 的路径时自动注入（附在工具结果尾部，不进 system 前缀）。规则与根 AGENTS.md 全局红线同等遵守，冲突时以根红线与代码最新实现为准。

- **显式入口隔离（最高优先级）**：普通聊天绝不按关键词正则自动进 CU。`chat.ts` 唯一入口是 `cuRequested = body.cu_mode === true && process.platform === 'win32' && !body._plan_active`（`cuTurnActive`、纪律注入、CU 降档、SSE `cu` start 只认它）。桌面仅 Skydive 文字路径传 `cuMode:true`；`/api/cu/voice` 独立。普通对话保留精简 `CORE_CU_SCHEMA` 稳前缀，但误发 `cu_desktop` 时 `executeCall` 本地返回 `ok:false quiet:true` 拒绝执行。CU 测试/E2E 请求体必须显式传 `cu_mode:true`。

- **daemon 与输入安全**：`computerUse.ts` + `computer-use.ps1`（stdin/stdout UTF-8，感知抽象 `cuPerception.ts`），多屏用 `VirtualScreen`（含负坐标），窗口矩形取 `DWMWA_EXTENDED_FRAME_BOUNDS`。模型图走 `model_only` 内存 JPEG（面板预览 `preview_only=true` 不污染模型原点）。**写操作异常/超时绝不自动 `spawnSync` 重放**（防双击/重发；`cuSingleCall` 异步 spawn 仅只读兜底）。取消粒度为工具步边界。

- **UIA + 视觉两层（闭环原则：感知自适应、消歧复用、事务校验、人类交还、模型档位隔离）**：UIA 走隔离 RunspacePool（超时取消自愈重建，返回 `items`/`table_id`/`uia_slow` 且 `uia_slow` 不算自绘）。支持 `Invoke`/`Select`/`ValuePattern` 优先后台直控；自绘（UIA <3 或 `uia_useful≤15` 空壳，或等中文而全窗中文 <5 字）附干净图走视觉。`click(target)` UIA 未命中转视觉（搜当前前台而非旧 `lastTreeHwnd`，未中抛错绝不回退 `(0,0)`）；`#N`/`eN`（`LastElementMeta`）与 SoM `s1..s20` 分存，`Resolve-Element` 一次实时校验+执行（失败抛 `stale_target` 附新表）。`vision_click` 默认单次定位+单击（`precise` 默认 false 不自动重点，`retry_on_miss:true` 才重重点；`look` 默认 `precise:true`）。非自由模式 `until` 首轮不跳决策、无变化先补图、同条件未满足 ≥2 次熔断、`<2%` 小变化不跳过。

- **应用匹配与实例复用**：`cuAppRegistry.ts`（24h 缓存）；`scoreAppMatch` 仅 ≥80 分改写目标，否则 `findAmbiguousApps` 交候选（绝不把「QQ」开成「QQ邮箱」）。`focus_app` 的 `target` 是软件名（窗口标题用 `window(op='focus', match=...)`），弱匹配词长 ≥4 且唯一窗口时 `pickUniqueFocusWindow` 直接聚焦附 JPEG；`focus_app(skip_tree)` 直附 JPEG，失败附 `focusHint`。**进程在跑（含托盘）绝不重复 `Start-Process`**（托盘用热键唤起，`new_instance=true` 才新开）；仅 `IsIconic` 才 `SW_RESTORE`；排除宿主窗口；旧句柄失效按 PID 重定位。`wait_for`/`probeTarget` 默认探当前前台窗口（`scope:'window'`）而非 `lastTreeHwnd`。

- **定位与输入**：大而清晰列表项直按图坐标点最快，`click(target)` 作小密字兜底（自由模式先跑 650ms 有界 UIA，已知自绘 hwnd 跳过；含 target/fallback 的 batch 走 Node 编排）。`cuVisionLocate` 返回 0~1000 归一化坐标 `/1000×宽高` 换算，用原生高分辨率图粗定位一次未中再放大；物理坐标下发必须 `relative:false`。`type` 默认 `SendInput` Unicode（`human_type` 用 `SendUnicodeChar`），支持 `clear:true` 与 `enter:true`（原子输入+回车）。剪贴板写入重试+回读校验，失败 `throw` 绝不谎报。`key`/`clipboard` 的 `files` 写 `FileDrop`（先验路径，`key` 备份恢复剪贴板）；发文件用 `key(ctrl+v, files)`+`key(enter)` 或文件对话框输路径，严禁 `drag` 拖桌面图标。`selectCuTargetItem` 单字符精确同名，零命中再试 `CU_TARGET_ALIASES`。

- **PS5.1 与 batch 铁律**：`[ordered]@{}` 必须 `.Add($k,$v)` 禁 `$o[$k]=...`；batch `detail` 用 `ConvertTo-JsonSafe`；内层 `observe=false` 且观察包 try/catch；`click` 缺 `x/y` 直接 throw。`CuStreamBatchRunner` 按原始下标 `entries` 对齐（`count` 为真实执行数，0 交回常规整批），防混入非白名单步骤后重跑已执行步骤。

- **画面变化与真值**：`Invoke-CUAction` 用**动作前**基线 `$preBaseBytes` 对比 `changed`（`CuImg.DiffShareAt`），写后 `after_fg_title/fg_changed/after_is_dialog` 写入 `window_line`/`for_model`。`observe:false` 如实写未比对；无变化纠偏附「目标已达成可忽略」。`cuLedger.ts` 记持续账本（切窗清旧错、版本变作废）。

- **真人接管（`CuWatch`）**：AI 注入带魔数忽略 `INJECTED`/`OUR_TAG` 与宿主窗口键鼠（`IsHostPoint`），位移 300ms 累计 >60px 才判；`Set-AiCursor` 忽略自移。`beginComputerUseTurn` 每新回合只调一次清冷却（步间绝不 `acknowledge`/`reset`）。`human_takeover` 立即让权（2.5s 冷却），标准循环用 `cuTakeoverStopText` 本地收口（`turnStatus='stopped'` 零额外 LLM），回「继续」续跑；动作前 `Assert-WindowFocus` 守卫。

- **人工闸门与 `cu_free_mode`**：非自由模式强人工闸门（扫码/密码/短信/手机确认，「自动登录」不算）非 persistent 交人、persistent 本地零 LLM 守候（`wait_event`+`gate_state` 探测，预览静默 `cuGateQuiet`，解除后 `resumeAfterHumanGate`）；正文宣告等待且首轮无工具时本地 `watch` 盯屏唤醒。**`cu_free_mode` 关闭闸门词表快路径/自动守候/`humanGateNotice`/`CU_MODE_DIRECTIVE`**（确认卡/接管/防重/急停保留），过滤 `wechat_send`/`send_message`/`until`/`wait_for`/`assert_text`/`tree`（`runOneTool` 兜底拒），`payload.tools` 仅 `cu_desktop` 并跳过 MCP，本地拒 `tree`；只注入 `CU_FREE_SKYDIVE_HINT`，关 `checkCuEarlyDone`/`cuOutcomeGate` hold；模型图每轮 ≤2、历史图留最新 1、`timelineExtras` 空、工具结果 `freeCuToolResultText`（≤900 字）只附账本；写操作无图自动补帧，连续第 2 次 `wait` 提醒，跳过 `stale_display_input` 预拦截。`wait_for`/`until` 支持 `quiet` 静默参数。

- **防打转与提前执行**：自由模式看 `roundCuProgress`（`observe_changed`/`fg_changed`/`verified`/窗口行变化/成功写步骤，换坐标与看屏不算），`min(stallRounds,4)` 轮无推进 `tool_limit` 收尾。`CuLoopBreaker`（挂 `runCuToolWithFence`）按坐标桶重复点击+周期振荡拦截并真发 `status:"tool_loop"`（不执行点击），fatal 本地停。新回合明确「发送 X」同文也当新任务（`explicitSendReminder`）。`cuStreamSingleRunner`/`CuStreamBatchRunner` 仅 CU 且免确认时挂（步骤走 `runCuToolWithFence`）；`tryCuInstantCommand`（截图/滚轮/回车/Esc）仅 CU 暖上下文。非自由模式 `checkCuEarlyDone` 450ms 竞速、`verified:true` 可免模型收尾；写步骤暂存宏供 `macro_save/run`。

- **batch 段护栏与胶片**：`checkCuSegmentWindowChange` 检测前台 hwnd 变或 `#32770` 弹窗即截停剩余坐标步骤（`segment_paused:true` 提示已成功步骤严禁重做；`baselineHwnd` 独立比较绝不写进 `args.hwnd`；自由模式 batch 走 Node `executeCuBatchSteps`）。`steps[].expect` 核对窗口标题（不符 `expect_mismatch` 暂停）；batch 内 `wait_for` 自绘未命中走 `pause_visual`/`visual_checkpoint` 正常暂停。`cuFilmstrip.ts` 拼中间帧（最多 2 张）放 `model_images[0]`、干净最新原图放最后，严禁按拼图估坐标。

- **VFS、帧栅栏与成果核验**：`cuVfs.ts` 沙箱 `vfs`（拒 `..`/绝对路径，`global/memory.md` 跨会话），`journal.log` 代码追加且**模型只读**，`buildStateSnapshot` 供交接；只读 `find_file` 限时查真实路径不编造（已入 RT 工具与感知类）。`cuFrameFence.ts` 按 hwnd/矩形（不看像素 diff）经 `fg_info`（`noSpawn:true` fail-open）校验代际，失配返回 `stale_display_input` 附新图不算链路失败。`cuOutcomeGate.ts`：`key(files)` 如实写未核验接收，batch `verified` 只看最后一个成功写步骤；`runOutcomeEvidenceCheck` 只认最新消息区已发气泡，只明确判 `no` 才改写（禁发只警告绝不逼发，故障 fail-open），非 RT 无 `verified` 声称成功用主模型最多拦 2 次（`commentary` 撤回假文案），RT 传 `_strictOutcome:true`，`cuVoiceLive` `finish` 同核验。

- **IM 技能与辅助模型**：`cuSkills.ts`（非自由模式）自绘走 `executeVisualChatSend`（窄条 `verifySession` 1:1 先查已在目标会话，列表左 40%、搜索框上 35%/左 40%、输入框 `y≥50%` 护栏，`type(clear:true,enter:true)`，压预览复用观察帧）；`wechat_send` 复核不到返回 `verified:false` 严禁重发（30s 防重 `allow_duplicate` 放行）；锚点落盘 `cu_anchors.json`。`vision_model`/`cu_aux_model` 设置页防抖单键自动保存（`fill` 时抑制）；`pickCuDecideModel`/`pickLocateModel` 候选 `[cu_aux_model, vision_model(滤 realtime), 非 realtime 主模型]`+同运营商 VL 兜底；`cuDecide` 显式传 `model`、`temperature:0`、强制 JSON，429/超时/5xx 不盲重（RPM 满 `rate_limited`），400 只摘 `response_format` 保留关思考，不可关思考定位预算 ≥512，拒图回退真视觉模型。`cuLatency.ts` 异步批量写 `cu_latency.jsonl`（含 `queue_ms`/`takeover_kind`），`GET /api/cu/latency` 汇总。
