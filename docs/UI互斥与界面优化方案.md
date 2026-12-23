# UI 互斥与界面优化方案（desktop）— 实施完成版

> 2026-12-10 审查 + 落地。参照 Kimi Code / WorkBuddy，把「同时只该开一个」的浮层收进一套互斥体系，并补齐视觉一致性。状态：P0/P1/P2 全部完成，两端构建通过。

## 一句话结论

原本界面里有**三套互不打通**的互斥机制，外加一处确定 bug。现已统一为**单一焦点中枢 `ui.focus`**：任何浮层打开都以它为焦点，其余全局层 + 输入栏胶囊/弹层自动收起；Escape 按焦点逐层退出；z-index 抽成 `--z-*` 变量；确认卡做成 Kimi 三档；手机端同步。

---

## 改造前：三套割裂的互斥体系

| 体系 | 代码位置 | 成员 | 状态 |
|---|---|---|---|
| ① 顶层界面 | `lib/state.ts` SHEET_KEYS watcher | 8 类 Sheet + edit + remote | 完整，但只管这一组 |
| ② 状态条胶囊 | `Composer.vue` `closePills` | 文件变更/计划/Bash/进度/Agent | 完整，但只管这一组 |
| ③ 工具行弹层 | `Composer.vue` `closePops` | 上下文/权限/模型/模式 | 有 bug：权限入口漏关其余三个 |

三套互相不知道对方存在：打开设置时输入栏浮层仍挂在遮罩下；命令面板/搜索/语音/代码阅读器完全不在体系内。

---

## 统一焦点中枢（核心改动）

**`lib/state.ts`**：
- `ui.focus` 记录当前独占焦点的浮层键（`sheet:* / edit / remote / palette / find / voice / codeView / confirm / choice / pill:* / pop:*`）。
- `setFocus(key)` —— 打开入口，设焦点并调 `closeGlobalLayers(key)` 收起其余全局层。
- **统一 watcher**（`flush:'sync'`）监听所有全局浮层的开合状态快照 `globalLayerStates()`，谁新打开就以它为焦点，其余全收。这样**无需改造十几个 `openXxx()`**——直接 `ui.xxx=true` 的老代码也自动纳入。
- `closeTopLayer()` —— Escape 统一出口，按焦点关一层；确认卡/方案卡走 HTTP 拒绝应答释放服务端挂起。

**`Composer.vue`**：9 个输入栏本地 ref（5 胶囊 + 4 工具弹层）打开时调 `setFocus('pill:*'/'pop:*')` 登记；`watch(ui.focus)` 在焦点被全局层占用时收起全部本地浮层。

### 层级与互斥规则

| 层 | 内容 | 规则 |
|---|---|---|
| 阻塞卡 | `pendingConfirm` / `pendingChoice` | 最高优先，到达即独占焦点、收起其余；只能用户拍板关闭 |
| 顶层界面 | 8 类 Sheet + edit + remote | 同组互斥，与其余层跨层互斥 |
| 工具浮层 | palette / find / voice / codeView | 纳入统一 watcher |
| 状态条胶囊 | changes / plan / bash / task / agent | 同组互斥 + 焦点跨层 |
| 工具行弹层 | ctx / perm / model / mode | 抽 `closeToolPops()` 统一，根治漏关 bug |

---

## 已完成的改造清单

| 编号 | 问题 | 落地情况 |
|---|---|---|
| P0-1 | 权限弹层不关其余工具弹层 | ✅ 抽 `closeToolPops(except)`，四个入口统一接入 |
| P0-2 | 确认卡/方案卡与胶囊重叠 | ✅ 到达即 `setFocus('confirm'/'choice')`，Composer watch 收起胶囊 |
| P1-3 | palette/find/voice/codeView 不在体系、Esc 只关两个 | ✅ 统一 watcher 纳入；`closeTopLayer()` 逐层退出 |
| P1-4 | `closeAll()` 漏关 | ✅ 补关 inbox/palette/find/voice + `setFocus('')` 清焦点 |
| P2-5 | z-index 混乱 | ✅ `:root` 定义 `--z-*`（strip/scrim/sheet/voice/find/toast/code/inbox/palette/toolpop/modal/menu/lightbox），全局浮层改用变量，组件内部局部叠层保留原值 |
| P2-6 | 胶囊拥挤 | ✅ `ResizeObserver` 测量，放不下的按 key 收进「更多 ▾」菜单 |
| P2-7 | 确认卡三档 | ✅ 桌面 ConfirmCard + 手机 App.vue 均加「本次都允许」；后端 `_SESSION_APPROVED[conv_id]` 会话级放行，三处写操作工具（write_file/replace/run_command）支持 |
| P2-8 | 手机端未同步 | ✅ 手机端确认卡同步三档（手机端无桌面那套胶囊浮层，P0-2/More 无需同步） |

---

## 关键实现要点

- **会话级放行**：后端 `_SESSION_APPROVED: dict[conv_id, set[tool]]`，`tool_confirm` 收到 `session=true` 时登记；工具执行前用 `_session_approved(conv_id, tool)` 判断跳过确认。内存态，重启应用失效，不改工作区持久化权限；`deny` 规则仍优先，不能被放行绕过。
- **三档按钮语义**：拒绝 / 本次都允许（描边强调）/ 允许（实心主按钮），对齐 Kimi Code 的 `No / Yes for this session / Yes`。
- **Escape 逐层**：焦点在哪层就关哪层；无焦点时按「阻塞卡 → 全局浮层 → Sheet → 远程页」兜底关一层。
- **z-index 分层**：只替换跨组件比较的全局层，局部叠层（1–25）保持原样，避免误伤。

---

## 验证

- 桌面端：`npx vue-tsc -b` ✅，`npx vite build --emptyOutDir false` ✅
- 手机端：`npx vue-tsc -b` ✅，`npx vite build --emptyOutDir false` ✅
- 后端：`python -c "import ast; ast.parse(...)"` ✅
- 注：沙箱下普通 `npm run build` 会被批量删除保护拦在清空 `dist/assets`，非代码问题，用 `--emptyOutDir false` 绕过。
- 生效：后端改动需重启 `电脑端.bat`；桌面 App 若是打包 exe 需重走 `build_exe.py`，源码模式 `python desktop.py` 重启窗口即可。
