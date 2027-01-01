# AGENTS.md — SCODE / aivoice 工程约定

给 AI 助手和开发者看的仓库说明。**本文件只放全局红线**；领域实现细则拆在 `.claude/rules/*.md`（带 `paths:` frontmatter）——工具读/写/搜索命中路径时由系统自动附在工具结果尾部注入（不进 system 前缀，不击穿 prompt cache）。若当前任务属于下表领域但尚未自动注入对应规则，**动手改代码前先 `ws_read_file` 读对应规则文件**。

## 技术栈与目录

- **`server/`** — TypeScript 后端（Hono），**唯一生产后端**。Electron 主进程进程内启动它（`server/dist/server.cjs`）；也可用 `cd server && npm run dev` 独立跑在 8080 端口。源码在 `server/src/`：`index.ts`/`cli.ts`/`chat.ts`/`tools.ts`/`store.ts`/`config.ts`/`llm.ts`/`failover.ts`/`auth.ts`/`db.ts`、`routes/`（HTTP 路由）、`data/tools.json`（工具 schema），`lib/` 按域分 `agent/`、`tools/`、`llm/`、`integrations/`、`common/`。
- **`desktop/`** — 电脑端 Vue3 + Vite 前端，源码只改 `desktop/src/`。**`ios/web/`** — 手机端 Vue3 + Vite 前端，完全独立，源码只改 `ios/web/src/`。
- **`electron/`** — Electron 壳（`main.cjs`/`updater.cjs`/`preload.cjs`）。纯 TS 进程内架构，无 Python 依赖。**Electron 必须用 35+**（Node 22）：`better-sqlite3@13` 预编译产物按 Node 22 构建，Electron 33（Node 20）一打开数据库就段错误，升级 Electron 即可，不要给 Node 20 重编译。
- **`ios/`（根下数据文件）** — 本机用户数据（`config.json`、`sessions.db`、`kb.db`、`certs/`、`ws_backups/`）原位保留；开发启动用 `--data` 指向 `ios/`（安装版用 `AIVOICE_DATA` 或默认 `%APPDATA%\AIVoice`）。
- **`docs/`** — 工程文档。**`说明.txt`** — 用户运行说明。

## 启动与构建

```bash
电脑端.bat        # 源码电脑端（≈ node server/dist/cli.cjs --port 8080 --data <仓库>\ios --desktop-dist desktop/dist --web-dist ios/web/dist --open）
桌面调试.bat      # server build + desktop build + cd electron && AIVOICE_DATA=<仓库>\ios npm start（不打包快速调试）
cd server && npm run dev -- --data D:\work\aivoice\ios   # 纯后端 0.0.0.0:8080（手机局域网直连）
cd server && npm run build        # esbuild → dist/server.cjs（另产 cli.cjs）
cd desktop && npm run build       # vue-tsc -b && vite build
cd ios/web && npm run build       # 手机端
cd server && npm run eval -- --list     # 列评测 case（不花钱）；npm run eval 真模型跑全部
源码环境安装.bat                 # 换电脑源码初始化：便携 Node 22（缺失时自动下载）+ 四端 npm ci + 三端 build
./release.ps1（或 3-发布新版.bat） # 版本号+1 → 门禁 → 构建 server/desktop/ios-web → NSIS → 安全提交推 GitHub main+tag → Gitee 附件核验后更新指针（-DevPack 只本地打包，-Resume 断点续传，-AlsoGitHub 同步 GitHub Release 二进制）
```

