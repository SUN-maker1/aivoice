---
paths:
  - "desktop/src/components/Skydive*.vue"
  - "desktop/src/components/Skydive*.ts"
  - "desktop/src/lib/skydive*.ts"
  - "desktop/src/main.ts"
  - "electron/*.cjs"
  - "electron/electron-builder.yml"
---

# Skydive 悬浮窗与 Electron 壳细则

> 改 Skydive 窗口/悬浮球/快捷条、Electron 窗口参数、内容保护或打包壳配置前必须完整遵守。
> 本文件为 .claude/rules 按需规则：只在工具读/写/搜索命中 frontmatter paths 的路径时自动注入（附在工具结果尾部，不进 system 前缀）。规则与根 AGENTS.md 全局红线同等遵守，冲突时以根红线与代码最新实现为准。

- **窗口外壳**：左下角花图标 `SkydiveIcon.vue`；Electron 走 `openSkydiveWindow` 置顶透明无边框窗（`alwaysOnTop:'screen-saver'`），URL `skydive=1` 在 `main.ts` **静态 import** 挂载 `SkydiveWindow.vue`/`SkydiveWidget.vue`（`inlineCss` 删 `.css` 产物，动态 import 会 404 空挂载），浏览器回退 `SkydiveInlineOverlay.vue`（不动 OS 窗口）。打开最小化主窗口、关闭仅还原由 Skydive 最小化的（`skydiveMinimizedMain`，用户手动还原即清标记）；`setBounds` 与 `getBounds()` 相同则跳过，非控件区 `setIgnoreMouseEvents(true,{forward:true})` 穿透。`startSkydiveFrameGuard` 隐藏 PowerShell（**无 stdin 管道**，句柄毁/`before-quit` 即退）强制 `WS_POPUP` 去标题栏。必须 `setContentProtection(true)` + `WDA_EXCLUDEFROMCAPTURE` 防自捕获；`skydive:blur` 对应 `skydiveBlur`（`submitText` 后立即 `toggleInputCard(false)` 并 blur）。

- **CSS 与交互铁律**：透明窗内卡片/胶囊/提示**禁 `backdrop-filter` 与入场 `filter:blur`**（用 `.96~.97` 填充），长文本 `min-width:0`+省略号（card 固定 410 禁 `vw`）。`.skw-measure` 用 `width:max-content + flex-shrink:0`，`syncBounds` 按上次尺寸去重（大即扩、小延迟 300ms）。原生 `.skw-fold` 常驻槽位（槽位恒 `pointer-events:none`，仅 `.skw-strip` 可交互），只过渡内部样式不触发 `setBounds`；快捷条纯悬停+`inSafeTriangle` 安全走廊（260ms 收起），只放主窗打开/编辑/急停/关闭（关闭在末端 `×`，无重复麦克风、球上无小叉）。独立窗同步最新 `toasts` 到胶囊；文件经 `pathForFile`（`webUtils.getPathForFile`）/`aivoice:pick-files` 取路径；内联模型下拉只存 localStorage `aivoice.skydive.model` 不改主模型；`skydiveBus.ts`（BroadcastChannel）跨窗通信。隔离调试用 `AIVOICE_USER_DATA` 与 `AIVOICE_NO_GLOBAL_HOTKEY=1`。

- **localStorage 快照只存小偏好**：`preload.cjs`/`main.cjs` 的 `desktop-localstorage.json` 快照跳过 `aivoice.convs.v1` 与 `aivoice.sync.rev`/`ts`（以及 >128KB 的键值），只持久化主题/令牌/壳状态等小偏好并原子 tmp+rename 写入（几十 KB <1ms）；新随机端口 origin 启动时由 `App.vue` `await syncToServer()`（`rev=0`）从服务端 SQLite 拉全会话，`localStorage` 里的 `convs.v1` 只是 `sessionSlim` 瘦身缓存。
