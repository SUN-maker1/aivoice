---
name: verify-aivoice
description: aivoice 桌面端/服务端的驱动与验证规范。按 Launch/Doctor/Drive/Evidence/Cleanup 五节操作真实应用，只认画面与命令输出证据，不认「已完成」自述。
version: 1
---

# verify-aivoice

给 Agent 一份「怎么真正操作并验收 aivoice」的项目本地手册。**不新增任何运行时逻辑**：只复用现有 `cu_desktop`、`ws_verify`、`cuOutcomeGate.ts`、`cuFilmstrip.ts`，把它们的使用顺序和证据标准固定下来。

先读 `features/aivoice-desktop.md`（功能地图），再按下面五节执行。任何一节失败都如实报告，不跳过、不粉饰。

## 1. Launch（启动）

- 源码桌面端：`电脑端.bat`；快速调试：`桌面调试.bat`（server build + desktop build + `AIVOICE_DATA=<仓库>\ios npm start`）；纯后端：`cd server && npm run dev -- --data <仓库>\ios`（0.0.0.0:8080）。
- Electron 必须 35+（Node 22）；`better-sqlite3@13` 的预编译产物按 Node 22 构建，不要给 Node 20 重编译。
- **改过 `server.cjs` 或壳代码后必须完全重启 Electron 应用**才生效（含 `setContentProtection` 需重开悬浮窗）。
- 工作区数据目录 `<仓库>\ios`（`config.json`/`sessions.db`/`kb.db`/`certs/`）是用户数据，只读观察，绝不提交、绝不覆盖写。

## 2. Doctor（预检）

改动前后各跑一次，结果留作基线/对比：

```bash
cd server && npm run typecheck && npm test
cd desktop && npm test && npm run build
cd ios/web && npm test && npm run build
```

- 改了 prompt / 工具 / 主循环再跑 `cd server && npm run eval`（`eval:gate` 为发版门槛）。
- 涉及 UI 视觉或 CU 流程时跑 `cd server && npm run bench:cu` 或 `eval/cu-bench.mjs`。
- 只写「通过/失败 + 命令输出摘要」，不要凭印象写「应该没问题」。

## 3. Drive（驱动）

- 用 `cu_desktop` 的 `focus_app` 一步聚焦应用并拿控件树；**按 SoM 控件编号 / 控件树定位，不硬编码屏幕坐标**。
- 找功能先查 `features/aivoice-desktop.md` 的入口、快捷键、DOM 选择器；地图对不上时先执行第 5 节维护流程，不要凭猜测乱点。
- 驱动方式按目标选：桌面 UI 用 `cu_desktop` / CDP（`.aivoice/skills/verify-aivoice` 只描述操作，不改工具）；HTTP 接口用 curl 打本地 8080；服务端逻辑用 `server/eval/` 的 fixture 起真模型或离线测试。
- 不碰高危动作：`config.json` 写入、密钥、MCP 配置、Git 破坏性操作、公网发布——除非用户明确批准并按 `isMasterRequest` 规则执行。

## 4. Evidence（证据，最关键）

沿用项目已有的判定机制，不要另造一套：

- `server/src/lib/tools/cuOutcomeGate.ts`：只认**最新真实画面里直接可见的证据**（文件气泡/消息气泡在已发送位置），不认工具「已投递/已按键」自述，不认草稿、附件预览、确认弹窗、历史旧气泡。判定器故障是 fail-open（不卡死用户），但 `verified=false` 必须如实交给调用方，绝不把模型的「已发送」原话当已核验事实转述。
- `server/src/lib/tools/cuFilmstrip.ts`：涉及界面流程时留操作录屏/帧序列。
- `ws_verify`：不确定是否真做完时，用它做零成本确定性预检 + 3 个 skeptic 子代理并行驳斥，返回 achieved / not_achieved / blocked 与具体缺口。
- 交付合约：**没有证据不许说「已完成」**。一条合格证据至少包含：做了什么操作、看到什么画面/命令输出、对应文件或路径、与改动前基线的差异。性能数字先回答「为什么不是两倍、什么在限制它」（见 `benchmark-checklist` 思路）。

## 5. Cleanup（清理与维护）

- 关掉测试打开的浮层/面板，恢复侧栏和右面板状态，清掉 `_verify_data/` 等临时产物（绝不入库），**确认证据文件/录屏仍保留**。
- 若应用 UI 或快捷键变了，同步更新 `features/aivoice-desktop.md`：每个功能派一个只读子代理并行读源码，然后协调者亲自现场驱动一轮逐项核验；只改本技能目录，不改产品代码；发现产品回归就单独报告，不在文档里掩盖。
- 同一类操作错误重复出现两次，按 `AGENTS.md` 的「改代码 → 删错误示例 → 写规则 → 防再犯」顺序处理，优先转成类型/lint/CI 检查，而不是继续堆文字。