## 不可跨越的边界
- **3D 人森角色与工位屏幕**：人类 3D 头模/发型/3D 眼镜/3D 胡子与 Switch 骨骼身体用解包 GLB（`officeMii3D.ts` + `officeMiiAssets.ts`，素材在 `desktop/public/office-mii/` 并自动复制到 `desktop/dist/office-mii/`，两目录均已 gitignore 不入公开库；换机需拷该目录，Electron NSIS 从本地 `desktop/dist` 打包）。部件库只保留**自然人类**款（精选 20 发型 / 12 眼 / 10 眉 / 8 鼻 / 12 嘴；禁豆豆眼/死鱼半阖/猫嘴ω/红心嘟嘴/波浪嘴/遮单眼巨帘/尖刺冠/刺猬刺毛发型），新模型入池前必须正/背面 3D 试装核验且标签与模型一致。五官用 `officeMiiVectorFace.ts` 矢量画在 Mask 画布（`flipY=false`、`px=598.9x+300`、`py=344.82-598.7(y-noseY)`），比例按 FFL rawMask（眼心鼻上 `0.088`、眉再上 `0.10`、嘴鼻下 `0.124`）；虹膜上沿抵睫毛下沿（不留头顶白圈），睫毛沿上眼眶原路径描边，开口嘴描边用独立外轮廓路径不圈舌头；不得回退第三方五官 PNG 或 3D 立体鼻网格。发型/五官序号以 `avVer: 2` 标识新序号，旧存档（无 `avVer`）前后端按 `LEGACY_AVATAR_PART_MAP` 一次性映射（两表必须与 `server/runtime.ts` 同步），预览新序号传参须带 `avVer: 2` 防误迁移。头发与身体用 `MeshLambertMaterial`（低 `envMapIntensity`），不用发丝条纹贴图或无蒙皮 shader。共享模板几何体有 `userData.shared` 不得随角色 dispose。电脑主屏与每工位独立副屏画布由 `officeScreens.ts` 按 `workProfileFor` 岗位职责与阶段绘制，不得恢复全工位共享代码副屏。

1. **用户数据不入库**：`ios/config.json`、`sessions.db`、`kb.db`、`certs/`、`_数据同步/`、`ios/ws_backups/`、`workbuddy_relay_secret.json`、`server/dist/` 均只存本机并已被 `.gitignore` 忽略，绝不提交到公开仓库（GitHub 仓为 PUBLIC）。本地删除只准 `git rm --cached` 保留磁盘文件。

2. **后端只改 TS**：`server/src/` 是唯一后端。桌面/手机同类 UI 改动仍要各改一份（`desktop/src/` 与 `ios/web/src/` 独立）。

3. **renderer 不碰 Electron API**：`desktop/src/` 只走 `electron/preload.cjs` 暴露的白名单。

4. **改代码别留 `.bak`**：临时备份放系统临时目录（`ios/ws_backups/*.bak` 是用户数据，例外）。

5. **测试/验证产物放忽略目录**：`_verify_data/`（含 config/证书，绝不入库）、`_uicheck/`，不新建会被 git 跟踪的测试目录。

6. **Computer Use 档位与模型隔离**：外部主思考档（`off/low/medium/high/xhigh/persistent`）与选定模型是唯一全局设置，**任何代码不得回写 `config.json`、改 `thinkLevel` 主变量或 UI 选中态，CU 绝不自动切换模型**。标准 CU 内部循环只允许在单次请求 payload 上临时选档：简单单步首轮 `off`、`isComplexCuTask` 复杂多步首轮最多 `low`、后续纯 CU 感知/执行/总结轮一律 `off`（混合 `ws_*` 轮回主档），离开 CU 回主档。**用户拍板的唯一例外**：主档为 `off` 且命中 `isComplexCuTask` 时，`resolveCuInitialThinkLevel` 首轮返回 `'low'` 仅写本轮 `payload`，`chat.ts` 用 `initialCuOverride`/`nextEffectiveCuLevel` 保证第 2 轮起恢复 `off`（`COMPLEX_CU_RE` 不含裸「发给/发到微信」，单联系人发消息走简单单步）。即使用户锁定 `persistent`/`xhigh` 也不得让 CU 机械轮全程高档。双模循环固定 S1 单次 payload `off`（`max_tokens:768`）、S2 默认 `low`（默认 `max_tokens:2048`），仅用户显式设 `cu_dual_s2_think:'off'` 或 `body.cu_s2_think:'off'` 时 S2 才 `off`。非 CU 主循环同样不得暗改用户档（含只读工具后的「消化轮」，已取消自动降 low）：纯聊天不降 high/medium，路由默认档只写局部 baseThinkLevel，空正文恢复用一次性 oneShotThinkLevel（仅当次生效），failover 沿用显式档。

