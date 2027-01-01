---
name: aivoice-desktop-feature-map
description: aivoice 桌面端从用户视角的功能地图：入口、快捷键、DOM 选择器与可验收证据位置。CU 驱动前先查本表。
version: 1
---

# aivoice 桌面端功能地图

来源：`desktop/src/App.vue`、`desktop/src/lib/hotkeys.ts` 与 `desktop/src/components/`。选择器是 Vue 组件的稳定 class；SoM 编号运行时会变，**用控件树/编号定位，不要把编号写死**。

## 快捷键（来自 `desktop/src/lib/hotkeys.ts` 的 HOTKEYS 单一注册表）

| 按键 | 功能 | 注意 |
|---|---|---|
| `Ctrl K` | 搜索对话与命令（命令面板） | 浮层开着时多数全局键不生效 |
| `Ctrl Shift O` | 新建对话 | 不中止当前生成，后台继续跑 |
| `Ctrl B` | 收起 / 展开侧栏 | `Alt Ctrl B` 同效 |
| `Ctrl Shift E` | 收起 / 展开右面板 | |
| `Ctrl F` | 搜索当前对话；代码阅读器打开时转给查找栏 | |
| `Ctrl Shift G` | 打开改动（代码）面板 | |
| `Ctrl T` | 打开浏览器（预览）面板 | |
| `Ctrl \`` | 打开终端面板 | |
| `Ctrl O` | 展开 / 收起完整过程记录 | |
| `Ctrl ,` | 打开设置 | |
| `Esc` | 关闭当前浮层；确认卡/方案卡视为「拒绝/放弃」 | 按焦点逐层退出 |

## 功能表

| 功能 | 用户视角入口 | 快捷键 | 稳定选择器 | 验收证据 |
|---|---|---|---|---|
| 标题栏与菜单 | 顶栏 | — | `.tb`、`.tb-menus`、`.tb-mbtn`、`.tb-name` | 菜单展开可见，版本信息在 `.about-ver` |
| 侧栏 / 新建对话 | 左侧 | `Ctrl B` / `Ctrl Shift O` | `.sb`、`.sb-nav`、`.sb-nav-item`、`.sb-resizer` | 新对话出现在会话列表，内容区切到 Welcome |
| 命令面板 | 顶栏或任意处 | `Ctrl K` | `.cpal-root`、`.cpal`、`.cpal-item`、输入占位 `搜索对话或命令 · 输入 > 只看命令` | 输入 `>` 只列命令，回车执行后浮层关闭 |
| 输入框与发送 | 底部 | 回车发送 | `.cp-input`（`<textarea>`）、`.cp-send`、`#cpBigEditor`（Ctrl-G 放大编辑） | 发送后气泡出现在消息区，输入框清空 |
| 任务条（计划/Agent/检查点） | 输入框上方 | — | `.task-strip`、`.task-pill`、`.agent-run` | 运行中 `.agent-run` 有 `running` 态，结束后消失 |
| 用户消息 | 消息区 | — | `.msg.user`、`.bubble`、`.skill-ref`、`.file-chip` | 文字/附件/图片在已发送气泡中，`@引用` 技能显示为 `.skill-ref` |
| 助手消息与命令卡 | 消息区 | `Ctrl O` 看完整过程 | `.msg.assistant`、`.meta`、`.sources` | 流式结束后有完整正文与工具明细；命令卡状态为已确认/已拒绝 |
| 右面板多标签 | 右侧 | `Ctrl Shift E` | `.rp`、`.rp-tabs`、`.rp-tab`、`.rp-add`、`.rp-add-pop` | 切到目标标签后内容区显示对应面板（files/code/preview/terminal/computer/git/todo…） |
| 语音对话 | 悬浮球 / 语音入口 | — | `.voice-overlay`（`aria-label` 语音对话）、`.voice-status`、`.orb`、`.voice-action` | 状态文案与波形变化；语音阶段 `ui.phase` 对应 `.state-*` |
| 确认卡 / 选择卡 | 消息区内联 | `Esc` 拒绝 | `ConfirmCard.vue`、`ChoiceCard.vue` | 服务端挂起阻塞卡，必须显式点选或 Esc；未处理前不继续写操作 |
| 设置 / 模型 / 工具 / 知识库 | 侧栏或顶栏菜单 | `Ctrl ,` | `SettingsSheet.vue`、`ModelSheet.vue`、`ToolSheet.vue`、`KbSheet.vue` | 弹层可见且选项可切换；**不修改 `config.json` 中密钥与主权限项** |

## 常见误判（配合 `cuOutcomeGate.ts`）

1. **草稿 ≠ 已发送**：`.cp-input` 里的文字、附件预览、确认弹窗都不算完成，必须在 `.msg.user` 的已发送气泡里看到。
2. **历史气泡 ≠ 本次结果**：只认最新画面、本次会话的新气泡，旧消息和相似文字不算证据。
3. **「工具调用成功」≠「用户目标达成」**：`cuOutcomeGate` 的 `verified=false` 时不得转述模型自述。
4. **浮层遮挡**：`anyOverlay()` 为真时全局快捷键会被拦截，先 `Esc` 收口再操作。
5. **Electron 缓存**：改过 `server.cjs` 或壳代码未完全重启，界面可能是旧包，先重启再验收。
