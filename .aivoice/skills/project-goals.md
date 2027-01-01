---
name: project-goals
description: aivoice 的验收标准与得分卡。定义北极星指标、子系统通过门槛、可观测交付合约与零回归闸门，避免「口头宣称完成」。
version: 1
---

# aivoice 项目目标

目标回答「做到什么程度才算合格」。模糊描述会让 Agent 自行猜测；给出可测量、可证伪的门槛，才能让它自己迭代到合格。

## 北极星与非目标

- **北极星**：本地优先、可离线跑全链路的 AI 语音/桌面助手；用户一句话交代任务，Agent 能真实操作电脑并拿出可核验的证据，不越界、不破坏已有功能。
- **本阶段非目标**：不追求无人值守的大规模并行 Agent 舰队、不接云端多租户、不把用户数据同步入库、不为了「全自动」牺牲确认闸门。

## 子系统得分卡（门槛以代码为准）

| 子系统 | 通过门槛 | 评估脚本 |
|---|---|---|
| 后端类型 | `tsc --noEmit` 零错误 | `cd server && npm run typecheck` |
| 后端回归 | 离线测试套件全绿（含 CU/协议/上下文/评测契约） | `cd server && npm test` |
| 真实模型任务 | 20 个任务级 case 通过，发版过 `eval:gate` | `cd server && npm run eval` / `eval:gate` |
| 后端打包 | esbuild 产出 `dist/server.cjs`、`dist/cli.cjs` | `cd server && npm run build` |
| 桌面端 | Vitest + `vue-tsc -b` + vite build 全绿 | `cd desktop && npm test && npm run build` |
| 手机端 | 同上，独立源码 | `cd ios/web && npm test && npm run build` |
| 真机 CU | 操作录屏 + `cuOutcomeGate` 的 `verified=true`，不认模型自述 | `npm run bench:cu`、`eval/cu-bench.mjs`、`.aivoice/skills/verify-aivoice` |
| 成本与延迟 | 技能清单按 `META_BUDGET=6000` 截断，system 前缀不逐轮变动；CU 档位按 `cuThinkRoute.ts` 不越档 | `eval/baseline.mjs`、`usage_log` |

## 可观测交付合约

不允许口头宣称完成。任何「改好了」必须附：

1. 改动文件清单（含新增文件，核对 `git status --short` 的 `??` 项）；
2. 上面得分卡中相关行的**真实命令输出摘要**（通过/失败 + 关键行）；
3. 涉及界面/桌面操作：录屏或最新画面证据，写明 `verified` 状态；
4. 性能/耗时数字：写清单位、次数、范围与限制因素（先过 `benchmark-checklist` 的 7 问）。

## 零回归闸门

- 为优化某一项指标，不得悄悄破坏其他模块；改 prompt/工具/循环后必须跑 `npm run eval`，改 `.ps1` 同步内联 `computer-use.ps1.ts`，改 `.vue` 用 `&&` 串联 build 防测到旧包。
- 新增源码、组件、测试、脚本、资源或新功能必须同步：①纳入 Git 跟踪；②新测试加入对应端 `package.json` 测试链（依赖本机浏览器/鼠标等能力的测试要有 CI 跳过守卫）；③新依赖同步 `.npmrc` 与打包/安装清单；④同步更新 `AGENTS.md` 与相关文档。
- 本机用户数据与备份绝不入库；推送后确认远端 commit 与本地一致并关注 GitHub Actions 结果。

## 自主放行阈值

- **指标校准阶段**：人在回路，每次交付附证据由人核。
- **可放开无人值守的条件**：`verify-aivoice` 的功能地图与证据闸门稳定覆盖核心用户流程、离线测试与 eval 连续全绿、且 `design-principles` 的「必须找人」边界保持硬拦截。达到之前，夜班式任务只允许跑在可逆范围内。
