# Kimi Code / WorkBuddy 机制迁移对照

> 来源：Kimi Code 官方仓库（MoonshotAI/kimi-code，agent-core-v2）源码级分析 + WorkBuddy/CodeBuddy 官方文档。
> 目标：把成熟 agent 的上下文/循环机制直接搬到 aivoice，而不是继续加补丁。

---

## 调研得到的关键事实（源码级）

| 机制 | Kimi Code 做法 | WorkBuddy/CodeBuddy 做法 |
|---|---|---|
| 循环内核 | 显式 turn/step 相位状态机，纯 actor + 外壳分离 | turn 粒度、事件驱动、后台任务回写 |
| 压缩触发 | `compactionTriggerRatio=0.85` + `reservedContextSize=50000`，`used+reserved>=max` 提前触发 | 接近上限自动压缩 + `/compact <指令>` + `CODEBUDDY.md` 常驻规则 |
| 压缩降级 | `[0.7,0.5,0.35]` 三档收缩 × 最多 3 次；截断/空摘要分类重试 × 最多 5 次 | 未公开；有内存保护开关 |
| 压缩提示词 | `compaction-instruction.md`：五类内容、语言一致、自足性、不确定性诚实 | `CODEBUDDY.md` 可写压缩规则 |
| 恢复指针 | `wire.jsonl` 只读追加 + 行号范围脚注 + 大结果 `output_path` 指针 | 工具输出过大落盘 + 路径指针 |
| 前缀缓存 | 按稳定性三段排序（System→Injection→Messages），改动只在段落末尾追加 | 间接证据：通知不要求回头翻历史 |
| 工具延迟加载 | `select_tools` 元工具，schema 存历史消息；压缩时丢弃需重选 | `ToolSearch`+`DeferExecuteTool` 两个元工具 |
| 死循环 | `max_steps_per_turn` 硬闸；**官方无重复检测，靠 kimi-guard 外挂** | `maxTurns`（子代理） |
| kimi-guard | 重复指纹、ping-pong、无信息增益、编辑churn、Goal anchor（每次压缩后）、Completion gate | — |
| 子代理隔离 | 每 agent 一个 `wire.jsonl` | 每 agent 一个 `agent-{id}.jsonl`，`description` 即全部输入 |

重要发现：**Kimi Code 官方本身没有重复调用检测**，需要 kimi-guard 外挂；实测有"同一工具调用重复 76 次、112 次"的案例。所以"抄 Kimi"必须连 kimi-guard 的信号一起抄。

另一个已知缺陷（issue #4402）：默认压缩触发阈值（0.85×窗口）高于预裁剪预算，导致正常压缩也要删历史头部、破坏前缀缓存。这印证了"预裁剪破坏缓存"的风险，aivoice 里我保留了 `preShrink` 但只在超窗时触发。

---

## 已迁移到 aivoice 的改动

### 1. 压缩策略（main.py）
- 历史预算从"随窗口线性放大"（kimi 256k → 11.7 万 token）改为硬上限 24k + `usable×0.4`，更早的走摘要。
- `sys_overhead` 从写死 6000 改为按实际 22000（工具）/10000（非工具）。
- `_est_tokens` 按字符分档（中文 1.2、其它 0.35），修正中文低估。

### 2. 压缩提示词（main.py `_COMPACT_INSTRUCTION`）
照搬 `compaction-instruction.md` 五类内容：最新意图、生效约束（已决 vs 未决分开）、高保真记录（精确命令/路径/返回值/错误文本）、未知缺口、前进计划；加语言一致、自足性、不确定性诚实。max_tokens 从 400 提到 1200 让高保真记录写得下。

### 3. 压缩降级链（main.py `_summarize_history`）
按 `[1.0, 0.7, 0.5, 0.35]` 收缩历史重试（Kimi 同款），最多 4 轮；空摘要/过短摘要/疑似截断分别识别并重试，不再把烂摘要喂给模型。

### 4. 恢复脚注 + Goal anchor（main.py）
压缩摘要末尾追加：① 原始任务逐字重注入（kimi-guard 的 Goal anchor，压缩是偏离目标高发时刻）；② 告诉模型原文完整保存在本地会话库、需要精确信息时可重新读取，不必重跑昂贵命令。

### 5. 缓存前缀稳定（main.py）
把易变的「前情摘要」从中间 system 消息改成并入 kept 首条正文（历史区本不缓存），不再破坏 System 稳定前缀。这是 kimi 缓存命中率只有 52% 的同类问题。

### 6. 死循环三层（loopguard.py + main.py）
- 预算硬闸：40 轮工具上限（已有）。
- 重复检测：`ToolLoopGuard` 从"仅连续相同"扩展为三层——连续重复 / ping-pong 交替（周期≤3）/ 窗口内高频（20 次窗口）。参数做指纹，不误杀合法批量。
- 无信息增益：`NoGainGuard`（kimi-guard 核心信号）——参数不同但结果字节连续 3 次相同，判定空转并注入换路提示。
- 外部验收：已有的 verify_green 验证闭环（未跑绿强制回炉）。

---

## 仍未迁移 / 部分迁移

| 机制 | 状态 | 说明 |
|---|---|---|
| 显式 turn/step 状态机 | 未做 | 当前是 `while True` + 补丁；重构为 actor 状态机是架构级工程，风险高 |
| `select_tools` 渐进披露 | 部分 | 已有 `ws_tool_search` + 内置/ MCP 延迟加载，但没有"schema 存历史消息 + 压缩后需重选"的耦合 |
| 压缩结果落盘恢复指针（行号级） | **已迁移（2026-12-15）** | 被裁原文按消息一行一条追加进 `compact_archive/<conv>.jsonl`（幂等、增量、20MB 上限）；摘要脚注给行号范围，`ws_recall(index,count)` 按行取回（原 ws_recall 错接 MemorySystem，已纠正对齐 tools.json 描述） |
| Completion gate（声明 vs 本地证据对账） | **已做（2026-12-15）** | `longtask.completionGateCheck`：收尾正文检出「测试/构建通过」声明（否定句免疫）→ 与改动后跑过的验证类别（test/build/check，`verifyCommandKind` 分级）+ 最近退出码对账；缺证据或红验证拦截回炉，最多 2 次防死循环；事件 `completion_gate` |
| 子代理独立 wire 文件与上下文隔离 | **已迁移** | 每个子代理不继承主对话历史（独立 `readState`/`ruleScope`/`body` 作用域），写独立 sidechain wire `<conv>-<sessionId>.jsonl`；主对话只收回精简汇报（≤3000 字预览），`ws_agent` 精简 schema 常驻可直接委派 |

---

## 实测（离线模拟，非真实流量）

- 连续重复 / ping-pong / 窗口高频：全部检出，正常批量 10 次不同参数 0 误伤。
- 无信息增益：连续 3 次相同结果检出，不同结果/极短结果 0 误伤。
- 40 轮工具循环端到端：压缩 + 缓存命中提升后，235 万 → 147 万 token（省 37%）。
- 真实效果须重启后端、跑同一任务对比 `usage_log`。

---

## 必须记住

1. **重启 `电脑端.bat`** 才生效（所有后端改动）。
2. 真实 token/轮数对比看 `ios/sessions.db` 的 `usage_log` 表（`prompt`、`cached`、`rounds`）。
3. 剩余最大成本是"每轮重发系统 22k + 工具 10k + 输出预留 16k = 48k 固定开销"，这是手写循环架构性成本，压缩解决不了，须改增量上下文或减少轮数。
