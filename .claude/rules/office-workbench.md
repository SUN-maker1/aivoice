---
paths:
  - "server/src/lib/office/**"
  - "server/src/routes/office.ts"
  - "server/src/lib/agent/editorContext.ts"
  - "server/src/lib/tools/lspclient.ts"
  - "desktop/src/components/Office*.vue"
  - "desktop/src/components/CodeViewer.vue"
  - "desktop/src/lib/office*.ts"
---

# AI 工作台交付核验与 IDE 编辑器细则

> 改办公室工作台、交付物核验、3D 镜头、工位任务派发或代码阅读器/LSP 前必须遵守。
> 本文件为 .claude/rules 按需规则：只在工具读/写/搜索命中 frontmatter paths 的路径时自动注入（附在工具结果尾部，不进 system 前缀）。规则与根 AGENTS.md 全局红线同等遵守，冲突时以根红线与代码最新实现为准。

- **AI 工作台交付核验与 3D 镜头**：工作 `kind='work'` 任务收尾经 `lib/office/deliverables.ts` `verifyWorkTaskWrites` 落盘核验（汇报声称写入文件但本任务磁盘零写入判 `failed`，禁止假 `done`）；`getTaskResult`/`writeOutbox` 只收任务时间窗内改动或 `t.files` 记录的文件（递归 ≤3 层、排除根目录旧项目 `index.html` 混入）；`resolveDispatch` 写意图正则以 `deliverables.ts` 为准，自动路由写任务不落到无 `files_write` 角色，用户显式指定非只读角色时在单次 payload 补写工具且注入「未调用工具严禁声称写入/测试」边界提示。成果弹窗工作区 HTML 走 `/api/preview` URL iframe（不用 `srcdoc` 断相对模块）。工作台为三视图互斥驾驶舱（`OfficePage.vue`，禁在主视口叠放 `OfficeBoardDrawer`）：顶栏唯一一组导航 `办公室 / 任务进度 / 交付成果`（`topView` 三选一，3D 用 `v-show="topView==='office'"` 保活隐藏使 3D 顶栏不可能与列表重叠，切换主视图关闭悬浮浮层）；`任务进度` 用专用 `OfficeTasksView.vue`（筛选标签+横向防挤压表格行，摘要经 `plainSummaryLine` 去 Markdown `##`/`**`，协同单可就地展开子任务，行内预览/详情/二次确认删除），`交付成果` 用专用 `OfficeDeliverablesView.vue`（`全部/网页/文档/代码` 筛选，纯文本摘要文件卡片，预览走统一成果弹窗）；协同单计划编辑/共享大脑/定时排班只在独立 Teleport 全屏不透明管理弹窗（`of-admin-modal-mask`，z-index 2200，内嵌 `OfficeBoardDrawer`）打开；底部常驻 `OfficeMemberStrip.vue` 成员实时进度带 + 底部唯一老板指挥台输入框（仅 `发给谁` 选择器+`+` 高级选项含协同/广播模式）；详情统一在右侧悬浮抽屉 `OfficeTaskDrawer.vue`（无 input/textarea 与原生 `<select>`，自定义任务下拉带时间/步数与按项二次确认删除+清理已结束、内嵌 preview iframe 带刷新工具栏），团队对话记录为左侧悬浮只读浮层；`OfficeInspector` 不再挂主屏；3D 镜头参数与纯函数在 `lib/officeCamera.ts`（`screenSpacePanning=false` + `clampPivotOnFloor` 地面夹紧、球面补间关阻尼、禁用 `setViewOffset` 偏心投影、安全聚焦机位），测试 `officeCamera.spec.ts`、`test-office-deliverables.mjs` 均已入测试链。

- **IDE 编辑器集成**（桌面 `CodeViewer.vue` + `editorContext.ts`）：阅读/编辑双模式（Ctrl+S 存、Ctrl+K 内联改）、点行号选行（Shift 连选）、右侧大纲/符号/定义/引用/诊断（`lspclient` 优先，无 LSP 降级工程地图索引与词边界文本检索）。内联改写在底栏出 `diffLines` 预览，用户点「接受并保存」才调 `PUT /api/ws/:wsid/file`；文件保存写前 `wsBackup` 备份（可 revert）、`base_mtime` 不一致返 409 `conflict`（`force` 覆盖也先备份）、保留 CRLF。内联模型取 `inline_edit_model || model`（拒绝 realtime），`resolveThinking` 仅写单次 payload，`kind='inline_edit'` 记账，额度错即停、计划模式拦截。`body.editor_context` 仅注本轮尾部；对话外编辑器保存经 `recordEditorFileEdit`/`drainEditorFileEdits` 给随后一轮一次性提醒防覆盖手改。图片文件打开：`PanelFiles.vue` 与 `CodeViewer.vue` 对 `isImageFileName`（png/jpg/jpeg/gif/webp/bmp/ico/avif/svg）直接显示原图（走 `GET /api/ws/:wsid/file/raw`，`wsResolve` realpath 护栏 + MIME 白名单 + ≤32MB + SVG `script-src 'none'`，前端 `wsFileRawUrl` 带 token），不再调文本 `wsFile` 撞 415 二进制错误；面板内支持点击切原始尺寸/适应宽度与全屏灯箱。
