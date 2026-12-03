"""工具链自动发现：让「编译不了」不再卡在「找不到编译器」。

嵌入式 / C/C++ / 交叉编译工程最典型的死局：工程能打开、makefile 也在，
但 `make` 不在 PATH、交叉编译器装在 `D:\\TelinkIoTStudio\\...` 这种没人猜得到的目录里。
人肉做法是「读 makefile 看要什么工具 → which → 搜盘 → --version 验证 → export PATH」，
本模块把这一套固化下来，模型一次调用就能拿到可用的 PATH。

设计要点：
- **构建脚本是地图**：从 Makefile / CMakeLists / *.mk / *.bat / *.sh / package.json /
  *.ewp(IAR) / *.uvprojx(Keil) / build.gradle / Cargo.toml / go.mod 里提取工具名。
- **先 PATH 后磁盘**：`shutil.which` 命中就完事；没命中才按「厂商目录优先」搜盘。
- **搜盘必须设预算**：深度上限 + 时间上限，宁可不全也不能卡住用户。
- **验证才算数**：找到候选要跑 `--version`，跑不起来的不算（版本不匹配/缺 DLL 很常见）。
- 发现的目录记到进程级缓存，`ws_run_command` 执行时自动前置进 PATH。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

# ---------------------------------------------------------------- 构建脚本识别

# (文件名 glob, 类别)
BUILD_SCRIPTS: list[tuple[str, str]] = [
    ("Makefile", "make"),
    ("makefile", "make"),
    ("GNUmakefile", "make"),
    ("*.mk", "make"),
    ("*.mak", "make"),
    ("CMakeLists.txt", "cmake"),
    ("*.cmake", "cmake"),
    ("*.bat", "batch"),
    ("*.cmd", "batch"),
    ("*.sh", "shell"),
    ("package.json", "node"),
    ("Cargo.toml", "rust"),
    ("go.mod", "go"),
    ("build.gradle", "gradle"),
    ("build.gradle.kts", "gradle"),
    ("pom.xml", "maven"),
    ("*.ewp", "iar"),  # IAR Embedded Workbench
    ("*.uvprojx", "keil"),  # Keil MDK
    ("*.uvproj", "keil"),
    ("*.cproject", "eclipse"),
    ("*.sln", "msbuild"),
    ("*.csproj", "msbuild"),
    ("*.vcxproj", "msbuild"),
    ("meson.build", "meson"),
    ("*.ninja", "ninja"),
    ("platformio.ini", "platformio"),
    ("*.ld", "linker"),
    ("*.lds", "linker"),
]

# 交叉工具链的三元组前缀 → 覆盖 tc32-elf-gcc / arm-none-eabi-gcc / xtensa-esp32-elf-gcc / riscv32-unknown-elf-gcc …
_TRIPLE = r"[A-Za-z0-9_][\w.+-]*"
_TOOL_SUFFIX = (
    "gcc|g\\+\\+|cc|c\\+\\+|cpp|ld|ar|objcopy|objdump|as|strip|nm|size|ranlib|readelf|"
    "gdb|addr2line|elfedit|windres|dlltool"
)
_TOOL_RE = re.compile(rf"\b({_TRIPLE}-(?:{_TOOL_SUFFIX}))\b")

# 常见构建/工具链可执行名（非三元组形态）
COMMON_TOOLS = {
    "make", "gmake", "mingw32-make", "nmake", "cmake", "ninja", "meson",
    "gcc", "g++", "clang", "clang++", "cl", "cc", "ld", "ar",
    "python", "python3", "py", "node", "npm", "npx", "yarn", "pnpm",
    "cargo", "rustc", "go", "javac", "java", "gradle", "mvn", "dotnet", "msbuild",
    "idf.py", "platformio", "pio", "west", "scons",
}

# 赋值语句里出现的编译器变量（CC := / CROSS_COMPILE = / TOOLCHAIN_PATH =）
_ASSIGN_RE = re.compile(
    r"^\s*(?:export\s+)?(?:CC|CXX|LD|AR|OBJCOPY|OBJDUMP|AS|CROSS_COMPILE|TOOLCHAIN|TOOLCHAIN_DIR|"
    r"COMPILER_PATH|GCC_PATH|BIN)\s*[:?]?=\s*(\S.*)$",
    re.M,
)

# 搜盘时跳过的大目录（进去只会浪费时间）
_SKIP_DIRS = {
    "windows", "system32", "syswow64", "winsxs", "$recycle.bin", "system volume information",
    "node_modules", ".git", ".svn", "__pycache__", "appdata", "temp", "tmp",
    "assembly", "microsoft.net", "winsxs", "driverstore", "installer",
    "programdata", "recovery", "perflogs", "config.msi",
}

_DEFAULT_DEPTH = 5
_DEFAULT_BUDGET = 12.0  # 秒：整体搜盘预算，超了就带着已有结果返回

# 目录名提示：命中这些词的目录优先深挖，深层没有提示的目录直接剪掉。
# 原实现「注释说只钻相关目录、实际无差别全钻」是搜索慢的根因——C 盘几万个
# 目录按深度 4 走一遍，8 秒预算没轮到 D 盘就耗尽了。
# 这里只放与厂商无关的通用词；厂商/工具链特定的线索由 _tool_hints() 从本次
# 要找的工具名动态推导，新增任何 SDK 都不用改这张表。
_PROMISING = {
    "sdk", "studio", "ide", "toolchain", "tools", "tool", "bin", "opt",
    "utils", "build", "release", "compiler", "cross", "embedded",
    "gcc", "gnu", "elf", "clang", "llvm",
}
# 通用布局：相对安装根的固定层级。带 {t} 的占位由工具名前缀动态展开，
# 例如 tc32-elf-gcc → tc32 / tc32-elf，于是 opt/tc32/bin 会自动覆盖到。
_QUICK_REL = ("bin", "opt/bin", "tools/bin", "gcc/bin", "binutils/bin", "cross/bin")
_QUICK_REL_T = ("opt/{t}/bin", "tools/{t}/bin", "{t}/bin", "{t}/binutils/bin")


def _tool_hints(names: list[str]) -> set[str]:
    """从要找的工具名推导目录线索，保证对新工具链也通用。

    tc32-elf-gcc → {tc32-elf-gcc, tc32-elf, tc32, elf}
    arm-none-eabi-gcc → {arm-none-eabi-gcc, arm-none-eabi, arm, none, eabi}
    riscv64-unknown-elf-gcc → {riscv64-unknown-elf, riscv64, unknown, elf}
    """
    hints: set[str] = set()
    for raw in names:
        n = raw.lower()
        if n.endswith(".exe"):
            n = n[:-4]
        hints.add(n)
        parts = n.split("-")
        for i in range(1, len(parts)):
            prefix = "-".join(parts[:i])
            if len(prefix) >= 2 and prefix not in ("gnu", "elf", "none", "unknown"):
                hints.add(prefix)
        if parts and len(parts[0]) >= 2:
            hints.add(parts[0])
    return hints


def _promising(name: str, hints: set[str] | None = None) -> bool:
    """目录名是否与目标工具链相关：通用词 + 本次工具名推导出的线索。"""
    n = name.lower()
    if any(h in n for h in _PROMISING):
        return True
    if hints and any(h in n for h in hints):
        return True
    return False


def _quick_rels(names: list[str]) -> list[str]:
    out = list(_QUICK_REL)
    for t in sorted(_tool_hints(names), key=len, reverse=True):
        for pat in _QUICK_REL_T:
            out.append(pat.format(t=t))
    return out


# ---------------------------------------------------------------- 工具解析


def find_build_scripts(root: Path, limit: int = 40, max_depth: int = 6, _no_up: bool = False) -> list[dict[str, str]]:
    """在工作区里递归找构建脚本（广度优先，跳过依赖/产物目录）。

    原实现只扫根目录 + 一层，嵌入式工程的 makefile 常在
    project/tlsr_tc32/B87/8355_dongle/makefile 这种 4~5 层深处，直接扫不到，
    导致 detect() 返回空、工具链发现不触发、模型最后放弃让用户手动编译。
    这里改成按层广度优先，找到 limit 个就停，正常工程毫秒级完成。
    """
    out: list[dict[str, str]] = []
    root = Path(root)
    # 广度优先按层扫：收集所有层的候选，最后按「构建脚本类型优先级」排序，
    # 避免浅层一个无关的 package.json 盖住深层的 makefile（嵌入式工程常见）。
    _KIND_RANK = {"make": 0, "cmake": 1, "meson": 2, "ninja": 3, "keil": 4, "iar": 4,
                 "eclipse": 4, "msbuild": 4, "gradle": 5, "maven": 5, "cargo": 5,
                 "go": 5, "node": 6, "batch": 6, "shell": 6, "platformio": 3, "linker": 7}
    frontier: list[tuple[Path, str, int]] = [(root, "", 0)]
    collect_limit = max(limit, 120)  # 先多收，排序后再截，避免低价值脚本挤掉 makefile
    while frontier and len(out) < collect_limit:
        nxt: list[tuple[Path, str, int]] = []
        for base, prefix, depth in frontier:
            try:
                entries = sorted(os.scandir(base), key=lambda e: (not e.is_dir(), e.name.lower()))
            except OSError:
                continue
            dirs: list[tuple[Path, str, int]] = []
            for e in entries:
                if len(out) >= collect_limit:
                    break
                if e.is_file():
                    for pat, kind in BUILD_SCRIPTS:
                        if _glob_match(e.name, pat):
                            out.append({"path": f"{prefix}/{e.name}" if prefix else e.name, "kind": kind})
                            break
                elif e.is_dir():
                    low = e.name.lower()
                    if low in _SKIP_DIRS or low in TREE_BUILD_SKIP:
                        continue
                    dirs.append((Path(e.path), f"{prefix}/{e.name}" if prefix else e.name, depth + 1))
            if depth + 1 <= max_depth:
                nxt.extend(dirs)
        frontier = nxt
    # makefile 这类原生构建优先于 package.json / .bat；同优先级按路径短的在前
    out.sort(key=lambda s: (_KIND_RANK.get(s["kind"], 9), len(s["path"])))
    # 工作区绑在子目录（如 demo/）而 makefile 在工程根/旁支时，向上找一层父目录。
    # 触发条件：当前目录没有「原生构建脚本」（make/cmake/meson/ninja/keil/iar 等），
    # 只有 package.json / .bat 这类低价值脚本（.codeartsdoer 里的 IDE 配置）时也要向上。
    # 这是用户编译 8373 时绕十几步的根因：demo/ 下有 package.json 就误判成 node 工程。
    _NATIVE = {"make", "cmake", "meson", "ninja", "keil", "iar", "eclipse", "msbuild",
               "cargo", "go", "gradle", "maven", "platformio"}
    if not _no_up and not any(s["kind"] in _NATIVE for s in out):
        parent = root.parent
        if parent and parent != root and parent != Path(root.anchor):
            up = find_build_scripts(parent, limit=limit, max_depth=max_depth, _no_up=True)
            # 只有父目录确实有原生构建脚本才采用；否则保留当前结果（避免把临时目录的上级扫进来）
            if up and any(s["kind"] in _NATIVE for s in up):
                for s in up:
                    s["_base"] = str(parent)
                return up
    return out[:limit]


# 找构建脚本时额外跳过的目录：文档/资源里常有 Makefile 样例但不是真工程。
# 注意不跳过 demo/vendor —— 嵌入式工程源码常放在这些目录里。
TREE_BUILD_SKIP = {"doc", "docs", "test", "tests", "examples", "assets", "res"}


def _glob_match(name: str, pat: str) -> bool:
    if pat.startswith("*"):
        return name.lower().endswith(pat[1:].lower())
    return name == pat or name.lower() == pat.lower()


def extract_tools(text: str) -> list[str]:
    """从构建脚本正文里提取工具名（交叉编译器优先，其次常见工具）。"""
    found: list[str] = []
    seen: set[str] = set()

    def add(name: str) -> None:
        n = name.strip().strip("\"'")
        if not n or n in seen:
            return
        # 去掉路径前缀与 Windows 扩展名
        n = n.replace("\\", "/").rsplit("/", 1)[-1]
        if n.lower().endswith(".exe"):
            n = n[:-4]
        if not n or n in seen:
            return
        seen.add(n)
        found.append(n)

    # 1) 三元组交叉工具（tc32-elf-gcc 这类）——最关键的线索
    for m in _TOOL_RE.finditer(text):
        add(m.group(1))
    # 2) 赋值语句：CROSS_COMPILE = arm-none-eabi- → 展开成一组工具
    for m in _ASSIGN_RE.finditer(text):
        val = m.group(1).strip().strip("\"'")
        val = val.replace("$(PWD)/", "").replace("${PWD}/", "")
        base = val.replace("\\", "/").rsplit("/", 1)[-1]
        if base.endswith("-") and re.match(r"^[A-Za-z0-9_][\w.+-]*-$", base):
            for suf in ("gcc", "ld", "objcopy", "objdump", "ar", "size"):
                add(base + suf)
        elif base:
            # 可能是目录或完整路径，取末段当工具名候选
            if re.search(r"[-_](?:gcc|g\+\+|ld|ar|objcopy)$", base):
                add(base)
    # 3) 常见工具名（按词边界）
    for name in COMMON_TOOLS:
        if re.search(rf"(?<![\w.-]){re.escape(name)}(?![\w.-])", text):
            add(name)
    return found


def scan_project(root: Path, max_files: int = 24) -> dict[str, Any]:
    """扫工程：构建脚本 + 需要的工具清单。"""
    scripts = find_build_scripts(root)
    tools: list[str] = []
    seen: set[str] = set()
    read: list[dict[str, str]] = []
    for s in scripts[:max_files]:
        # _base：向上探测到的脚本相对的是父目录，不是工作区根目录
        p = Path(s.get("_base") or root) / s["path"]
        try:
            if p.stat().st_size > 2_000_000:  # 超大文件不读（日志/生成物）
                continue
            text = p.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        s["_abs"] = str(p)  # 给 format_report / build_hint 显示真实位置
        read.append(s)
        for t in extract_tools(text):
            if t not in seen:
                seen.add(t)
                tools.append(t)
    return {"scripts": read, "tools": tools}


# ---------------------------------------------------------------- 查找与验证


def _candidates(name: str) -> list[str]:
    """同名变体：Windows 上带 .exe。

    注意：**不把 mingw32-make 当成 make 的候选**——文件名不同，直接跑 `make` 还是找不到。
    这类别名交给 detect() 里的 shim 处理（复制一份 make.exe 出来）。
    """
    out = [name]
    if sys.platform == "win32":
        out.append(name + ".exe")
    return out


def which_tool(name: str) -> str | None:
    """先查 PATH（含项目自带 tools 目录）。"""
    for cand in _candidates(name):
        hit = shutil.which(cand)
        if hit:
            return hit
    return None


# ---------------------------------------------------------------- 通用工具发现
# Kimi Code 的「大一统」不是识别所有工具链，而是：统一 shell + 项目脚本决定命令 +
# 从运行环境本身找工具。这里把「从环境找工具」做成通用分层发现，覆盖各种语言/SDK：
# 环境变量 → 版本管理器 → 包管理器全局目录 → 项目本地 bin → PATH → 注册表/搜盘。
# 新增工具链只需加一条规则，不用为每个 SDK 写特例。

# 工具名 → 环境变量（这些变量直接指向工具的 bin 目录或安装根）
_TOOL_ENVVARS: dict[str, tuple[str, ...]] = {
    "java": ("JAVA_HOME",), "javac": ("JAVA_HOME",), "mvn": ("MAVEN_HOME", "M2_HOME"),
    "gradle": ("GRADLE_HOME",), "go": ("GOROOT",), "cargo": ("CARGO_HOME",),
    "rustc": ("CARGO_HOME", "RUSTUP_HOME"), "node": ("NODE_HOME", "NVM_HOME"),
    "npm": ("NODE_HOME",), "python": ("PYTHON_HOME", "VIRTUAL_ENV"),
    "android": ("ANDROID_HOME", "ANDROID_SDK_ROOT"), "ndk-build": ("ANDROID_NDK_HOME",),
    "cmake": ("CMAKE_HOME",), "ninja": ("NINJA_HOME",),
    "gcc": ("MINGW_HOME", "CYGWIN_HOME"), "g++": ("MINGW_HOME",),
    "make": ("MINGW_HOME", "GNUMAKE_HOME"),
}
# 版本管理器：工具名 → (管理器根_env, bin 相对路径 glob)
_VERSION_MANAGERS: list[tuple[str, str]] = [
    ("NVM_HOME", "versions/node/*/bin"),      # nvm (Windows)
    ("NVM_DIR", "versions/node/*/bin"),       # nvm (Unix)
    ("CARGO_HOME", "bin"),                    # rustup/cargo
    ("PYENV_ROOT", "versions/*/bin"),         # pyenv
    ("ASDF_DATA_DIR", "installs/*/*/bin"),    # asdf
    ("VOLTA_HOME", "bin"),                    # volta
    ("FNM_DIR", "versions/node/*/bin"),       # fnm
    ("GOPATH", "bin"),                        # go install
]
# 项目本地 bin：从当前工作区往上找这些目录（包管理器装到本地的位置）
_LOCAL_BINS = ("node_modules/.bin", ".venv/Scripts", ".venv/bin", "venv/Scripts",
               "vendor/bin", "bin", "Scripts", ".cargo/bin")


def _from_envvar(name: str, workspace: str | None = None) -> str | None:
    """从环境变量指向的安装根找工具（JAVA_HOME/GOROOT/CARGO_HOME…）。"""
    envs = _TOOL_ENVVARS.get(name, ())
    roots: list[Path] = []
    for ev in envs:
        v = os.environ.get(ev)
        if v:
            roots.append(Path(v))
    if workspace:
        # 版本管理器根目录也在用户目录，跟工作区无关，但统一在这里补一次
        for ev, _ in _VERSION_MANAGERS:
            v = os.environ.get(ev)
            if v:
                roots.append(Path(v))
    for r in roots:
        for sub in ("bin", "Scripts", ""):
            d = r / sub if sub else r
            for cand in _candidates(name):
                p = d / cand
                try:
                    if p.is_file():
                        return str(p)
                except OSError:
                    continue
    return None


def _from_version_manager(name: str) -> str | None:
    """从版本管理器（nvm/rustup/pyenv/asdf/volta/go install）的目录找。"""
    for env, pat in _VERSION_MANAGERS:
        root = os.environ.get(env)
        if not root:
            continue
        base = Path(root)
        try:
            # glob 支持 * 通配（versions/node/*/bin）
            for d in sorted(base.glob(pat), reverse=True):
                for cand in _candidates(name):
                    p = d / cand
                    if p.is_file():
                        return str(p)
        except (OSError, ValueError):
            continue
    return None


def _from_local_bins(name: str, workspace: str | None) -> str | None:
    """从项目本地 bin 目录找（node_modules/.bin、.venv/Scripts、vendor/bin…）。"""
    if not workspace:
        return None
    base = Path(workspace)
    for d in _LOCAL_BINS:
        p = base / d
        for cand in _candidates(name):
            f = p / cand
            try:
                if f.is_file():
                    return str(f)
            except OSError:
                continue
    return None


def discover_tool(name: str, workspace: str | None = None, use_disk: bool = False,
                  budget: float = 2.0) -> str | None:
    """通用分层发现：按命中速度和确定性排序，任一命中即返回。

    1) PATH（最快，用户已配好）
    2) 项目本地 bin（node_modules/.bin 等，最接近当前工程）
    3) 环境变量安装根（JAVA_HOME/GOROOT/CARGO_HOME…）
    4) 版本管理器（nvm/rustup/pyenv/volta…）
    5) 搜盘（最慢，仅 use_disk=True 时）——由 detect 统一管理，这里默认不开
    """
    hit = which_tool(name)
    if hit:
        return hit
    hit = _from_local_bins(name, workspace)
    if hit:
        return hit
    hit = _from_envvar(name, workspace)
    if hit:
        return hit
    hit = _from_version_manager(name)
    if hit:
        return hit
    if use_disk:
        found = search_disk([name], budget=budget,
                            roots=_search_roots(workspace or ""))
        return found.get(name)
    return None


def _search_roots(workspace: str | None = None) -> list[Path]:
    """搜索根，按命中概率排序。

    关键：工作区所在盘必须排第一。原实现固定 C→D→E，而嵌入式 SDK 基本装在
    D/E 等非系统盘，C 盘那几百万个文件先吃完 8 秒预算，永远轮不到工具链。
    """
    roots: list[Path] = []

    def add(p: Path | str) -> None:
        q = Path(p)
        try:
            if q.exists() and q.is_dir() and q not in roots:
                roots.append(q)
        except OSError:
            pass

    # 0) 工作区所在盘：用户的项目在哪，SDK 大概率也在哪
    if workspace:
        try:
            wp = Path(workspace).resolve()
            add(wp)
            if sys.platform == "win32" and wp.anchor:
                add(wp.anchor)
        except OSError:
            pass

    if sys.platform == "win32":
        # 1) 注册表卸载信息里的安装目录（最准，Kimi 那类工具就是这么秒定位的）
        for d in _registry_install_dirs():
            add(d)
        # 2) 用户目录/程序目录本身作为搜索根。厂商 SDK 装在哪个子目录一概不猜——
        #    注册表 InstallLocation 已经在第 1 步给出精确位置，这里只兜底绿色版/免安装包。
        for env in ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA", "USERPROFILE"):
            base = os.environ.get(env)
            if base:
                add(base)
        # 3) 剩余盘符兜底（工作区盘已在最前）
        for letter in "CDEFGH":
            add(f"{letter}:/")
    else:
        for p in ("/usr", "/usr/local", "/opt", Path.home()):
            add(p)
    return roots


def _registry_install_dirs() -> list[Path]:
    """从 Windows 卸载注册表读 InstallLocation，秒级拿到 SDK 安装位置。"""
    out: list[Path] = []
    if sys.platform != "win32":
        return out
    try:
        import winreg
    except ImportError:
        return out
    hives = (
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"),
        (winreg.HKEY_CURRENT_USER, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
    )
    for hive, key in hives:
        try:
            with winreg.OpenKey(hive, key) as root:
                i = 0
                while True:
                    try:
                        sub = winreg.EnumKey(root, i)
                        i += 1
                    except OSError:
                        break
                    try:
                        with winreg.OpenKey(root, sub) as item:
                            try:
                                loc, _ = winreg.QueryValueEx(item, "InstallLocation")
                            except OSError:
                                continue
                            if loc and Path(loc).is_dir():
                                out.append(Path(loc))
                    except OSError:
                        continue
        except OSError:
            continue
    return out


def search_disk(
    names: list[str],
    depth: int = _DEFAULT_DEPTH,
    budget: float = _DEFAULT_BUDGET,
    roots: list[Path] | None = None,
) -> dict[str, str]:
    """按「厂商目录优先」在磁盘上找可执行文件。

    返回 {工具名: 完整路径}。深度和时间双上限，超预算就返回已找到的。
    """
    want: dict[str, list[str]] = {}
    for n in names:
        for c in _candidates(n):
            want.setdefault(c.lower(), []).append(n)
    if not want:
        return {}
    found: dict[str, str] = {}
    deadline = time.time() + max(1.0, budget)
    search_roots = roots or _search_roots()
    hints = _tool_hints(names)
    quick_rels = _quick_rels(names)

    def hit(path: str, low: str) -> None:
        owners = want.get(low)
        if owners:
            for owner in owners:
                if owner not in found:
                    found[owner] = path

    # 0) 直探常见布局：注册表给的安装根 + 工作区盘，拼几个固定相对路径，
    #    命中就是毫秒级，不用爬目录树（D:/TelinkIoTStudio/opt/tc32/bin 这类）。
    for r in search_roots:
        for rel in quick_rels:
            d = r / rel
            try:
                if not d.is_dir():
                    continue
                for e in os.scandir(d):
                    if e.is_file():
                        hit(e.path, e.name.lower())
            except OSError:
                continue
        if len(found) >= len(names):
            return found

    def walk(base: Path, level: int) -> None:
        if time.time() > deadline or len(found) >= len(names):
            return
        try:
            entries = list(os.scandir(base))
        except OSError:
            return
        # 相关目录优先排前面：同样的预算，先扫到 SDK 再扫无关目录
        entries.sort(key=lambda e: (not (e.is_dir() and _promising(e.name, hints)), e.name.lower()))
        for e in entries:
            if time.time() > deadline or len(found) >= len(names):
                return
            try:
                if e.is_file():
                    hit(e.path, e.name.lower())
                elif e.is_dir() and level < depth:
                    n = e.name.lower()
                    if n in _SKIP_DIRS:
                        continue
                    # 深层只钻相关目录；浅层（0~1）全钻，避免漏掉命名奇怪的厂商根目录
                    if level >= 1 and not _promising(e.name, hints):
                        continue
                    walk(Path(e.path), level + 1)
            except OSError:
                continue

    for r in search_roots:
        if time.time() > deadline or len(found) >= len(names):
            break
        walk(r, 0)
    return found


def probe(path: str, timeout: float = 6.0) -> dict[str, Any]:
    """跑 --version 验证这个 exe 真的能用（版本不对/缺 DLL 在这里暴露）。"""
    for flag in ("--version", "-v", "version", "-V"):
        try:
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            p = subprocess.run(
                [path, flag],
                capture_output=True,
                timeout=timeout,
                creationflags=flags,
            )
        except (OSError, subprocess.SubprocessError):
            return {"ok": False, "version": "", "error": "无法执行（可能缺 DLL 或架构不匹配）"}
        out = (p.stdout or b"") + (p.stderr or b"")
        text = out.decode("utf-8", "replace").strip()
        if text:
            first = text.splitlines()[0].strip()[:160]
            return {"ok": True, "version": first, "error": ""}
        if p.returncode == 0:
            return {"ok": True, "version": "", "error": ""}
    return {"ok": False, "version": "", "error": "跑起来了但没有版本输出"}


# ---------------------------------------------------------------- 进程级 PATH 缓存

# 工作区路径 → 需要前置进 PATH 的目录（发现后自动生效，不用模型每次拼 PATH）
_WS_PATH: dict[str, list[str]] = {}


def _norm_key(ws_root: str) -> str:
    """统一 PATH 缓存的 key：Windows 下 / 与 \\ 混用会让 remember/取用对不上，
    导致工具链明明发现了、ws_run_command 却拿不到 PATH（make 找不到）。"""
    p = str(ws_root or "")
    try:
        return str(Path(p).resolve()).lower() if p else ""
    except OSError:
        return p.replace("/", "\\").lower()


def remember_path(ws_root: str, dirs: list[str]) -> None:
    if not ws_root:
        return
    cur = _WS_PATH.setdefault(_norm_key(ws_root), [])
    for d in dirs:
        if d and d not in cur:
            cur.append(d)


def remembered_path(ws_root: str) -> list[str]:
    # 兼容历史 key（未规范化的）和新 key
    key = _norm_key(ws_root)
    found = list(_WS_PATH.get(key) or [])
    if not found and str(ws_root) in _WS_PATH:
        found = list(_WS_PATH[str(ws_root)] or [])
    return found


def env_with_path(ws_root: str, base_env: dict[str, str] | None = None) -> dict[str, str]:
    """生成带工具链 PATH 的环境变量，供 ws_run_command 使用。"""
    env = dict(base_env or os.environ)
    extra = remembered_path(ws_root)
    if not extra:
        return env
    sep = os.pathsep
    cur = env.get("PATH") or ""
    parts = [p for p in extra if p]
    env["PATH"] = sep.join(parts + ([cur] if cur else []))
    return env


# ---------------------------------------------------------------- 主流程


def _shim_dir() -> Path:
    base = os.environ.get("AIVOICE_DATA") or ""
    root = Path(base) / "toolchain-shims" if base else Path(__import__("tempfile").gettempdir()) / "aivoice-toolchain-shims"
    try:
        root.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass
    return root


def _ensure_make_shim(real: str) -> str:
    """Windows 上 make 常常只以 mingw32-make 存在：造一个 make.exe 别名，让 make 能直接用。

    不往系统目录写，只在应用数据目录里放一个副本，然后把这个目录前置进 PATH。
    """
    if sys.platform != "win32":
        return ""
    d = _shim_dir()
    target = d / "make.exe"
    try:
        if not target.exists() or target.stat().st_size != Path(real).stat().st_size:
            shutil.copyfile(real, target)
    except OSError:
        return ""
    return str(d)


# 构建脚本类型隐含需要的工具（脚本正文里不一定写出来：makefile 当然要 make）
_KIND_TOOLS: dict[str, list[str]] = {
    "make": ["make", "mingw32-make", "gmake", "nmake"],
    "cmake": ["cmake"],
    "ninja": ["ninja"],
    "node": ["node", "npm"],
    "rust": ["cargo"],
    "go": ["go"],
    "gradle": ["gradle"],
    "maven": ["mvn"],
    "msbuild": ["msbuild"],
    "meson": ["meson"],
    "platformio": ["pio", "platformio"],
    "batch": [],
    "shell": [],
    "eclipse": [],
    "iar": [],
    "keil": [],
    "linker": [],
}


def detect(root: str | Path, budget: float = _DEFAULT_BUDGET) -> dict[str, Any]:
    """完整发现流程：扫脚本 → 提取工具 → PATH/磁盘查找 → 验证 → 记 PATH。

    返回结构化报告，直接可以塞给模型看。
    """
    root_p = Path(root)
    scan = scan_project(root_p)
    tools = scan["tools"]
    report: dict[str, Any] = {
        "scripts": scan["scripts"],
        "required": tools,
        "found": [],
        "missing": [],
        "path_dirs": [],
        "build_hint": "",
        "shim": "",
    }
    kinds = {s["kind"] for s in scan["scripts"]}
    if not tools and not kinds:
        return report

    # 脚本类型隐含的工具（makefile → make，CMakeLists → cmake …），
    # 这些名字往往不在脚本正文里，但构建时一定用得到
    implied: list[str] = []
    for k in kinds:
        for t in _KIND_TOOLS.get(k, []):
            if t not in tools and t not in implied:
                implied.append(t)

    resolved: dict[str, str] = {}
    # 通用分层发现：PATH → 项目本地 bin → 环境变量 → 版本管理器。
    # 这一层几乎零耗时，覆盖 node/rust/go/java/python 等绝大多数现代工具链。
    for t in tools + implied:
        hit = discover_tool(t, str(root_p))
        if hit:
            resolved[t] = hit
    # 上面都没命中的，才搜盘（最慢，一次搜完所有缺失工具，别逐个搜）
    missing_now = [t for t in tools + implied if t not in resolved]
    if missing_now:
        found = search_disk(missing_now, budget=budget, roots=_search_roots(str(root_p)))
        resolved.update(found)

    dirs: list[str] = []
    for name in tools:
        path = resolved.get(name)
        if not path:
            report["missing"].append(name)
            continue
        # 只对「真正要执行」的关键工具做 --version 验证，避免几十次进程启动
        item: dict[str, Any] = {"name": name, "path": path}
        if name in _KEY_TOOLS:
            item.update(probe(path))
        report["found"].append(item)
        d = str(Path(path).parent)
        if d not in dirs:
            dirs.append(d)

    # 隐含工具：找到就报，找不到只在「这一类一个都没有」时提一句（免得满屏 missing 噪音）
    for name in implied:
        path = resolved.get(name)
        if path:
            d = str(Path(path).parent)
            if d not in dirs:
                dirs.append(d)
            if name not in {f["name"] for f in report["found"]}:
                item = {"name": name, "path": path}
                if name in _KEY_TOOLS:
                    item.update(probe(path))
                report["found"].append(item)

    # make 别名：工程里写的是 make，机器上只有 mingw32-make 的情况太常见
    if "make" not in resolved:
        alt = resolved.get("mingw32-make") or resolved.get("gmake")
        if alt:
            shim = _ensure_make_shim(alt)
            if shim:
                report["shim"] = shim
                if shim not in dirs:
                    dirs.insert(0, shim)
                make_path = str(Path(shim) / "make.exe")
                resolved["make"] = make_path
                report["found"].append(
                    {"name": "make", "path": make_path, "version": f"由 {Path(alt).name} 提供"}
                )
                if "make" in report["missing"]:
                    report["missing"].remove("make")
    if "make" in kinds and "make" not in resolved and not report["shim"]:
        if "make" not in report["missing"]:
            report["missing"].append("make")

    report["path_dirs"] = dirs
    if dirs:
        remember_path(str(root_p), dirs)
    report["build_hint"] = _build_hint(root_p, scan["scripts"], resolved)
    # 解析 makefile 顶层 target：让模型知道有哪些构建目标（all/flash/otp/clean…），
    # 而不是盲目跑 make -j4。Kimi Code 在读构建脚本后就会按实际 target 选择命令。
    report["targets"] = _make_targets(root_p, scan["scripts"])
    report["source_build_map"] = map_source_to_build(root_p, scan["scripts"])
    # 构建脚本不在工作区根目录时，把 cd 拼进建议命令——否则模型在 demo/ 里直接
    # 跑 make -j4 会「找不到 makefile」，又回到让用户手动编译的老路。
    _mk = next((s for s in scan["scripts"] if s["kind"] == "make"), None)
    if _mk and report["build_hint"].startswith("make"):
        _dir = Path(_mk.get("_abs") or (root_p / _mk["path"])).parent
        # _base 存在 = 脚本来自父目录探测，基准是父目录；否则基准就是工作区根
        _from_parent = bool(_mk.get("_base"))
        _anchor = Path(_mk["_base"]) if _from_parent else root_p
        try:
            _rel = _dir.relative_to(_anchor)
            if str(_rel) != ".":
                # 来自父目录探测：工作区在子目录，命令要先上一层才能到项目
                _prefix = "../" if _from_parent else ""
                report["build_hint"] = f"cd {_prefix}{_rel.as_posix()} && {report['build_hint']}"
        except ValueError:
            pass
    return report


# 值得花时间跑 --version 的核心工具（其余只报路径）
_KEY_TOOLS = {
    "make", "gmake", "mingw32-make", "nmake", "cmake", "ninja", "meson",
    "gcc", "g++", "clang", "cl", "cargo", "go", "dotnet", "msbuild", "javac",
}
for _suf in ("gcc", "g++", "ld", "objcopy", "objdump"):
    _KEY_TOOLS.add("tc32-elf-" + _suf)  # 泰凌这类交叉工具链也要验证


def map_source_to_build(root: Path, scripts: list[dict[str, str]]) -> dict[str, list[str]]:
    """建立「源码目录 → 构建配置目录」映射，解决多构建配置时的选择困难。

    嵌入式工程常见一个源码对应多个构建配置（flash/otp、不同芯片）：
      B80_dongle_flash/makefile  → vendor/8373_dongle
      B87/8355_dongle/makefile   → vendor/8355_dongle
    用户说「编译 8373」时，模型不该逐个 makefile 打开猜——这里扫每个构建目录
    下的 .mk 文件，提取它引用的 vendor/<名字>/，建好映射直接给模型。
    """
    mapping: dict[str, set[str]] = {}
    for s in scripts:
        if s["kind"] != "make":
            continue
        mk = Path(s.get("_abs") or (root / s["path"]))
        bdir = mk.parent
        try:
            # 只看这个构建目录自己维护的 .mk（含子目录），不递归到别的配置
            mkfiles = list(bdir.rglob("*.mk"))
        except OSError:
            continue
        for f in mkfiles[:60]:
            try:
                text = f.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            for m in re.finditer(r"vendor/([A-Za-z0-9_][\w-]*)/", text):
                src = m.group(1)
                if src in ("common", "include", "src"):
                    continue
                # 跳过「源码树自己的 .mk」：如果构建目录里没有 makefile，
                # 说明它只是 vendor/<src>/ 下的源码子目录，不是独立构建配置。
                if not (bdir / "makefile").exists() and not (bdir / "Makefile").exists():
                    continue
                mapping.setdefault(src, set()).add(str(bdir))
    return {k: sorted(v) for k, v in mapping.items()}


def _make_targets(root: Path, scripts: list[dict[str, str]]) -> list[str]:
    """从 makefile 里解析顶层 target（行首无缩进的 `name:`），供模型选择构建目标。"""
    mk = next((s for s in scripts if s["kind"] == "make"), None)
    if not mk:
        return []
    p = Path(mk.get("_abs") or (root / mk["path"]))
    try:
        text = p.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return []
    targets: list[str] = []
    for line in text.splitlines():
        if not line or line[0] in " \t":  # 只认行首无缩进的规则
            continue
        m = re.match(r"^([A-Za-z_][\w.+/-]*)\s*:(?!=)", line)
        if m:
            t = m.group(1)
            if t not in targets and t not in ("include", "PHONY"):
                targets.append(t)
    return targets[:12]


def _build_hint(root: Path, scripts: list[dict[str, str]], resolved: dict[str, str] | None = None) -> str:
    """给出「先跑什么」的建议命令（按实际找到的工具调整，别建议一个跑不起来的命令）。"""
    kinds = {s["kind"] for s in scripts}
    resolved = resolved or {}
    if "make" in kinds:
        # 显式指定 all 目标：Eclipse CDT 生成的 makefile 把第一个 .o 当默认目标，
        # 直接 make -j4 只编一个文件就停。用户实测加 all 才完整出固件。
        if "mingw32-make" in resolved and "make" not in resolved:
            return "mingw32-make all -j4"
        return "make all -j4"
    if "cmake" in kinds:
        return "cmake -B build && cmake --build build -j4"
    if "meson" in kinds:
        return "meson setup build && meson compile -C build"
    if "node" in kinds:
        return "npm run build"
    if "rust" in kinds or "cargo" in kinds:  # Cargo.toml 的 kind 是 rust，不是 cargo
        return "cargo build"
    if "go" in kinds:
        return "go build ./..."
    if "gradle" in kinds:
        return "gradle build"
    if "maven" in kinds:
        return "mvn -DskipTests package"
    if "msbuild" in kinds:
        return "msbuild"
    if "keil" in kinds:
        return "用 Keil MDK 打开 .uvprojx 构建（命令行可用 UV4.exe -b 工程 -o log）"
    if "iar" in kinds:
        return "用 IAR 打开 .ewp 构建（命令行可用 IarBuild.exe 工程 -build Debug）"
    if "platformio" in kinds:
        return "pio run"
    return ""


def format_report(rep: dict[str, Any]) -> str:
    """把报告转成模型友好的文本。"""
    lines: list[str] = []
    if rep["scripts"]:
        lines.append("构建脚本：" + "、".join(s["path"] for s in rep["scripts"][:8]))
    if rep["found"]:
        lines.append("已就绪的工具：")
        for f in rep["found"]:
            ver = f"（{f['version']}）" if f.get("version") else ""
            lines.append(f"  - {f['name']} → {f['path']}{ver}")
    if rep["missing"]:
        lines.append("没找到：" + "、".join(rep["missing"]))
    if rep["path_dirs"]:
        lines.append("已加入本会话 PATH：" + os.pathsep.join(rep["path_dirs"]))
    if rep.get("shim"):
        lines.append(f"（make 别名已就绪：{rep['shim']}）")
    if rep.get("source_build_map"):
        lines.append("源码→构建配置映射（用户说编译某源码时，直接用下面的命令，不要逐个 makefile 猜）：")
        for src, builds in rep["source_build_map"].items():
            for b in builds[:3]:
                # 直接给出可执行的完整命令：cd 到构建目录 + make all
                lines.append(f"  - {src} → 在 {Path(b).name} 目录执行：make all -j4（完整路径 {b}）")
    if rep.get("targets"):
        lines.append("可用构建目标：" + "、".join(rep["targets"][:12]))
    if rep["build_hint"]:
        lines.append(f"建议构建命令：{rep['build_hint']}")
    return "\n".join(lines) if lines else "没有识别到构建脚本，也没有可用的工具链。"


# ---------------------------------------------------------------- 构建配置路径迁移
# 工程从一个机器拷到另一个机器时，Eclipse CDT 生成的 .mk 里会写死绝对路径。
# 这是纯粹的体力活（用户手工替换了 366 处），应由软件自动完成，不该消耗模型推理。

_ABS_PATH_RE = re.compile(
    r"([A-Za-z]:[\\/][^\s\"'()]+)"  # Windows 绝对路径
)


def scan_stale_paths(build_dir: str | Path, workspace: str | Path | None = None) -> dict[str, Any]:
    """扫描构建目录里的 makefile/.mk，找出指向其它机器/目录的绝对路径。

    返回 {"files": {path: count}, "prefixes": {...}, "total": n}
    只读，不修改任何文件。
    """
    bdir = Path(build_dir)
    ws = Path(workspace).resolve() if workspace else bdir.resolve()
    ws_prefix = str(ws).replace("\\", "/").rstrip("/")
    files: dict[str, int] = {}
    prefixes: dict[str, int] = {}
    for f in sorted(bdir.rglob("*.mk")) + sorted(bdir.rglob("makefile")) + sorted(bdir.rglob("Makefile")):
        try:
            text = f.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        n = 0
        for m in _ABS_PATH_RE.finditer(text):
            raw = m.group(1)
            norm = raw.replace("\\", "/").rstrip("/")
            # 只关心路径中含源码/工程名、且不是当前工作区的绝对路径
            if norm.lower().startswith(ws_prefix.lower()):
                continue
            if "/" not in norm[3:]:
                continue
            # 前缀截到工程根目录（工作区最后一段目录名），而不是文件路径的父目录——
            # 否则只换最后一层，其余反斜杠写的路径漏掉。
            anchor = Path(ws).name
            idx = norm.lower().rfind("/" + anchor.lower())
            prefix = norm[: idx + 1 + len(anchor)] if idx >= 0 else norm[: norm.rfind("/")]
            prefixes[prefix] = prefixes.get(prefix, 0) + 1
            n += 1
        if n:
            files[str(f)] = n
    return {"files": files, "prefixes": prefixes, "total": sum(files.values())}


def relocate_build_paths(build_dir: str | Path, workspace: str | Path | None = None,
                         old_prefix: str = "", dry_run: bool = False,
                         backup: bool = True) -> dict[str, Any]:
    """把构建配置里的旧绝对路径替换成当前工作区路径。

    - old_prefix 为空时自动从 scan_stale_paths 的 prefixes 里挑出现最多的那个
    - dry_run=True 只报告不写文件（先给用户看清楚要改什么）
    - backup=True 写入前备份原文件到 .pathbak/ 目录（可回滚）
    """
    bdir = Path(build_dir)
    ws = Path(workspace).resolve() if workspace else bdir.resolve()
    new_prefix = str(ws).replace("\\", "/").rstrip("/")
    scan = scan_stale_paths(bdir, ws)
    if not scan["total"]:
        return {"ok": True, "changed": 0, "msg": "没有需要迁移的绝对路径"}

    prefix = old_prefix.replace("\\", "/").rstrip("/") if old_prefix else ""
    if not prefix and scan["prefixes"]:
        prefix = max(scan["prefixes"], key=scan["prefixes"].get)
    if not prefix:
        return {"ok": False, "changed": 0, "msg": "无法确定旧路径前缀，请显式传 old_prefix"}

    changed_files = 0
    changed_count = 0
    backups: list[str] = []
    for fpath, _ in scan["files"].items():
        f = Path(fpath)
        try:
            text = f.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        # 同时替换 / 和 \ 两种分隔符写法。用 str.replace 而非 re.sub：
        # Windows 路径里的 \U / \D 会被 re.sub 的 replacement 当转义序列报错。
        new_prefix_win = str(ws)
        new_text = text.replace(prefix, new_prefix)
        new_text = new_text.replace(prefix.replace("/", "\\"), new_prefix_win)
        if new_text == text:
            continue
        n = text.count(prefix) + text.count(prefix.replace("/", "\\"))
        changed_count += n
        if not dry_run:
            if backup:
                bakdir = f.parent / ".pathbak"
                bakdir.mkdir(exist_ok=True)
                bak = bakdir / (f.name + ".bak")
                if not bak.exists():
                    shutil.copyfile(f, bak)
                    backups.append(str(bak))
            f.write_text(new_text, encoding="utf-8")
        changed_files += 1

    return {
        "ok": True, "changed": changed_count, "files": changed_files,
        "old_prefix": prefix, "new_prefix": new_prefix,
        "backups": backups, "dry_run": dry_run,
        "msg": f"{'预览' if dry_run else '完成'}：{changed_files} 个文件 {changed_count} 处，"
               f"{prefix} → {new_prefix}" + (f"（备份 {len(backups)} 份）" if backups else ""),
    }
