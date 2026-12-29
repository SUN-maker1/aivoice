# SCODE / aivoice

电脑与手机联动的 AI 助手（Windows 桌面端 + 浏览器/手机网页端）。纯 **TypeScript + Vue 3 + Electron 35** 架构，进程内运行 Hono 后端，**不依赖 Python**。

## 一、给别的电脑直接装（普通用户，最省事）

不用装 Node、Python 或拉源码，直接从国内发布仓库下载 Windows 安装包：

- 下载页：**https://gitee.com/SUM11123/aimyapp/releases**
- 进入最新版本（tag 如 `v1.2.53`）后：
  1. 优先下载附件 **`AIVoice-Setup-x.y.z.exe`**，双击安装。若附件太大没传整包，下载 **`Download-Full-EXE-x.y.z.bat`** 后双击——它会自动下载 8MB 分卷、合并、校验 SHA512 并启动安装向导。
  2. 列表里的 `vX.Y.Z.zip` / `vX.Y.Z.tar.gz` 是 Gitee 自动附带的**源码压缩包**，普通装机不要下它。
  3. Windows 若弹「已保护你的电脑」，点 **更多信息 → 仍要运行**（安装包未做商业代码签名）。
- 安装后：
  - 数据目录在 `%APPDATA%\AIVoice`（`config.json` 存运营商/API Key，另有会话库、知识库、证书）。
  - 首次打开在「设置」里填模型运营商和 API Key 即可使用；手机与电脑同一 Wi-Fi 时可通过侧栏「手机连接」扫码配对。
  - 已装旧版会启动时自动检查更新，更新包同样走 Gitee 国内源下载并校验 SHA512。

## 二、一键上传新版本（维护者）

仓库根目录提供：

- `3-发布新版.bat`：双击即一键正式发版。
- `打包预览.bat`：只本地构建和打 NSIS 包（`-DevPack`），不改版本号、不提交 git、不发布到网上。

正式发布流程（`release.ps1`）严格按顺序执行，**任一步失败立即中止并返回非零退出码，不会假报成功**：

1. 预检分支为 `main`、GitHub 远程可达且无同名 tag、Gitee 令牌有效；版本号默认 `patch +1`（也可用 `-Ver x.y.z` 指定）。
2. 默认跑质量门禁：`server` TypeScript 类型检查、`desktop` 与 `ios/web` 单元测试。
3. 构建 **全部三端**：`server/dist/server.cjs` + `cli.cjs`、`desktop/dist`、`ios/web/dist`（旧脚本漏建了手机端 `ios/web`，已补上）。
4. `electron-builder` 打 NSIS 安装包，生成 `AIVoice-Setup-<版本>.exe`、`.blockmap` 和 `latest.yml`，并核对 `latest.yml` 的 SHA512 与安装包一致。
5. 将**源码与构建产物**按安全白名单提交，推送到 GitHub 源码仓 `SUN-maker1/aivoice` 的 `main` 分支，并打 tag `vX.Y.Z` 推送。不会使用 `git add -A` 去收 `ios/` 下的本机数据；暂存区若出现密钥/数据库/证书/同步目录会被安全闸拦截。
6. 发布 Gitee Release（`SUM11123/aimyapp`）：
   - 上传 `latest.yml`、8MB 分卷 `.partXX`、一键下载合并脚本 `Download-Full-EXE-X.Y.Z.bat`；整包小于 100MiB 时也上传整包 `exe`。
   - 附件上传用 .NET `HttpClient`（替代本机偶发报 `Bad hostname` 的 `curl.exe`），失败自动重试 3 次。
   - **逐个通过 Gitee API 核对必需附件存在且字节大小一致**后才更新 `update/latest.json` 版本指针，并读回 API 内容确认版本号正确。
   - 自动清理旧 Release，保留本次和最近 2 个带完整分卷的可用版本（减少免费配额占用）。
7. 加 `-AlsoGitHub` 时，额外把安装包附件同步到 GitHub Release 仓库 `SUN-maker1/aivoice-releases`（平时应用内更新走 Gitee，默认不需要）。

### 令牌准备（绝不入库）

- `gitee-token.txt` 放仓库根目录（已在 `.gitignore` 忽略），内容是 Gitee 私人令牌（https://gitee.com/profile/personal_access_tokens 勾选 `projects`）；也可以设环境变量 `GITEE_TOKEN`。
- GitHub 源码推送走当前 git 远程认证（当前配置为 SSH `origin`）。

### 命令行参数

