# Codex Rust Kernel Fork（AIVoice 定制内核）

本目录存放 **AIVoice 对 OpenAI 官方 `codex-rs` 的最小化补丁与可复现构建脚本**。
不把数十万行第三方 Rust 源码 vendor 进 AIVoice 主仓库：主仓库只保存**锁定官方 tag + `.patch` 补丁文件 + 一键构建脚本**。

## 锁定上游版本

- 上游仓库：`https://github.com/openai/codex`
- 锁定 tag：`rust-v0.180.0`（commit `cc8ab2ea5654c15673ca3095fee461c88429a0c3`）
- 产物：`codex.exe`（单二进制，内含 `codex app-server` 子命令，与官方 npm `@openai/codex@0.180.0` 同构）。

## 当前补丁清单（`patches/`）

| 补丁文件 | 作用 | 行为保证 |
|---|---|---|
| `0001-apply-patch-lenient-wrapper-rescue.patch` | 在 `apply-patch` parser 增加 `normalize_loose_patch_wrapper`：当非 GPT 模型输出带 Markdown ```` ```patch ```` 围栏、前后引导说明文字、漏写 `*** Begin Patch` / `*** End Patch` 标记时，清洗包装后重试解析。 | **仅当官方原解析失败且处于 Lenient 模式时才重试**；原本能解析成功的补丁与官方逐字节一致，挽救失败仍返回官方原始错误消息。附官方原有测试不变 + 3 个新单测。 |

## 与 AIVoice 的关系（如何生效）

- AIVoice 默认引擎始终是 `legacy`，本 Fork 内核只在用户显式开启「设置 → 权限模式 → 执行内核」为 `codex-rs`（或 `agent_engine: 'codex-rs'`）且非 CU/语音任务时使用。
- 前端、飞书、手机端无需改动（`legacyRustBridge.ts` 适配旧 `/api/chat/*`）；国产模型（Kimi/DeepSeek/GLM）通过 `server/src/coreCodex/responsesGateway.ts` 转换为 Responses SSE；AIVoice 独有工具通过内置 MCP（`/internal/codex/mcp`）挂载。

## 构建环境（Windows，无需管理员 UAC）

会话内禁止提权（`RunAs` 被安全策略拦截）时的完整可复现方案：

1. **Rust**：安装 rustup 到非系统盘（如 `D:\rust`），`RUSTUP_HOME=D:\rust\rustup`、`CARGO_HOME=D:\rust\cargo`，安装 `rust-toolchain.toml` 指定版本（1.99.1）及 `rust-src`。配置 rsproxy 稀疏镜像。
2. **便携 MSVC + Windows SDK（免 VS Installer、免 UAC）**：使用 `mmozeiko` 的 `portable-msvc.py`（Gist `7f3162ec2988e81e56d5c4e22cde9977`）把 MSVC 与 Windows SDK 解包到非系统盘无空格目录（例如 `D:\msvc-portable-work\msvc`）。若脚本末尾清理商店版目录被安全策略拦截，只要 `cl.exe`/`link.exe`/`kernel32.lib` 等已齐即可，按脚本公式手写 `setup_x64.bat`。
3. **NASM / CMake / Ninja**：便携解压到无空格目录（如 `D:\tools\...`），因为便携 MSVC 不含 MSBuild，必须设 `CMAKE_GENERATOR=Ninja`。
4. **环境变量要点**：
   - 宿主 shell 若丢失 `SystemRoot`（空值）会导致 `rustc` 子进程报 `0xc0000142`：必须 `export SystemRoot=C:\Windows`、`ComSpec=C:\Windows\system32\cmd.exe`，并将 `C:\Windows\System32` 放入 `PATH`。
   - `TEMP`/`TMP` 指向非系统盘目录，防止几百个 crate 编译临时文件塞满系统盘。
   - Git 拉 `openai-oss-forks` 依赖若卡 `schannel` 吊销检查：通过 `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` 注入 `http.sslBackend=openssl` 与 `http.sslCAInfo=<根证书pem>`。
   - **16GB 内存机器强烈推荐官方内置 `dev-small` profile**（脚本默认 `CODEX_FORK_CARGO_PROFILE=dev-small`、`CARGO_BUILD_JOBS=1`）：`opt-level=0` 单 crate 峰值约 2~3GB Commit、编译速度比 release 快 4~6 倍且剔除调试符号，本机实测约 35~40 分钟稳定编出 `codex.exe`。
   - **关键教训（不要踩弯路）**：Rust 在 Windows 上的堆内存分配失败（`memory allocation of ... bytes failed`）会走 OOM handler → `abort()` → `__fastfail` 产生退出码 **`0xc0000409`**（看起来像栈溢出，实际是 OOM）；同时宿主编译环境若丢失 `SystemRoot` 会报 `0xc0000142`。因此治 `0xc0000409` 靠**降低编译并发到 `jobs=1` 或使用 `dev-small`（或增大页面文件/关闭闲置大型软件腾 Commit）**，改 `RUST_MIN_STACK` 无效！同理 `codegen-units`/`lto` 参与 Cargo 指纹哈希，中途改动会让所有已编译依赖失效重编。

## 一键构建

在 Git Bash 中执行：

```bash
# 先 source 你的 MSVC/CMake/NASM/Rust 环境脚本（也可通过 AIVOICE_MSVC_ENV_SH 指定路径）
export AIVOICE_MSVC_ENV_SH=/d/aivoice-codex/env-msvc.sh
export CODEX_FORK_WORKDIR=/d/aivoice-codex
export AIVOICE_GIT_CA_BUNDLE="$LOCALAPPDATA/Temp/win-root-cas.pem" # 可选：GitHub git 根证书包

bash tools/codex-fork/build-fork.sh
```

脚本会自动完成：
1. 下载并 SHA256 校验 `denoland/rusty_v8` `v152.2.0` 的预编译静态库与 `src_binding`（避免拉 23 个 C++ git submodule 与数 GB V8 源码）。
2. 拉取官方 `rust-v0.180.0` 并应用 `patches/*.patch`（幂等：已打过自动跳过）。
3. `cargo fetch` 拉裸 git 库后，预置**不含子模块**的 `rusty_v8` checkout 并写入 `.cargo-ok`，使后续 `cargo build` 直接复用而不触发子模块拉取。
4. 编译 `codex.exe` 并组装到 `<CODEX_FORK_WORKDIR>/custom-runtime/vendor/x86_64-pc-windows-msvc/bin/codex.exe`（自动带上官方原版 vendor 的 `codex-command-runner.exe`、沙箱程序、`codex-resources` 等同级依赖）。

## 如何与 aivoice 联调

构建完成后设置环境变量（或在启动后端/Electron 前配置）：

```bash
export AIVOICE_CODEX_BIN="D:\\aivoice-codex\\custom-runtime\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe"
```

然后在设置页开启「执行内核」为 Codex 内核，即可跑在定制 Rust 内核上（默认 legacy 不受影响）。升级官方新版本时修改 `CODEX_UPSTREAM_TAG` 并复核补丁是否仍适用。
