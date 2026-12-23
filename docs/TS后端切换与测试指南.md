# TS 后端切换与测试指南（2026-12-14）

Python 后端（ios/main.py、desktop.py、build_exe.py 等全部 .py）已从仓库移除，唯一后端是 `server/`（TypeScript + Hono）。本文说明：新链路怎么跑、改完代码怎么自测、发版前怎么验收。

## 1. 现在的运行链路

| 场景 | 入口 | 说明 |
|------|------|------|
| 源码日常使用 | **双击 `电脑端.bat`** | 启动 `server/dist/cli.cjs`（0.0.0.0:8080，数据目录 = 仓库 `ios\`），自动打开浏览器进电脑端界面；手机照旧扫码关联 |
| 纯后端调试 | `cd server && npm run dev -- --data D:\work\aivoice\ios` | tsx 直跑源码，改后端立即生效 |
| 安装版（SCODE.exe） | 桌面快捷方式 | Electron 主进程进程内启动 `resources\server.cjs`，数据目录 `%APPDATA%\AIVoice`（可用 `AIVOICE_DATA` 覆盖） |

服务启动时会自动拉起（按 config.json 配置）：

- **8443** 隧道回源监听（纯 HTTP，Sakura「自动 HTTPS」的回源目标）
- **8444** 本地 HTTPS 监听（手机麦克风需要安全上下文；证书在数据目录 `certs\cert.pem + key.pem`）
- **自动化任务调度**（每 20 秒扫一遍 jobs，到点 Web Push 到手机）
- 首次运行（数据目录里没有 config.json 或没有口令）会生成随机访问口令并打印在控制台

> 注意：源码模式数据在仓库 `ios\`，安装版在 `%APPDATA%\AIVoice`——是两份独立数据，别混。

## 2. 改完代码必跑（质量门禁）

```bash
cd server && npm run typecheck      # tsc 类型检查
cd server && npm test               # 15 套本地测试（不烧 API）
cd server && npm run build          # 产出 dist/server.cjs + dist/cli.cjs
cd desktop && npm run build         # vue-tsc + vite（电脑端前端）
cd ios/web && npm run build         # vue-tsc + vite（手机端前端）
```

CI（`.github/workflows/check.yml`）在 push/PR 时跑同一套（无 Python）。

改了后端要重启服务才生效；改了前端要重新 build（手机端产物在 `ios/web/dist`，会被 TS 后端直接托管在 `/`）。

## 3. 隔离实例测试（不动真实数据）

```powershell
# 临时数据目录 + 指定端口
node server\dist\cli.cjs --port 8099 --data D:\work\aivoice\_verify_data\tsrun `
  --desktop-dist D:\work\aivoice\desktop\dist --web-dist D:\work\aivoice\ios\web\dist `
  --market-dir D:\work\aivoice\ios\market