```powershell
# 指定版本号正式发版
powershell -NoProfile -ExecutionPolicy Bypass -File release.ps1 -Ver 1.2.53

# 本地预览安装包：不改版本、不提交、不上传（推荐验收时先用这个）
powershell -NoProfile -ExecutionPolicy Bypass -File release.ps1 -DevPack

# Gitee 上传中途失败后的续传：跳过改版本/构建/提交，复用已打包的 dist-electron-vX.Y.Z
# 已上传且大小一致的附件会跳过，必需附件齐了仍会核验并更新指针
powershell -NoProfile -ExecutionPolicy Bypass -File release.ps1 -Resume -Ver 1.2.53

# 同时把安装包二进制也发到 GitHub Release（aivoice-releases）
powershell -NoProfile -ExecutionPolicy Bypass -File release.ps1 -AlsoGitHub
```

## 三、把源码放到另一台电脑运行（开发者）

GitHub 源码仓（私有）：`https://github.com/SUN-maker1/aivoice`（SSH：`ssh://git@ssh.github.com:443/SUN-maker1/aivoice.git`）。

1. 克隆源码：
   ```bash
   git clone https://github.com/SUN-maker1/aivoice.git
   cd aivoice
   ```
2. **双击 `源码环境安装.bat`**（等价于 `setup-source.ps1`）：
   - 自动检测 Node 22+；若机器没装 Node 22+，会自动从 npmmirror 下载便携版 Node 22 到 `ios/tools/node/`（该目录已忽略，不入库，无需管理员权限）。
   - 用国内镜像安装 `server`、`desktop`、`ios/web`、`electron` 四套依赖（先 `npm ci`，lock 不一致自动回退 `npm install`）。
   - 构建后端与双前端产物。
3. 选择启动方式：
   - 双击 **`电脑端.bat`**：启动 TS 后端（`0.0.0.0:8080`），自动打开浏览器电脑端，手机也能局域网访问，数据用仓库里的 `ios/`。
   - 双击 **`桌面调试.bat`**：重编译后端和桌面端后启动 Electron 桌面窗口（不改版本号、不打包）。
4. 首次进入在设置页配置模型 API Key。源码运行时也可手动执行：

   ```bash
   cd server && npm run dev -- --data D:\path\to\aivoice\ios
   cd desktop && npm run dev
   ```

### 目录与源码完整性说明

| 目录/文件 | 内容 | 是否在 Git 仓库 |
|---|---|---|
| `server/src/` | 唯一生产后端（Hono/TS）：对话、工具、LLM、CU、Office 等 | 是 |
| `server/test-*.mjs` | 后端离线测试套件 | 是（必须和 `package.json` 的 test 链同步） |
| `desktop/src/` | 电脑端 Vue3 前端 | 是 |
| `ios/web/src/` | 手机端独立 Vue3 前端 | 是 |
| `electron/` | Electron 主进程、preload、自研 Gitee 更新器、打包配置 | 是 |
| `server/dist/`、`desktop/dist/`、`ios/web/dist/` | 预构建产物，克隆后装好依赖即可直接跑 | 是（随发版更新） |
| `ios/market/` | 插件市场本地技能与索引（断网兜底） | 是 |
| `ios/tools/node/`、`node_modules/`、`dist-electron*/` | 便携运行时、依赖包、打包输出 | 否（本地生成） |
| `ios/config.json`、`sessions.db`、`kb.db`、`certs/` | 本机 API Key、数据库与证书 | 否（切勿提交） |
| `ios/office_outbox/`、`ios/wire/`、`ios/bg_output/`、`ios/ws_trash/`、`ios/ws_backups/*.bak` | 本机运行产物/备份 | 本机保留，不入库或遵循私有同步约定 |
| `_verify_data/`、`_uicheck/` | 本地测试与 UI 验证残留（可能含临时 key/截图） | 否（绝不入库） |

> **私有仓库红线**：仓库当前为私有，历史与 `_数据同步/`、`ws_backups/` 遵循私有双机同步约定，部分历史提交或同步配置中可能含 API Key。**不要把仓库改成公开仓库**，也不要把含 `ios/config.json`、`ios/certs/` 的数据目录拷进公开仓库。若需公开源码，先阅读 `docs/密钥泄露处理清单.md` 完成密钥轮换和历史清理。

## 四、质量门禁

```bash
cd server && npm run typecheck
cd server && npm test          # 最后 1 套 test-computer-use.mjs 会真实移动鼠标、操作记事本，人正在用电脑时可先跳过它
cd server && npm run build
cd desktop && npm test && npm run build
cd ios/web && npm test && npm run build
```

GitHub Actions（`.github/workflows/check.yml`）在每次 push / PR 时跑三端测试、类型检查与构建。