7. **新增文件与功能必须同步入库上传**：新增源码模块/组件/测试/脚本/资源或新功能时，不能只改代码不上传新增文件。必须同步补齐：①纳入 Git 跟踪（提交前核对 `git status --short` 的 `??` 项，属于功能的源码/测试/构建产物全部 `git add`；`release.ps1` 已改为 `git add -A` 全量暂存 + 本机数据/备份/`_tmp_*` 正则取消暂存 + `$bad` 安全兜底，不再用写死的 `$stagePaths` 漏掉清单外新文件）；②新测试加入对应端 `package.json` 测试链（CI 跑 `npm test`；依赖本机浏览器/鼠标等桌面能力的测试必须有 CI 或无环境跳过守卫，不能导致云端红）；③新依赖或 peer 冲突同步在包目录提交 `.npmrc`（`server/.npmrc` 已设 `legacy-peer-deps=true` 解决 `unpdf` 与 `@napi-rs/canvas` 的 `npm ci` ERESOLVE，保证 CI 与换机 `npm ci` 可装）及打包/安装清单（`electron-builder.yml`、`setup-source.ps1` 等）；④同步更新本文件与相关文档现行规则，提交信息按功能说明改了什么。本机用户数据与备份（`ios/ws_backups/`、`config.json`、`*.db`、`certs`、`gitee-token.txt`、`_verify_data`、`_uicheck`）绝不入库；推送后确认远端 commit 与本地一致并关注 GitHub Actions 结果。

## 跨域工程铁律（所有改动通用）

- **system 前缀冻结与尾部注入**：system 消息整段会话逐字稳定（代理准则 + 根/常驻指引 + `cfg.system_prompt` + `FMT_RULE`），只放不变内容；计划态、记忆、技能目录、前情摘要、目录概览、工作记忆、节奏卡、按需路径规则等一切随任务/轮次变化的内容，一律走 `appendToTail` 尾部注入或**工具结果尾部附加**，绝不插进 system 或历史中段（否则 prompt cache 整段失效、每轮全价重算）。跨轮持久化 `conv_context` 保留完整工具历史（含 `tool_calls`/`tool` 结果，`repairDanglingToolCalls` 修补，上一轮尾部块不洗掉）。
- **上下文压缩与原文可取回**：压缩/收缩切历史必须按完整工具组边界切分，不得产生孤儿 `tool` 或悬空 `tool_calls`；被裁原文先 `archiveAppend`/`archiveAppendLoop` 落盘并在摘要附 `ws_recall` 行号指针；手动/自动压缩失败时不破坏原历史——**压缩摘要遇额度错误（402 / `isQuotaExhausted`）跨轮与轮内一律立即终止整轮**（「没额度就停止」，不换 Key 重试）。
- **密钥与用户数据安全底线**：`publicConfig` 对非主口令隐藏 `access_token`；导入导出、删运营商、改协议/`base_url`/`api_key`、`github_token`、Hook 写、MCP 配置/直调、`/api/perm-mode`、`/api/shell`、`/api/tunnel/toggle` 及设备令牌破坏性文件/Git 操作必须 `isMasterRequest`；未显式携带口令的本机回环请求（来源 IP 回环 + `Host` 回环 + `Origin` 空或回环 + 非 `Sec-Fetch-Site: cross-site`）自动视同主权限免口令（显式设备令牌保持非主身份）（前端挂载前经 `/api/local-bootstrap` 换取真实 token），预览与语音 WS 仍强制 `tokenOk`；工作区 `wsResolve` 必须过 realpath 防 junction/symlink 逃逸，`ws_read_file` 拦截 `.env`/私钥/凭据文件（`.env.example` 等模板除外），服务端 `dataDir` 的 `config.json`/`*.db`/`certs` 禁止经工作区接口直读写；覆盖写已有文件前先 `wsBackup` 备份。密钥历史见 `docs/密钥泄露处理清单.md`（已入库 key 需本人轮换）。

## 质量门禁

改完必须跑（CI 在 `.github/workflows/check.yml` 跑同一套）：