```

首次启动控制台会打印口令（`访问口令: xxx`），记下来用于 API 测试（`X-Access-Token` 头或 `?token=`）。

接口冒烟清单（全部可用 curl/浏览器/Python 脚本验证）：

| 接口 | 预期 |
|------|------|
| `GET /api/health` | `{ok:true,...}`（带口令） |
| `GET /` | 手机端页面 200（HTML，引用 /assets/*） |
| `GET /desktop/` | 电脑端页面 200 |
| `GET /api/qr?text=hi&box=8` | `image/svg+xml`（含 `<svg`）——绝不能是 JSON |
| `GET /api/market` | `{ok:true, source:'local', skills:[...], mcp:[...]}`（来自 ios/market/index.json） |
| `GET /api/doctor` | `{ok, checks:[运营商/模型/权限/MCP/Hooks/Skills/数据目录/工具链]}` |
| `POST /api/btw {question,context}` | `{ok:true, answer}`（需真实模型 Key） |
| `POST /api/files`（multipart 文件） | `{ok, name, chars, truncated, text}`（txt/md 直接解析，pdf/docx/xlsx 走解析库） |
| `POST /api/kb/upload`（multipart 文件） | `{ok, id, chars}` → `GET /api/kb/docs` 可见 |
| `POST /api/files_shares {path,note}` → `GET /f/{sid}` | 落地页 200（`__TITLE__` 已替换成备注）；`/f/{sid}/list` 列目录；`/f/{sid}/file?path=..` 预览/下载；`/f/{sid}/kb` 不带口令 401、带口令入库成功 |
| `POST /api/share {title,conv}` → `GET /s/{id}` | 分享页 200（自包含 HTML） |
| `POST /api/jobs` → `GET /api/jobs` | 列表带 `next_run`；`POST /api/jobs/{id}/toggle` 暂停/恢复 |
| `GET /api/tunnel` → `POST /api/tunnel/toggle {on:true}` | 装了 SakuraFrp 启动器时拉起 frpc；没装时 msg 说明原因（不算失败） |
| `WS /api/realtime?token=错误` | 立即 1008 关闭；token 正确但没有运营商配实时模型 → 收到 `{type:"error"}` 后关闭（不算失败） |
| `WS /api/asr/ws` | 同上；有 step-asr-stream Key 时可真机推流测 |
| `POST /api/asr`（multipart 音频） | 需配置 asr_model 的运营商 Key，返回 `{ok, text}` |
| `POST /api/tts {text}` | 返回音频（audio/mpeg）；没配 tts 时 400 带原因 |

真实浏览器手测（一键版）：

1. 电脑端：对话一轮（含工具确认卡）→ 附件上传（txt/pdf）→ 资料库上传 → 设置页自检（/api/doctor）→ 插件中心列表 →「手机连接」二维码能显示 → 生成文件访问码 → 手机扫码打开 → 预览/下载/存资料库。
2. 手机端（浏览器开 `http://电脑IP:8080`）：对话、语音输入（HTTPS 8444 或相册识别）、实时语音（需运营商支持）、推送（添加到主屏幕后开通知）。
3. 定时任务：设置 → 任务，建一个 1 分钟后的任务（带 AI 播报）→ 手机收到推送。

## 4. 真实数据切换冒烟（一次性）

首次用 `电脑端.bat` 启动前，建议备份 `ios\sessions.db`：

```powershell
Copy-Item ios\sessions.db ios\sessions.db.bak-切换前 -ErrorAction SilentlyContinue
```

启动后确认：旧会话都在、发一条消息能记进 usage_log（`kind` 列由 TS 启动自动补）、费用面板有数字。

## 5. 发版验收

```powershell
# 本地出包（不改版本号、不推 git）：dist-electron-v*\win-unpacked\SCODE.exe
powershell -File release.ps1 -DevPack
# 正式发版（版本号+1 → 构建 → NSIS → push → Gitee/GitHub Release）
powershell -File release.ps1            # 加 -AlsoGitHub 同步 GitHub
```

发版脚本会自动：构建 desktop → 构建 server（server.cjs）→ electron-builder 打包（extraResources：server.cjs + better-sqlite3 原生模块 + desktop-dist + web-dist + market）→ Release 双发。**无需任何手动预跑步骤**。

打包验收清单：安装后启动 → 窗口出电脑端界面 → 数据落在 `%APPDATA%\AIVoice` → 应用内「检查更新」能看到版本。

## 6. 已知边界

- **本地 HTTPS 证书**：TS 端只加载现有 `certs\`（cert.pem/key.pem），不再自动按 IP/域名重签；公网域名变了要手动重签（旧 Python 的 ensure_cert 已随 Python 移除，必要时用 openssl 重签后放回 certs\）。
- **公网隧道**：面板开关走 SakuraFrp 启动器（`C:\Program Files\SakuraFrpLauncher\SakuraFrpService.exe`）；没装就用 `tunnel.bat`（cloudflared 临时隧道）或保持局域网直连。
- **实时语音/流式识别**：需要运营商真的提供对应 WebSocket 接口（stepaudio-2.5-realtime / step-asr-1.1-stream）；没有时前端会收到明确的 error 消息，不会挂死。
- **推送**：Web Push 密钥（VAPID）沿用 config.json 里的 `vapid_public/vapid_private`；没有时首次订阅自动生成。
- **Electron 安装版与源码版数据不同目录**（见第 1 节），迁移会话请用设置页「配置迁移」导出/导入，或直接拷 config.json/sessions.db/kb.db。