```bash
cd server && npm run typecheck    # 必跑
cd server && npm test             # 本地离线测试套件（真机鼠标 test-computer-use.mjs 已移除，勿再恢复进默认 test 链）
cd server && npm run eval         # 改 prompt/工具/循环时必跑真模型评测；eval:gate 为发版门槛；eval:baseline 读 usage_log 出基线
cd server && npm run build
cd desktop && npm test && npm run build    # 含 vue-tsc；ios/web 同样 npm test / npm run build
```

- **必须完全重启 Electron 应用**才加载新 `server.cjs` 与壳改动（`setContentProtection` 需重开悬浮窗生效）。
- 改 `.ps1` 必须同步内联 `computer-use.ps1.ts`；改 `.vue` 后构建链用 `&&` 串联，防 `vue-tsc` 报错时测到旧包。
- **前端与测试**：Vitest 独立 `vitest.config.ts`（防 Vite 6 类型污染生产配置）；`messageWindow.ts`（60 条）有纯函数测试。CU/协议离线套件均在 `npm test` 链。密钥历史见 `docs/密钥泄露处理清单.md`（已入库 key 需本人轮换）。

## 文档维护约定（防再次膨胀）

- **根 AGENTS.md 只写全局红线，总量保持在 20 KB（上限 32 KB）以内**：不写日期流水账、实测毫秒/token 对比、断言条数、已被推翻的旧方案；规则变更直接替换旧段落，不并列「优先于下方旧描述」。
- **领域细则优先放 `.claude/rules/<域>.md`**：frontmatter 必须配准确的 `paths`（按需加载，单份正文建议 ≤1.5 万字符）；**无 `paths` 的规则默认常驻 system**，非跨领域红线不得省略 `paths`。每条细则只存一份，根文件只留一行索引，不两边重复维护。
- 详细历史与历次实测查 `docs/AGENTS历史归档-2026-12-25.md` 与 git history；长篇设计文档放 `docs/`。数值常量以 `server/src/chat.ts` 代码为准。

## 按需领域规则索引（`.claude/rules/`）

| 规则文件 | 覆盖范围 | 自动 paths 触发范围 |
|---|---|---|
| `llm-backend.md` | 双协议、模型归属、thinkingWire、400/流式、重试记账、failover、WorkBuddy 中继 | `server/src/{llm,failover,config,chat}.ts`、`lib/llm/**`、`routes/**` |
| `llm-stream-ui.md` | SSE/正文契约、流式 Markdown、编辑行/明细懒挂载、命令排版、分栏拖拽 | `desktop/src/**`、`ios/web/src/**` |
| `agent-loop-context.md` | 成本闸门、persistent 长任务、Kimi wire/压缩、前缀缓存、批次折叠 | `server/src/chat.ts`、`lib/agent/**` |
| `tools-security.md` | /compact 安全、Shell 写治理、Hooks（含 `file_changed` 文件监听）、密钥/预览/浏览器安全、子代理 | `server/src/tools.ts`、`routes/**`、`lib/tools/**`、`lib/integrations/**` |
| `office-workbench.md` | AI 工作台交付核验、三视图 UI、3D 镜头、IDE 编辑器/LSP | `lib/office/**`、`Office*.vue`、`CodeViewer.vue` 等 |
| `cu-base.md` | CU 显式入口隔离、daemon/UIA/输入、接管与人工闸门、防打转、VFS、IM | `lib/tools/computerUse.ts`、`lib/tools/cu*.ts` 等 |
| `cu-dual.md` | 非实时双模 S1/S2、行协议、smart 核验、防空转与现场改向 | `cuDualLoop.ts`、`cuDualTools.ts` 等 |
| `cu-rt-voice.md` | RT realtime Manual 快照/轮换/防重、语音全双工 VAD | `cuRealtime.ts`、`cuVoiceLive.ts`、`cuVoice.ts` |
| `skydive-electron.md` | Skydive 透明窗/CSS 铁律、Electron 窗口与内容保护 | `Skydive*.vue`、`desktop/src/main.ts`、`electron/*.cjs` |
| `codex-rs-engine.md` | Codex Rust 内核接入（Fork 官方 codex-rs）、Responses 网关、app-server JSON-RPC、默认 legacy 隔离 | `server/src/coreCodex/**`、`server/test-codex-bridge.mjs` |
