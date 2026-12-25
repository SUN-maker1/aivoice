# computer-use.ps1 — Windows 桌面操控底座（供 SCODE 的 cu_desktop 工具调用）
# 两种模式共用一份动作逻辑：
#   单次：-Action <action> [参数]      —— 每次新进程（降级/兼容路径）
#   常驻：-Daemon                      —— 循环读 stdin 每行一条 JSON 指令，输出一行 JSON（高性能路径）
# 全部动作走 Windows 原生 API（user32 + System.Drawing + UIAutomation），零第三方依赖。
# 进程启动即声明 PerMonitorV2 DPI 感知：截图物理像素与 SetCursorPos 坐标 1:1 对齐。

param(
  [string]$Action = '',
  [int]$X = 0,
  [int]$Y = 0,
  [int]$W = 0,
  [int]$H = 0,
  [int]$ToX = 0,
  [int]$ToY = 0,
  [int]$Delta = 0,
  [int]$Monitor = -1,
  [string]$Text = '',
  [string]$Keys = '',
  [string]$Path = '',
  [string]$Match = '',
  [string]$Scope = '',
  [string]$Role = '',
  [string]$Target = '',
  [string]$Op = '',
  [string]$Method = '',
  [string]$Steps = '',
  [string]$Image = '',
  [string]$Side = '',
  [string]$Left = '',
  [string]$Right = '',
  [int]$Hwnd = 0,
  [int]$Button = 0,
  [int]$Clicks = 1,
  [int]$Delay = 0,
  [int]$TimeoutMs = 5000,
  [int]$DurationMs = 0,
  [int]$Tolerance = 24,
  [int]$StableMs = 180,
  [int]$QuietMs = 350,
  [switch]$Observe,
  [switch]$AllowDangerous,
  [switch]$Ctrl,
  [switch]$Alt,
  [switch]$Shift,
  [switch]$Win,
  [switch]$Annotate,
  [switch]$Daemon
)

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Emit([hashtable]$obj) {
  $obj | ConvertTo-Json -Compress -Depth 6
}

# PS5.1 ConvertTo-Json 无法序列化「PSCustomObject 里嵌裸 Hashtable」（报 字典序列化…键必须为字符串）——
# 统一把 IDictionary 递归转成 OrderedDictionary，数组防管道解包，避免 batch 步骤执行完后才在 Emit 处炸掉。
function ConvertTo-JsonSafe($v, [int]$depth = 0) {
  if ($null -eq $v) { return $null }
  if ($depth -gt 5) { return [string]$v }
  if ($v -is [System.Collections.IDictionary]) {
    $o = [ordered]@{}
    foreach ($k in $v.Keys) { $o.Add([string]$k, (ConvertTo-JsonSafe $v[$k] ($depth + 1))) }
    return $o
  }
  if ($v -is [System.Array]) {
    $arr = @($v | ForEach-Object { ConvertTo-JsonSafe $_ ($depth + 1) })
    return ,$arr
  }
  return $v
}

# 安全转 Int32：UIAutomation 对最小化/虚拟控件的矩形会返回 Infinity/NaN，直接 [int] 会抛异常。
function ToI32($v) {
  try {
    if ($null -eq $v) { return 0 }
    $d = [double]$v
    if ([double]::IsNaN($d) -or [double]::IsInfinity($d)) { return 0 }
    if ($d -gt 2147483647) { return 2147483647 }
    if ($d -lt -2147483648) { return -2147483648 }
    return [int]$d
  } catch { return 0 }
}

# —— 原生 API 一次编译：鼠标/键盘/窗口/DPI/进程名 ——
function Ensure-Native {
  if (-not ('CuNative' -as [type])) {
    Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Threading;
using System.Runtime.InteropServices;
using System.Text;
public static class CuNative {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx, dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit, Size = 40)] public struct INPUT { [FieldOffset(0)] public uint type; [FieldOffset(8)] public MOUSEINPUT mi; [FieldOffset(8)] public KEYBDINPUT ki; }
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, uint attr, ref RECT pv, int cb);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int max);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int h2, uint flags);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern bool IsHungAppWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint uCode, uint uMapType);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
  public const uint LD=0x02, LU=0x04, RD=0x08, RU=0x10, MD=0x20, MU=0x40, WHEEL=0x0800;
  // Freefall OUR_TAG：所有 AI 注入的键鼠事件在 dwExtraInfo 打上固定魔数，供 CuWatch 零歧义区分真人与 AI
  public const uint OUR_TAG = 0x05C7D1FE;
  private static INPUT KeyInp(ushort vk, ushort scan, uint flags) {
    INPUT i = new INPUT(); i.type = 1;
    i.ki = new KEYBDINPUT { wVk = vk, wScan = scan, dwFlags = flags, time = 0, dwExtraInfo = (IntPtr)OUR_TAG };
    return i;
  }
  private static INPUT MouseInp(uint flags, uint data) {
    INPUT i = new INPUT(); i.type = 0;
    i.mi = new MOUSEINPUT { dx = 0, dy = 0, mouseData = data, dwFlags = flags, time = 0, dwExtraInfo = (IntPtr)OUR_TAG };
    return i;
  }
  private static void SendBatch(System.Collections.Generic.List<INPUT> list) {
    int cb = Marshal.SizeOf(typeof(INPUT));
    for (int off = 0; off < list.Count; off += 64) {
      int n = Math.Min(64, list.Count - off);
      INPUT[] chunk = new INPUT[n];
      for (int j = 0; j < n; j++) chunk[j] = list[off + j];
      SendInput((uint)n, chunk, cb);
    }
  }
  public static void SendMouse(uint flags, int data) { SendInput(1, new INPUT[] { MouseInp(flags, (uint)data) }, Marshal.SizeOf(typeof(INPUT))); }
  public static void InjectMouse(uint flags, int data) { SendMouse(flags, data); }
  public static void InjectKey(byte vk, bool up) { SendInput(1, new INPUT[] { KeyInp(vk, 0, up ? 2u : 0u) }, Marshal.SizeOf(typeof(INPUT))); }
  // 组合键：先按下全部修饰键 → 依次点按主键 → 逆序松开修饰键，走 SendInput 硬件级注入（不用 SendKeys，支持 Win/命名键）
  public static void SendCombo(uint[] mods, uint[] keys) {
    foreach (var m in mods) SendInput(1, new INPUT[] { KeyInp((ushort)m, 0, 0u) }, Marshal.SizeOf(typeof(INPUT)));
    if (mods.Length > 0) Thread.Sleep(10);
    foreach (var k in keys) {
      SendInput(2, new INPUT[] { KeyInp((ushort)k, 0, 0u), KeyInp((ushort)k, 0, 2u) }, Marshal.SizeOf(typeof(INPUT)));
      if (keys.Length > 1) Thread.Sleep(8);
    }
    if (keys.Length > 0 && mods.Length > 0) Thread.Sleep(10);
    for (int i = mods.Length - 1; i >= 0; i--) SendInput(1, new INPUT[] { KeyInp((ushort)mods[i], 0, 2u) }, Marshal.SizeOf(typeof(INPUT)));
  }
  // KEYEVENTF_UNICODE：wScan 是完整 UTF-16 code unit（16 位），支持中文与 emoji 代理对，绝不碰剪贴板/输入法
  public static int SendUnicodeText(string s, bool newlineAsEnter) {
    if (string.IsNullOrEmpty(s)) return 0;
    int sent = 0;
    var list = new System.Collections.Generic.List<INPUT>();
    for (int i = 0; i < s.Length; i++) {
      char c = s[i];
      if (newlineAsEnter && (c == '\r' || c == '\n')) {
        if (c == '\r' && i + 1 < s.Length && s[i + 1] == '\n') i++;
        SendInput(2, new INPUT[] { KeyInp(0x0D, 0, 0u), KeyInp(0x0D, 0, 2u) }, Marshal.SizeOf(typeof(INPUT)));
        sent++; continue;
      }
      list.Add(KeyInp(0, (ushort)c, 0x0004u));
      list.Add(KeyInp(0, (ushort)c, 0x0006u));
      if (list.Count >= 128) { SendBatch(list); list.Clear(); sent += 64; }
    }
    if (list.Count > 0) { SendBatch(list); sent += list.Count / 2; }
    return sent;
  }
  public static void SendUnicodeChar(ushort code) {
    SendInput(2, new INPUT[] { KeyInp(0, code, 0x0004u), KeyInp(0, code, 0x0006u) }, Marshal.SizeOf(typeof(INPUT)));
  }
}
public static class CuImg {
  public static double DiffRatio(byte[] a, byte[] b) {
    if (a == null || b == null || a.Length != b.Length || a.Length == 0) return 0;
    long sum = 0;
    for (int i = 0; i < a.Length; i++) sum += Math.Abs(a[i] - b[i]);
    return (double)sum / (a.Length * 255.0);
  }
  // Freefall changed_rect：在 64×40 缩略图上求实质变化区域的包围盒 [x,y,w,h]（格坐标）与面积占比（0..1），
  // 供本地变化门控忽略光标闪烁（<2%）与同一区域的循环动画（视频/广告）。
  public static double[] DiffBox(byte[] a, byte[] b, int w, int h) {
    if (a == null || b == null || a.Length != b.Length || a.Length == 0 || w <= 0 || h <= 0) return new double[] { 0, 0, 0, 0, 0, 0 };
    long sum = 0; int minX = w, minY = h, maxX = -1, maxY = -1, cells = 0;
    for (int y = 0; y < h; y++) {
      for (int x = 0; x < w; x++) {
        int i = (y * w + x) * 3;
        int d = (Math.Abs(a[i] - b[i]) + Math.Abs(a[i+1] - b[i+1]) + Math.Abs(a[i+2] - b[i+2])) / 3;
        sum += d * 3;
        if (d >= 20) {
          cells++;
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
      }
    }
    double ratio = (double)sum / (a.Length * 255.0);
    double share = (double)cells / (w * h);
    return new double[] { ratio, maxX >= 0 ? minX : 0, maxX >= 0 ? minY : 0, maxX >= 0 ? maxX - minX + 1 : 0, maxX >= 0 ? maxY - minY + 1 : 0, share };
  }
  // 自定义单格亮度差门槛的变化格占比：64×40 缩略图细文字笔画均摊后单格差常为 12~19，默认 d>=20 会漏检打字变化
  public static double DiffShareAt(byte[] a, byte[] b, int w, int h, int minDelta) {
    if (a == null || b == null || a.Length != b.Length || a.Length == 0 || w <= 0 || h <= 0) return 0;
    int cells = 0;
    for (int y = 0; y < h; y++) {
      for (int x = 0; x < w; x++) {
        int i = (y * w + x) * 3;
        int d = (Math.Abs(a[i] - b[i]) + Math.Abs(a[i+1] - b[i+1]) + Math.Abs(a[i+2] - b[i+2])) / 3;
        if (d >= minDelta) cells++;
      }
    }
    return (double)cells / (w * h);
  }
  // LockBits 粗筛 + 精验的模板匹配：大图上找小图标约 20-60ms，不依赖任何第三方库
  public static System.Collections.Generic.List<int[]> Find(System.Drawing.Bitmap src, System.Drawing.Bitmap tpl, int tol, int maxN) {
    var res = new System.Collections.Generic.List<int[]>();
    if (tpl.Width > src.Width || tpl.Height > src.Height) return res;
    var sd = src.LockBits(new System.Drawing.Rectangle(0, 0, src.Width, src.Height), System.Drawing.Imaging.ImageLockMode.ReadOnly, System.Drawing.Imaging.PixelFormat.Format24bppRgb);
    var td = tpl.LockBits(new System.Drawing.Rectangle(0, 0, tpl.Width, tpl.Height), System.Drawing.Imaging.ImageLockMode.ReadOnly, System.Drawing.Imaging.PixelFormat.Format24bppRgb);
    try {
      int ss = sd.Stride, ts = td.Stride, tw = tpl.Width, th = tpl.Height;
      byte[] sb = new byte[ss * src.Height], tb = new byte[ts * th];
      Marshal.Copy(sd.Scan0, sb, 0, sb.Length);
      Marshal.Copy(td.Scan0, tb, 0, tb.Length);
      int[] px = { 0, tw - 1, tw / 2, tw - 1, 0 };
      int[] py = { 0, 0, th / 2, th - 1, th - 1 };
      for (int y = 0; y <= src.Height - th && res.Count < maxN; y += 2) {
        for (int x = 0; x <= src.Width - tw && res.Count < maxN; x += 2) {
          int row = y * ss + x * 3;
          bool ok = true;
          for (int k = 0; k < 5; k++) {
            int so = row + py[k] * ss + px[k] * 3, to = py[k] * ts + px[k] * 3;
            if (Math.Abs(sb[so] - tb[to]) > tol || Math.Abs(sb[so + 1] - tb[to + 1]) > tol || Math.Abs(sb[so + 2] - tb[to + 2]) > tol) { ok = false; break; }
          }
          if (!ok) continue;
          // 粗筛步长为 2，命中后做 3×3 邻域精修，确保奇数坐标也不漏
          for (int ry = Math.Max(0, y - 1); ry <= Math.Min(src.Height - th, y + 1); ry++) {
            for (int rx = Math.Max(0, x - 1); rx <= Math.Min(src.Width - tw, x + 1); rx++) {
              int rrow = ry * ss + rx * 3;
              bool rok = true;
              int step = Math.Max(1, th / 6);
              for (int yy = 0; yy < th && rok; yy += step) {
                int so2 = rrow + yy * ss, to2 = yy * ts;
                for (int xx = 0; xx < tw * 3; xx += 3) {
                  if (Math.Abs(sb[so2 + xx] - tb[to2 + xx]) > tol || Math.Abs(sb[so2 + xx + 1] - tb[to2 + xx + 1]) > tol || Math.Abs(sb[so2 + xx + 2] - tb[to2 + xx + 2]) > tol) { rok = false; break; }
                }
              }
              if (rok) {
                bool dup = false;
                for (int r = 0; r < res.Count; r++) {
                  if (Math.Abs(res[r][0] - rx) < tw / 2 && Math.Abs(res[r][1] - ry) < th / 2) { dup = true; break; }
                }
                if (!dup && res.Count < maxN) res.Add(new int[] { rx, ry });
              }
            }
          }
        }
      }
    } finally {
      src.UnlockBits(sd); tpl.UnlockBits(td);
    }
    return res;
  }
}
public static class CuHotkey {
  [StructLayout(LayoutKind.Sequential)] public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public CuNative.POINT pt; }
  [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
  [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr hWnd, int id);
  [DllImport("user32.dll")] static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);
  public static void Run(Action onPress) {
    // Ctrl+Alt+Esc，MOD_NOREPEAT 防止长按连发
    if (!RegisterHotKey(IntPtr.Zero, 0x4355, 0x0002 | 0x0001 | 0x4000, 0x1B)) return;
    MSG msg;
    try {
      while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {
        if (msg.message == 0x0312) { try { onPress(); } catch {} }
      }
    } finally { UnregisterHotKey(IntPtr.Zero, 0x4355); }
  }
}
public static class CuWinEvents {
  // OS 级窗口事件钩子（OUTOFCONTEXT 不注入目标进程）：窗口创建/显示/隐藏/销毁/焦点/改名 <5ms 推送，替代 OCR 轮询
  public delegate void WinEventProc(IntPtr hWinEventHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint dwEventThread, uint dwmsEventTime);
  [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr hmodWinEventProc, WinEventProc lpfnWinEventProc, uint idProcess, uint idThread, uint dwFlags);
  [StructLayout(LayoutKind.Sequential)] public struct WMSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public CuNative.POINT pt; }
  [DllImport("user32.dll")] static extern int GetMessage(out WMSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);
  static WinEventProc _proc;
  static Thread _thread;
  public static long LastTs = 0;
  public static long LastHwnd = 0;
  public static uint LastEvent = 0;
  public static int LastPid = 0;
  public static void Arm() {
    if (_thread != null && _thread.IsAlive) return;
    _thread = new Thread(Loop) { IsBackground = true };
    _thread.Start();
  }
  static void Loop() {
    _proc = OnEvent;
    if (SetWinEventHook(0x8000, 0x800C, IntPtr.Zero, _proc, 0, 0, 0) == IntPtr.Zero) return;
    WMSG msg;
    while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) { }
  }
  static void OnEvent(IntPtr hook, uint ev, IntPtr hwnd, int idObj, int idChild, uint tid, uint time) {
    if (idObj != 0 || hwnd == IntPtr.Zero) return;
    uint pid;
    CuNative.GetWindowThreadProcessId(hwnd, out pid);
    LastPid = (int)pid;
    LastHwnd = hwnd.ToInt64();
    LastEvent = ev;
    Interlocked.Exchange(ref LastTs, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
  }
}
public static class CuWatch {
  // 全局低级键鼠钩子：区分 AI 注入输入（INJECTED 标志）与真人物理输入，供 Takeover 自动暂停
  [StructLayout(LayoutKind.Sequential)] public struct WPOINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct MSLLHOOKSTRUCT { public WPOINT pt; public uint mouseData; public uint flags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KBDLLHOOKSTRUCT { public uint vkCode; public uint scanCode; public uint flags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct WMSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public WPOINT pt; }
  public delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int idHook, HookProc lpfn, IntPtr hMod, uint dwThreadId);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hhk);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] static extern int GetMessage(out WMSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);
  [DllImport("user32.dll")] static extern bool TranslateMessage(ref WMSG lpMsg);
  [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref WMSG lpMsg);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(WPOINT pt);

  static int[] _hostPids = new int[0];
  static volatile bool _armed = false;
  static int _pendingKind = 0;
  static long _lastAt = 0;
  public static long LastAiMoveMs = 0;
  public static void NoteAiMove() { Interlocked.Exchange(ref LastAiMoveMs, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()); }
  static int _lastX = -1, _lastY = -1;
  static uint _moveAccum = 0;
  static long _moveWinStart = 0;
  static IntPtr _kbHook = IntPtr.Zero, _msHook = IntPtr.Zero;
  static HookProc _kbProc, _msProc;
  static Thread _thread;

  public static void Arm() {
    _moveAccum = 0; _moveWinStart = 0; _lastX = -1; _lastY = -1;
    Interlocked.Exchange(ref _pendingKind, 0);
    _armed = true;
    if (_thread != null && _thread.IsAlive) return;
    _thread = new Thread(Loop);
    _thread.IsBackground = true;
    _thread.Start();
  }
  public static void Disarm() { _armed = false; _moveAccum = 0; _moveWinStart = 0; Interlocked.Exchange(ref _pendingKind, 0); }
  public static void SetHostPids(string csv) {
    if (String.IsNullOrEmpty(csv)) { _hostPids = new int[0]; return; }
    var parts = csv.Split(',');
    var list = new System.Collections.Generic.List<int>();
    foreach (var p in parts) { int v; if (Int32.TryParse(p.Trim(), out v) && v > 0) list.Add(v); }
    _hostPids = list.ToArray();
  }
  static bool PidIsHost(uint pid) {
    for (int i = 0; i < _hostPids.Length; i++) { if (_hostPids[i] == (int)pid) return true; }
    return false;
  }
  static bool IsHostForeground() {
    if (_hostPids.Length == 0) return false;
    IntPtr fg = GetForegroundWindow();
    if (fg == IntPtr.Zero) return false;
    uint pid; GetWindowThreadProcessId(fg, out pid);
    return PidIsHost(pid);
  }
  // 光标所在点（含 Skydive 悬浮窗覆盖在其它应用之上的情况）属于宿主进程族也算操作自家 UI，不判接管
  static bool IsHostPoint(WPOINT pt) {
    if (_hostPids.Length == 0) return false;
    if (IsHostForeground()) return true;
    IntPtr w = WindowFromPoint(pt);
    if (w == IntPtr.Zero) return false;
    uint pid; GetWindowThreadProcessId(w, out pid);
    return PidIsHost(pid);
  }
  public static bool IsArmed() { return _armed; }
  public static int Peek() { return _armed ? Thread.VolatileRead(ref _pendingKind) : 0; }
  public static int Consume() { _moveAccum = 0; _moveWinStart = 0; _lastX = -1; _lastY = -1; return Interlocked.Exchange(ref _pendingKind, 0); }
  public static long LastAt() { return Interlocked.Read(ref _lastAt); }
  public static string KindName(int k) {
    switch (k) { case 1: return "keyboard"; case 2: return "mouse_button"; case 3: return "mouse_wheel"; case 4: return "mouse_move"; default: return ""; }
  }
  public static void DebugFire(int kind) {
    if (!_armed) return;
    Interlocked.Exchange(ref _pendingKind, kind);
    Interlocked.Exchange(ref _lastAt, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
  }
  static void Loop() {
    _kbProc = KbCallback; _msProc = MsCallback;
    _kbHook = SetWindowsHookEx(13, _kbProc, IntPtr.Zero, 0);
    _msHook = SetWindowsHookEx(14, _msProc, IntPtr.Zero, 0);
    WMSG msg;
    try {
      while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) { TranslateMessage(ref msg); DispatchMessage(ref msg); }
    } finally {
      if (_kbHook != IntPtr.Zero) UnhookWindowsHookEx(_kbHook);
      if (_msHook != IntPtr.Zero) UnhookWindowsHookEx(_msHook);
      _kbHook = _msHook = IntPtr.Zero;
    }
  }
  static void Fire(int kind) {
    if (!_armed) return;
    Interlocked.Exchange(ref _pendingKind, kind);
    Interlocked.Exchange(ref _lastAt, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
  }
  static IntPtr KbCallback(int nCode, IntPtr wParam, IntPtr lParam) {
    if (nCode >= 0 && _armed) {
      int msg = wParam.ToInt32();
      if (msg == 0x0100 || msg == 0x0104) {
        KBDLLHOOKSTRUCT k = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
        if ((k.flags & 0x10) == 0 && k.dwExtraInfo.ToInt64() != 0x05C7D1FE && !IsHostForeground()) Fire(1);
      }
    }
    return CallNextHookEx(_kbHook, nCode, wParam, lParam);
  }
  static IntPtr MsCallback(int nCode, IntPtr wParam, IntPtr lParam) {
    if (nCode >= 0 && _armed) {
      int msg = wParam.ToInt32();
      MSLLHOOKSTRUCT m = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
      if ((m.flags & 0x01) == 0 && m.dwExtraInfo.ToInt64() != 0x05C7D1FE) {
        if (msg == 0x0201 || msg == 0x0204 || msg == 0x0207) {
          // 与键盘一致：在 SCODE 主窗口 / Skydive 悬浮窗内点按钮（发送、麦克风、模型下拉）属于操作自家 UI，不算接管
          if (!IsHostPoint(m.pt)) Fire(2);
        }
        else if (msg == 0x020A) { if (!IsHostPoint(m.pt)) Fire(3); }
        else if (msg == 0x0200) {
          // SetCursorPos 不带 OUR_TAG：AI 移动后 150ms 内的 WM_MOUSEMOVE 忽略，避免 drag/glide 自触发鼠标接管
          long nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
          if (nowMs - Interlocked.Read(ref LastAiMoveMs) < 150) { _lastX = -1; _lastY = -1; _moveAccum = 0; return CallNextHookEx(_msHook, nCode, wParam, lParam); }
          if (IsHostPoint(m.pt)) { _lastX = m.pt.X; _lastY = m.pt.Y; _moveAccum = 0; _moveWinStart = 0; return CallNextHookEx(_msHook, nCode, wParam, lParam); }
          // 位移累计只在 300ms 活跃窗内有效：慢速微移/手抖不会跨分钟累加越阈，快速真实拖动 >60px 立即判接管
          if (nowMs - _moveWinStart > 300) { _moveAccum = 0; _moveWinStart = nowMs; _lastX = m.pt.X; _lastY = m.pt.Y; return CallNextHookEx(_msHook, nCode, wParam, lParam); }
          if (_lastX >= 0) {
            int dx = Math.Abs(m.pt.X - _lastX), dy = Math.Abs(m.pt.Y - _lastY);
            if (dx + dy > 0 && dx + dy < 200) {
              _moveAccum += (uint)(dx + dy);
              if (_moveAccum > 60) { _moveAccum = 0; _moveWinStart = nowMs; Fire(4); }
            }
          }
          _lastX = m.pt.X; _lastY = m.pt.Y;
        }
      }
    }
    return CallNextHookEx(_msHook, nCode, wParam, lParam);
  }
}
// 缩略图快采：BitBlt 1:1 到缓存 DIB（不分配全屏 Bitmap、不逐像素 GetPixel），C# 内完成 64×40 采样与 4bit 指纹。
// 旧管线每次轮询 ~95ms（全屏 Bitmap + CopyFromScreen + 缩放 + 2560 次 GetPixel + 指纹 1200 次 GetPixel），
// 新管线一次 BitBlt + 纯托管采样 ~35ms；且与截图（ThumbFromBitmap）走同一采样算法，指纹跨管线一致（实测差异 0.015%）。
public static class CuThumb {
  [StructLayout(LayoutKind.Sequential)] struct BIH { public uint size; public int w; public int h; public ushort planes; public ushort bpp; public uint comp; public uint sizeImage; public int xppm; public int yppm; public uint clrUsed; public uint clrImp; }
  [StructLayout(LayoutKind.Sequential)] struct BI { public BIH h; [MarshalAs(UnmanagedType.ByValArray, SizeConst=1)] public uint[] colors; }
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);
  [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern IntPtr CreateDIBSection(IntPtr dc, ref BI bmi, uint usage, out IntPtr bits, IntPtr sec, uint off);
  [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr o);
  [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr d, int xd, int yd, int w, int h, IntPtr s, int xs, int ys, uint rop);
  static IntPtr sdc, mdc, dib, bits, old; static int bw = 0, bh = 0; static byte[] raw = new byte[0];
  static void Down(byte[] src, int stride, int w, int h, int bpp, byte[] rgb) {
    for (int ty = 0; ty < 40; ty++) {
      int sy = (ty * h + h / 2) / 40;
      for (int tx = 0; tx < 64; tx++) {
        int sx = (tx * w + w / 2) / 64;
        int r = 0, g = 0, b = 0, n = 0;
        for (int dy = -1; dy <= 1; dy++) {
          int yy = sy + dy; if (yy < 0) yy = 0; if (yy >= h) yy = h - 1;
          for (int dx = -1; dx <= 1; dx++) {
            int xx = sx + dx; if (xx < 0) xx = 0; if (xx >= w) xx = w - 1;
            int k = yy * stride + xx * bpp; b += src[k]; g += src[k + 1]; r += src[k + 2]; n++;
          }
        }
        int j = (ty * 64 + tx) * 3; rgb[j] = (byte)(r / n); rgb[j + 1] = (byte)(g / n); rgb[j + 2] = (byte)(b / n);
      }
    }
  }
  public static byte[] Grab(int ox, int oy, int w, int h) {
    byte[] rgb = new byte[64 * 40 * 3];
    if (w <= 0 || h <= 0) return rgb;
    if (sdc == IntPtr.Zero) sdc = GetDC(IntPtr.Zero);
    if (w != bw || h != bh) {
      mdc = CreateCompatibleDC(sdc);
      BI bi = new BI(); bi.h.size = 40; bi.h.w = w; bi.h.h = -h; bi.h.planes = 1; bi.h.bpp = 32; bi.h.comp = 0; bi.colors = new uint[1];
      dib = CreateDIBSection(mdc, ref bi, 0, out bits, IntPtr.Zero, 0);
      old = SelectObject(mdc, dib); raw = new byte[w * h * 4]; bw = w; bh = h;
    }
    if (!BitBlt(mdc, 0, 0, w, h, sdc, ox, oy, 0x00CC0020)) return rgb;
    Marshal.Copy(bits, raw, 0, raw.Length);
    Down(raw, w * 4, w, h, 4, rgb);
    return rgb;
  }
  public static byte[] ThumbFromBitmap(System.Drawing.Bitmap bmp) {
    int w = bmp.Width, h = bmp.Height;
    byte[] rgb = new byte[64 * 40 * 3];
    if (w <= 0 || h <= 0) return rgb;
    var d = bmp.LockBits(new System.Drawing.Rectangle(0, 0, w, h), System.Drawing.Imaging.ImageLockMode.ReadOnly, System.Drawing.Imaging.PixelFormat.Format32bppArgb);
    try {
      byte[] src = new byte[d.Stride * h]; Marshal.Copy(d.Scan0, src, 0, src.Length);
      Down(src, d.Stride, w, h, 4, rgb);
      return rgb;
    } finally { bmp.UnlockBits(d); }
  }
  public static byte[] FpFromRgb(byte[] rgb, int w, int h) {
    int tw = 40, th = 30; byte[] o = new byte[tw * th * 2]; int bi = 0;
    for (int ty = 0; ty < th; ty++) for (int tx = 0; tx < tw; tx++) {
      long sr = 0, sg = 0, sb = 0; int n = 0;
      int x0 = tx * w / tw, x1 = Math.Max(x0 + 1, (tx + 1) * w / tw), y0 = ty * h / th, y1 = Math.Max(y0 + 1, (ty + 1) * h / th);
      for (int y = y0; y < y1; y++) for (int x = x0; x < x1; x++) { int i = (y * w + x) * 3; sr += rgb[i]; sg += rgb[i + 1]; sb += rgb[i + 2]; n++; }
      int r = (int)(sr / n), g = (int)(sg / n), b = (int)(sb / n);
      o[bi++] = (byte)(((r >> 4) << 4) | (g >> 4)); o[bi++] = (byte)(((b >> 4) << 4) | (r & 15));
    }
    return o;
  }
}
'@
  }
  try { [void][CuNative]::SetProcessDpiAwarenessContext([IntPtr](-4)) }
  catch { try { [void][CuNative]::SetProcessDPIAware() } catch {} }
}

function Ensure-Forms {
  if (-not ('System.Windows.Forms.SendKeys' -as [type])) { Add-Type -AssemblyName System.Windows.Forms }
  Ensure-Drawing
}
function Ensure-Drawing {
  if (-not ('System.Drawing.Bitmap' -as [type])) { Add-Type -AssemblyName System.Drawing }
  if (-not ('System.Windows.Forms.Screen' -as [type])) { Add-Type -AssemblyName System.Windows.Forms }
}
function Ensure-UIA {
  if (-not ('System.Windows.Automation.AutomationElement' -as [type])) {
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
  }
}
# 40×30 缩略图 4bit/通道指纹（字节格式与 TS 侧 fpDiffRatio 约定一致）：对光标/时钟等小面积变化鲁棒，对窗口切换/跳转敏感
# 统一走 CuThumb：与 watch 轮询同一套 64×40 采样 + 40×30 4bit 指纹算法，跨管线指纹一致（实测差异 0.015%）
function Get-FpBytes([System.Drawing.Bitmap]$src) {
  $bytes = [byte[]]([CuThumb]::FpFromRgb([CuThumb]::ThumbFromBitmap($src), 64, 40))
  $sha = [System.Security.Cryptography.SHA1]::Create()
  $hash = $sha.ComputeHash($bytes)
  $sha.Dispose()
  return @{ fpdata = [Convert]::ToBase64String($bytes); fp = ([System.BitConverter]::ToString($hash) -replace '-', '').Substring(0, 24).ToLower() }
}

# 截图区域按虚拟桌面裁边（多屏左侧显示器坐标为负，不能钳到 0：否则左屏窗口会被截成主屏内容、原点也错）
function Get-CropRect([int]$x, [int]$y, [int]$w, [int]$h) {
  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $x2 = [Math]::Max($vs.X, $x); $y2 = [Math]::Max($vs.Y, $y)
  $r2 = [Math]::Min($vs.X + $vs.Width, $x + $w); $b2 = [Math]::Min($vs.Y + $vs.Height, $y + $h)
  return @{ x = $x2; y = $y2; w = [Math]::Max(0, $r2 - $x2); h = [Math]::Max(0, $b2 - $y2) }
}

# 包装 AI 光标移动：通知 CuWatch 忽略随后 150ms 的钩子 WM_MOUSEMOVE，避免 drag/glide 误判为真人移动鼠标
function Set-AiCursor([int]$x, [int]$y) {
  try { if ('CuWatch' -as [type]) { [CuWatch]::NoteAiMove() } } catch {}
  [void][CuNative]::SetCursorPos($x, $y)
}

# 可见窗口矩形：DWMWA_EXTENDED_FRAME_BOUNDS 剔除 Win10/11 左右下约 7~10px 不可见阴影边框
function Get-VisibleWindowRect([long]$h) {
  $r = New-Object CuNative+RECT
  $ok = $false
  try {
    if ([CuNative]::DwmGetWindowAttribute([IntPtr]$h, 9, [ref]$r, 16) -eq 0 -and ($r.R -gt $r.L) -and ($r.B -gt $r.T)) { $ok = $true }
  } catch {}
  if (-not $ok) { [void][CuNative]::GetWindowRect([IntPtr]$h, [ref]$r) }
  return $r
}

# 剪贴板备份/恢复：尽量保留文本、图片、文件列表，绝不把用户的非文本剪贴板清空成空字符串
function Backup-ClipboardData {
  try {
    $d = [System.Windows.Forms.Clipboard]::GetDataObject()
    if ($null -eq $d) { return $null }
    $bak = @{ hasText = $false; text = ''; hasImg = $false; img = $null; hasFiles = $false; files = $null }
    if ($d.GetDataPresent([System.Windows.Forms.DataFormats]::UnicodeText)) { $bak.hasText = $true; $bak.text = [string]$d.GetData([System.Windows.Forms.DataFormats]::UnicodeText) }
    elseif ($d.GetDataPresent([System.Windows.Forms.DataFormats]::Text)) { $bak.hasText = $true; $bak.text = [string]$d.GetData([System.Windows.Forms.DataFormats]::Text) }
    if ($d.GetDataPresent([System.Windows.Forms.DataFormats]::Bitmap)) { try { $bak.img = $d.GetData([System.Windows.Forms.DataFormats]::Bitmap); $bak.hasImg = ($null -ne $bak.img) } catch {} }
    if ($d.GetDataPresent([System.Windows.Forms.DataFormats]::FileDrop)) { try { $bak.files = $d.GetData([System.Windows.Forms.DataFormats]::FileDrop); $bak.hasFiles = ($null -ne $bak.files) } catch {} }
    return $bak
  } catch { return $null }
}
function Get-ValidatedFilePaths($raw) {
  $out = New-Object System.Collections.ArrayList
  if ($null -eq $raw) { return ,$out }
  foreach ($x in @($raw)) {
    $s = [string]$x
    if ($s -and $s.Trim()) {
      $f = $s.Trim()
      if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { throw "找不到文件：$f" }
      [void]$out.Add((Resolve-Path -LiteralPath $f).ProviderPath)
    }
  }
  return ,$out
}
function Set-ClipboardFileList($paths) {
  $sc = New-Object System.Collections.Specialized.StringCollection
  foreach ($p in @($paths)) { [void]$sc.Add([string]$p) }
  for ($try = 0; $try -lt 5; $try++) {
    try { [System.Windows.Forms.Clipboard]::SetFileDropList($sc); return $true } catch { Start-Sleep -Milliseconds 40 }
  }
  throw '剪贴板被其它程序占用，写入文件列表失败'
}
function Restore-ClipboardData($bak, [uint32]$seqAfterSet) {
  if ($null -eq $bak) { return }
  try {
    # 粘贴后若用户自己又复制了新内容（剪贴板序号变化），不覆盖用户的新复制
    if ([CuNative]::GetClipboardSequenceNumber() -ne $seqAfterSet) { return }
    $do = New-Object System.Windows.Forms.DataObject
    if ($bak.hasText) { $do.SetText([string]$bak.text) }
    if ($bak.hasImg -and $null -ne $bak.img) { $do.SetImage($bak.img) }
    if ($bak.hasFiles -and $null -ne $bak.files) { $do.SetFileDropList([string[]]$bak.files) }
    [System.Windows.Forms.Clipboard]::SetDataObject($do, $true)
  } catch {}
}

# 键名统一解析：支持自然语言（enter/tab/esc/f5/alt+tab/ctrl+shift+escape）、SendKeys（{ENTER}/^c/%F4）和 VK 名称
function Resolve-KeyVk([string]$name) {
  $raw = if ($null -eq $name) { '' } else { [string]$name }
  $k = $raw.Trim().ToLower().Trim([char[]]"{}")
  if (-not $k) { return 0 }
  $map = @{
    'enter'=0x0D; 'return'=0x0D; 'esc'=0x1B; 'escape'=0x1B; 'tab'=0x09; 'space'=0x20; 'spacebar'=0x20;
    'backspace'=0x08; 'back'=0x08; 'bksp'=0x08; 'delete'=0x2E; 'del'=0x2E; 'insert'=0x2D; 'ins'=0x2D;
    'home'=0x24; 'end'=0x23; 'pageup'=0x21; 'pgup'=0x21; 'pagedown'=0x22; 'pgdn'=0x22;
    'up'=0x26; 'uparrow'=0x26; 'down'=0x28; 'downarrow'=0x28; 'left'=0x25; 'leftarrow'=0x25; 'right'=0x27; 'rightarrow'=0x27;
    'shift'=0x10; 'lshift'=0xA0; 'rshift'=0xA1; 'ctrl'=0x11; 'control'=0x11; 'lctrl'=0xA2; 'rctrl'=0xA3; 'alt'=0x12; 'lmenu'=0xA4;
    'win'=0x5B; 'lwin'=0x5B; 'rwin'=0x5C; 'meta'=0x5B; 'cmd'=0x5B; 'super'=0x5B;
    'capslock'=0x14; 'caps'=0x14; 'numlock'=0x90; 'scrolllock'=0x91; 'printscreen'=0x2C; 'prtsc'=0x2C; 'pause'=0x13; 'apps'=0x5D; 'contextmenu'=0x5D;
    'f1'=0x70; 'f2'=0x71; 'f3'=0x72; 'f4'=0x73; 'f5'=0x74; 'f6'=0x75; 'f7'=0x76; 'f8'=0x77; 'f9'=0x78; 'f10'=0x79; 'f11'=0x7A; 'f12'=0x7B;
    'f13'=0x7C; 'f14'=0x7D; 'f15'=0x7E; 'f16'=0x7F; 'f17'=0x80; 'f18'=0x81; 'f19'=0x82; 'f20'=0x83; 'f21'=0x84; 'f22'=0x85; 'f23'=0x86; 'f24'=0x87
  }
  if ($map.ContainsKey($k)) { return [int]$map[$k] }
  if ($k.Length -eq 1) {
    $c = [int][char]$k[0]
    if ($c -ge 97 -and $c -le 122) { return ($c - 32) }
    if ($c -ge 48 -and $c -le 57) { return $c }
    $oem = @{ '-'=>0xBD; '_'=>0xBD; '='=>0xBB; '+'=>0xBB; ','=>0xBC; '.'=>0xBE; '/'=>0xBF; ';'=>0xBA; ':'=>0xBA; "'"=>0xDE; '"'=>0xDE; '['=>0xDB; ']'=>0xDD; '\'=>0xDC; '`'=>0xC0; '~'=>0xC0 }
    if ($oem.ContainsKey($k)) { return [int]$oem[$k] }
  }
  return 0
}
function Is-ModifierVk([int]$vk) {
  return ($vk -in @(0x10, 0xA0, 0xA1, 0x11, 0xA2, 0xA3, 0x12, 0xA4, 0x5B, 0x5C))
}
function Convert-KeySpec([string]$keysText, [bool]$ctrl, [bool]$alt, [bool]$shift, [bool]$win) {
  $mods = New-Object System.Collections.Generic.List[int]
  $main = New-Object System.Collections.Generic.List[int]
  $addMod = { param($vk) if ($vk -gt 0 -and -not $mods.Contains($vk)) { $mods.Add($vk) } }
  if ($ctrl) { & $addMod 0x11 }
  if ($alt) { & $addMod 0x12 }
  if ($shift) { & $addMod 0x10 }
  if ($win) { & $addMod 0x5B }
  $s = if ($null -eq $keysText) { '' } else { [string]$keysText }
  # 兼容 SendKeys 前缀修饰符 ^(ctrl) %(alt) +(shift) 及 {LWIN}/{LCONTROL} 形式
  $rest = $s
  while ($rest.Length -gt 0) {
    if ($rest[0] -eq '^') { & $addMod 0x11; $rest = $rest.Substring(1); continue }
    if ($rest[0] -eq '%') { & $addMod 0x12; $rest = $rest.Substring(1); continue }
    if ($rest[0] -eq '+') { & $addMod 0x10; $rest = $rest.Substring(1); continue }
    break
  }
  # 切分 '+'（花括号 {} 内的 + 视为普通键）并提取 {…} 组
  $tokens = New-Object System.Collections.Generic.List[string]
  $cur = ''
  $inBr = $false
  foreach ($ch in $rest.ToCharArray()) {
    if ($ch -eq '{') { $inBr = $true; $cur += $ch; continue }
    if ($ch -eq '}') { $inBr = $false; $cur += $ch; $tokens.Add($cur); $cur = ''; continue }
    if ($ch -eq '+' -and -not $inBr) { if ($cur.Trim()) { $tokens.Add($cur) }; $cur = ''; continue }
    $cur += $ch
  }
  if ($cur.Trim()) { $tokens.Add($cur) }
  if ($tokens.Count -eq 0 -and $s.Trim()) { $tokens.Add($s) }
  foreach ($t in $tokens) {
    $clean = $t.Trim()
    if ($clean -eq '') { continue }
    # 处理 SendKeys 组内组合如 {CTRL}A 或 "^%a"
    while ($clean.Length -gt 0 -and ($clean[0] -eq '^' -or $clean[0] -eq '%')) {
      if ($clean[0] -eq '^') { & $addMod 0x11 } else { & $addMod 0x12 }
      $clean = $clean.Substring(1)
    }
    $vk = Resolve-KeyVk $clean
    if ($vk -le 0) { continue }
    if (Is-ModifierVk $vk) { & $addMod $vk } else { $main.Add($vk) }
  }
  if ($main.Count -eq 0 -and $mods.Count -gt 0) {
    # 只给了纯修饰键（如 key(keys="shift")）：把最后一个修饰键当主键点按
    $m0 = $mods[$mods.Count - 1]; $mods.RemoveAt($mods.Count - 1); $main.Add($m0)
  }
  return [pscustomobject]@{ mods = [int[]]$mods.ToArray(); keys = [int[]]$main.ToArray() }
}
function Test-DangerousCombo($spec) {
  $m = @($spec.mods)
  $k = if ($spec.keys.Count -gt 0) { [int]$spec.keys[0] } else { 0 }
  $hasAlt = (@($m | Where-Object { $_ -in @(0x12, 0xA4, 0xA5) }).Count -gt 0)
  $hasWin = (@($m | Where-Object { $_ -in @(0x5B, 0x5C) }).Count -gt 0)
  $hasShift = (@($m | Where-Object { $_ -in @(0x10, 0xA0, 0xA1) }).Count -gt 0)
  if ($hasAlt -and $k -eq 0x73) { return '安全护栏已拦截 Alt+F4（关闭前台窗口）。确需执行请传 allow_dangerous=true，或改用 window op=close' }
  if ($hasWin -and $k -eq 0x4C) { return '安全护栏已拦截 Win+L（锁定电脑）。确需执行请传 allow_dangerous=true' }
  if ($hasShift -and $k -eq 0x2E) { return '安全护栏已拦截 Shift+Delete（永久删除）。确需执行请传 allow_dangerous=true' }
  return ''
}

# 最近一张「模型附图」的坐标系：原点（屏幕物理坐标）+ 缩放比（附图像素 → 屏幕物理像素）。
# click/move/scroll/drag 传 relative=true 时，x/y 按附图像素填写，经 Convert-RelativePoint 换算回屏幕坐标。
$script:LastShotOriginX = 0; $script:LastShotOriginY = 0
$script:LastShotScaleX = 1.0; $script:LastShotScaleY = 1.0
$script:LastShotModelW = 0; $script:LastShotModelH = 0
$script:LastShotHwnd = 0
$script:LastThumbFp = ''
function Convert-RelativePoint([int]$x, [int]$y) {
  $sx = [double]$(if ($script:LastShotScaleX) { $script:LastShotScaleX } else { 1.0 })
  $sy = [double]$(if ($script:LastShotScaleY) { $script:LastShotScaleY } else { 1.0 })
  $ox = [int]$(if ($null -ne $script:LastShotOriginX) { $script:LastShotOriginX } else { 0 })
  $oy = [int]$(if ($null -ne $script:LastShotOriginY) { $script:LastShotOriginY } else { 0 })
  return @([int][Math]::Round($ox + $x * $sx), [int][Math]::Round($oy + $y * $sy))
}

# 内存缩略图（不落地 PNG）：wait_change / 稳定等待轮询一次仅 ~35ms（旧管线全屏 CopyFromScreen + Bitmap 缩放 + 逐像素 GetPixel ~95ms）
function Get-ThumbRatio([int]$ox, [int]$oy, [int]$ow, [int]$oh, [byte[]]$prev) {
  Ensure-Drawing
  if ($ow -le 0 -or $oh -le 0) {
    $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $ox = $vs.X; $oy = $vs.Y; $ow = $vs.Width; $oh = $vs.Height
  }
  $cur = [byte[]]([CuThumb]::Grab($ox, $oy, $ow, $oh))
  # 同一次快采顺手产出 40×30 指纹（observe/watch 复用），纯托管计算 <1ms
  try { $script:LastThumbFp = [Convert]::ToBase64String([CuThumb]::FpFromRgb($cur, 64, 40)) } catch { $script:LastThumbFp = '' }
  if ($null -eq $prev) { return @{ ratio = 1.0; data = $cur; rect = @(0, 0, 64, 40); area = 1.0 } }
  $db = [CuImg]::DiffBox($cur, $prev, 64, 40)
  # 平均通道差（0~255 归一化）+ 脏矩形（64×40 格坐标）与实质变化面积占比（Freefall changed_rect）
  return @{ ratio = $db[0]; data = $cur; rect = @([int]$db[1], [int]$db[2], [int]$db[3], [int]$db[4]); area = $db[5] }
}
Ensure-Native

# PS5.1 无 ?? 运算符：从对象安全取字段，缺省给默认值
function PV($obj, [string]$key, $def) {
  if ($null -eq $obj) { return $def }
  if ($obj -is [System.Collections.IDictionary]) {
    if ($obj.Contains($key) -and $null -ne $obj[$key]) { return $obj[$key] }
    return $def
  }
  $v = $obj.PSObject.Properties[$key]
  if ($null -eq $v -or $null -eq $v.Value) { return $def }
  return $v.Value
}

function Get-CursorPos {
  $pt = New-Object CuNative+POINT
  [void][CuNative]::GetCursorPos([ref]$pt)
  return @($pt.X, $pt.Y)
}

function Get-TopWindows([string]$match = '') {
  $list = New-Object System.Collections.ArrayList
  $cb = [CuNative+EnumProc]{
    param($h, $l)
    if (-not [CuNative]::IsWindowVisible($h)) { return $true }
    $len = [CuNative]::GetWindowTextLength($h)
    if ($len -le 0) { return $true }
    $sb = New-Object System.Text.StringBuilder ($len + 2)
    [CuNative]::GetWindowText($h, $sb, $sb.Capacity) | Out-Null
    $t = $sb.ToString()
    if ([string]::IsNullOrWhiteSpace($t)) { return $true }
    if ($match -and $t -notlike "*$match*") { return $true }
    $r = New-Object CuNative+RECT
    [void][CuNative]::GetWindowRect($h, [ref]$r)
    $procId = [uint32]0
    [void][CuNative]::GetWindowThreadProcessId($h, [ref]$procId)
    $pname = $script:ProcNameCache[[string]$procId]
    if (-not $pname) {
      try { $pname = [System.Diagnostics.Process]::GetProcessById([int]$procId).ProcessName } catch { $pname = '' }
      if ($script:ProcNameCache.Count -lt 256) { $script:ProcNameCache[[string]$procId] = $pname }
    }
    [void]$list.Add([pscustomobject]@{
      hwnd = $h.ToInt64(); title = $t; pid = [int]$procId; process = $pname
      x = $r.L; y = $r.T; w = ($r.R - $r.L); h = ($r.B - $r.T)
      minimized = [bool][CuNative]::IsIconic($h)
      focused = ($h -eq [CuNative]::GetForegroundWindow())
    })
    return $true
  }
  [void][CuNative]::EnumWindows($cb, [IntPtr]::Zero)
  return $list
}

# 内核级登录状态探测（<2ms，不跨进程调 UIA/OCR，渲染进程卡死也不受影响）：
# 登录小窗关闭/隐藏，或同进程出现大尺寸非登录主窗口（>=700×450），即判定登录完成。
function Get-GateWindowState([long]$hwnd, [string]$match = '') {
  $gateRe = '登录|扫码|验证|安全|Login|Sign in'
  $pids = @()
  if ($hwnd -gt 0) {
    $h = [IntPtr]$hwnd
    if (-not [CuNative]::IsWindow($h) -or -not [CuNative]::IsWindowVisible($h)) {
      return @{ ok = $true; action = 'gate_state'; state = 'gate_closed'; hwnd = 0; title = '' }
    }
    $r = New-Object CuNative+RECT
    [void][CuNative]::GetWindowRect($h, [ref]$r)
    $w = $r.R - $r.L; $hh = $r.B - $r.T
    $sb = New-Object System.Text.StringBuilder 256
    [void][CuNative]::GetWindowText($h, $sb, 256)
    $title = $sb.ToString()
    $procId = [uint32]0
    [void][CuNative]::GetWindowThreadProcessId($h, [ref]$procId)
    if ($procId -gt 0) { $pids += [int]$procId }
    if ($w -ge 700 -and $hh -ge 450 -and $title -notmatch $gateRe) {
      return @{ ok = $true; action = 'gate_state'; state = 'main_window'; hwnd = $hwnd; title = $title }
    }
  }
  $wins = @(Get-TopWindows $match)
  if ($pids.Count -gt 0) { $wins = @($wins | Where-Object { $pids -contains $_.pid }) }
  $main = @($wins | Where-Object { -not $_.minimized -and $_.w -ge 700 -and $_.h -ge 450 -and $_.title -notmatch $gateRe -and $_.title -notmatch 'AIVoice|Kimi Code|WorkBuddy' } | Select-Object -First 1)
  if ($main.Count -gt 0) {
    return @{ ok = $true; action = 'gate_state'; state = 'main_window'; hwnd = $main[0].hwnd; title = $main[0].title }
  }
  return @{ ok = $true; action = 'gate_state'; state = 'waiting'; hwnd = $hwnd; title = '' }
}

function Get-WindowThreadProcessIdSafe([IntPtr]$h) {
  [uint32]$pidOut = 0
  [void][CuNative]::GetWindowThreadProcessId($h, [ref]$pidOut)
  return [int]$pidOut
}

# 单次窗口标题/类名/进程名读取：<1ms（纯 Win32 GetWindowText/GetClassName），不走 EnumWindows，不进 UIA
function Get-WindowMetaLite([long]$hwnd) {
  if ($hwnd -le 0) { return @{ title = ''; cls = ''; proc = '' } }
  $h = [IntPtr]$hwnd
  $sb = New-Object System.Text.StringBuilder 256
  [void][CuNative]::GetWindowText($h, $sb, $sb.Capacity)
  $csb = New-Object System.Text.StringBuilder 128
  try { [void][CuNative]::GetClassName($h, $csb, $csb.Capacity) } catch {}
  $procId = 0
  try { $procId = Get-WindowThreadProcessIdSafe $h } catch {}
  $pname = ''
  if ($procId -gt 0) {
    $key = [string]$procId
    $pname = $script:ProcNameCache[$key]
    if (-not $pname) {
      try { $pname = (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch {}
      if ($pname -and $script:ProcNameCache.Count -lt 256) { $script:ProcNameCache[$key] = $pname }
    }
  }
  return @{ title = $sb.ToString(); cls = $csb.ToString(); proc = $pname; pid = [int]$procId }
}

function Add-CuForegroundMeta([hashtable]$r, [long]$prevFg) {
  if (-not $r -or $r.ok -eq $false) { return $r }
  try {
    $fgPtr = [CuNative]::GetForegroundWindow()
    $fgNow = $(if ($fgPtr) { $fgPtr.ToInt64() } else { 0 })
    $m = Get-WindowMetaLite $fgNow
    $r['prev_fg_hwnd'] = $prevFg
    $r['after_fg_hwnd'] = $fgNow
    $r['after_fg_title'] = [string]$m.title
    $r['after_fg_proc'] = [string]$m.proc
    $r['after_fg_cls'] = [string]$m.cls
    $r['after_fg_pid'] = [int]$m.pid
    $r['after_is_dialog'] = ([string]$m.cls -eq '#32770')
    $r['fg_changed'] = ($prevFg -gt 0 -and $fgNow -gt 0 -and $prevFg -ne $fgNow)
  } catch {}
  return $r
}

# 窗口标题「独立词」匹配：查询词必须作为独立 token 出现（前后是空白/标点/边界），
# 防止「QQ」误命中「QQ邮箱」、『微信』误命中「企业微信」/「微信开发者工具」等相邻但不同的应用窗口。
function Test-TitleTokenMatch([string]$title, [string]$query) {
  $t = ([string]$title).Trim()
  $q = ([string]$query).Trim()
  if (-not $t -or -not $q) { return $false }
  if ($t -ieq $q) { return $true }
  $idx = 0
  while ($idx -lt $t.Length) {
    $hit = $t.IndexOf($q, $idx, [System.StringComparison]::OrdinalIgnoreCase)
    if ($hit -lt 0) { return $false }
    $beforeOk = $true; $afterOk = $true
    if ($hit -gt 0) { $beforeOk = -not ($t[$hit - 1] -match '[\p{L}\p{N}]') }
    $afterPos = $hit + $q.Length
    if ($afterPos -lt $t.Length) { $afterOk = -not ($t[$afterPos] -match '[\p{L}\p{N}]') }
    if ($beforeOk -and $afterOk) { return $true }
    $idx = $hit + 1
  }
  return $false
}

function Get-AppMainWindow([string]$appHint, [int]$knownPid = 0) {
  $leaf = (($appHint -replace '.*[\\/]', '') -replace '\.exe$', '').Trim()
  $pids = @()
  if ($knownPid -gt 0) {
    $kp = Get-Process -Id $knownPid -ErrorAction SilentlyContinue
    if ($null -ne $kp) { $pids += $knownPid }
  }
  if ($leaf) {
    $procs = @(Get-Process -Name $leaf -ErrorAction SilentlyContinue)
    foreach ($pr in $procs) { if ($pids -notcontains $pr.Id) { $pids += $pr.Id } }
  }
  if ($pids.Count -gt 0) {
    $wins = @(Get-TopWindows '' | Where-Object { $pids -contains $_.pid -and $_.w -ge 150 -and $_.h -ge 100 })
    if ($wins.Count -gt 0) {
      $best = @($wins | Sort-Object { $_.minimized }, { -not $_.focused }, { -($_.w * $_.h) } | Select-Object -First 1)
      return [IntPtr][long]$best[0].hwnd
    }
  }
  if ($leaf -and $leaf -notmatch '\.(bat|cmd|lnk)$') {
    $wins = @(Get-TopWindows '' | Where-Object { $_.process -notmatch '^(electron|AIVoice|SCODE|Kimi Code|Code|WindowsTerminal|cmd|powershell)$' -and $_.w -ge 150 -and $_.h -ge 100 -and ($_.process -ieq $leaf -or (Test-TitleTokenMatch $_.title $leaf)) })
    if ($wins.Count -gt 0) {
      $best = @($wins | Sort-Object { $_.minimized }, { -not $_.focused }, { -($_.w * $_.h) } | Select-Object -First 1)
      return [IntPtr][long]$best[0].hwnd
    }
  }
  return [IntPtr]::Zero
}

# SCODE/宿主进程链（daemon 祖先 + 按进程名）：Find-WindowHwnd 匹配窗口标题时必须排除宿主，
# 否则会话标题含关键词（如「打开我电脑的QQ…」）时，screenshot/ocr/tree(match=QQ) 会截到宿主自己。
$script:HostPids = $null
function Get-HostPids {
  if ($null -ne $script:HostPids) { return $script:HostPids }
  $set = @{}
  try {
    $cur = [System.Diagnostics.Process]::GetCurrentProcess().Id
    for ($i = 0; $i -lt 8 -and $cur -gt 0; $i++) {
      $set[$cur] = $true
      $p = Get-CimInstance Win32_Process -Filter "ProcessId=$cur" -ErrorAction SilentlyContinue
      $cur = if ($p) { [int]$p.ParentProcessId } else { 0 }
      if ($cur -le 4) { break }
    }
  } catch { }
  $script:HostPids = $set
  return $set
}

function Find-WindowHwnd([string]$match, [long]$hwnd = 0) {
  if ($hwnd -gt 0) { return [IntPtr]$hwnd }
  if (-not $match) { return [IntPtr]::Zero }
  $hostPids = Get-HostPids
  $notHost = { param($w) -not $hostPids.ContainsKey([int]$w.pid) -and $w.process -notmatch '^(electron|AIVoice|SCODE|Kimi Code|Code|WindowsTerminal|cmd|powershell|Windows PowerShell)$' }
  # 优先标题独立词命中（避免 match=QQ 抢到 QQ邮箱 窗口），没有时再退回子串包含
  $wins = @(Get-TopWindows '' | Where-Object { (& $notHost $_) -and (Test-TitleTokenMatch $_.title $match) })
  if ($wins.Count -eq 0) { $wins = @(Get-TopWindows $match | Where-Object { & $notHost $_ }) }
  if ($wins.Count -eq 0) { return [IntPtr]::Zero }
  $wins = @($wins | Sort-Object { -not ($_.title -ieq $match) }, { -not (Test-TitleTokenMatch $_.title $match) }, { -not $_.focused }, { $_.minimized })
  return [IntPtr][long]$wins[0].hwnd
}

# 最近一次 tree / annotate 提取到的控件缓存（daemon 内跨请求复用，支持 target='e3' 直接点/填）
$script:LastElements = @{}
$script:LastHwnd = 0
$script:LastSomHwnd = 0
$script:ProcNameCache = @{}

function Get-ElementPatterns($el) {
  $pats = New-Object System.Collections.ArrayList
  try {
    foreach ($p in $el.GetSupportedPatterns()) {
      $n = $p.ProgrammaticName
      if ($n -like 'Invoke*') { [void]$pats.Add('invoke') }
      elseif ($n -like 'Value*') { [void]$pats.Add('value') }
      elseif ($n -like 'Toggle*') { [void]$pats.Add('toggle') }
      elseif ($n -like 'ExpandCollapse*') { [void]$pats.Add('expand') }
      elseif ($n -like 'SelectionItem*') { [void]$pats.Add('select') }
      elseif ($n -like 'ScrollItem*') { [void]$pats.Add('scroll') }
    }
  } catch {}
  return @($pats)
}

# 快速读取基础属性（不做跨进程 pattern 查询，遍历大控件树时零额外 COM 开销）
function Read-ElementBasic($el) {
  $c = $el.Current
  $r = $c.BoundingRectangle
  $x = ToI32 $r.X; $y = ToI32 $r.Y; $w = ToI32 $r.Width; $h = ToI32 $r.Height
  $type = [string]$c.ControlType.ProgrammaticName
  if ($type -like 'ControlType.*') { $type = $type.Substring(12) }
  return [pscustomobject]@{
    el = $el; name = [string]$c.Name; type = $type; aid = [string]$c.AutomationId
    x = $x; y = $y; w = $w; h = $h; cx = ($x + [int]($w / 2)); cy = ($y + [int]($h / 2))
    enabled = [bool]$c.IsEnabled; offscreen = [bool]$c.IsOffscreen
    hwnd = [long](ToI32 $c.NativeWindowHandle)
  }
}

function Read-ElementInfo($el, [string]$id = '') {
  $b = Read-ElementBasic $el
  $pats = @(Get-ElementPatterns $el)
  return [pscustomobject]@{
    id = $id; el = $b.el; name = $b.name; type = $b.type; aid = $b.aid
    x = $b.x; y = $b.y; w = $b.w; h = $b.h; cx = $b.cx; cy = $b.cy
    enabled = $b.enabled; offscreen = $b.offscreen; hwnd = $b.hwnd; patterns = $pats
  }
}

# 跨进程 UIA 快读：CacheRequest 一次 RPC 带回属性+子节点，广度优先只下钻容器且限量 220 个，
# 避免 Electron/Qt 大窗口 FindAll(Descendants) 物化数千 DOM 节点 + 每控件 6 次 COM 往返卡死守护进程十几秒。
function Read-CachedBasic($cachedEl) {
  $name = [string]$cachedEl.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::NameProperty)
  $r = $cachedEl.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::BoundingRectangleProperty)
  if ($null -eq $r) { $r = [System.Windows.Rect]::Empty }
  $ct = $cachedEl.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::ControlTypeProperty)
  $type = if ($null -ne $ct) { [string]$ct.ProgrammaticName } else { '' }
  if ($type -like 'ControlType.*') { $type = $type.Substring(12) }
  $aid = [string]$cachedEl.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::AutomationIdProperty)
  $enabled = [bool]$cachedEl.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::IsEnabledProperty)
  $offscreen = [bool]$cachedEl.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::IsOffscreenProperty)
  $hwnd = ToI32 ($cachedEl.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::NativeWindowHandleProperty))
  $x = ToI32 $r.X; $y = ToI32 $r.Y; $w = ToI32 $r.Width; $h = ToI32 $r.Height
  return [pscustomobject]@{
    el = $cachedEl; name = $name; type = $type; aid = $aid
    x = $x; y = $y; w = $w; h = $h; cx = ($x + [int]($w / 2)); cy = ($y + [int]($h / 2))
    enabled = $enabled; offscreen = $offscreen; hwnd = [long]$hwnd
  }
}

function Get-CachedDescendants($rootEl, [int]$maxNodes = 320, [int]$budgetMs = 1500, [ref]$allTextRef = $null) {
  # CacheRequest 批量缓存广度优先遍历：不限制容器白名单（List/Tree/DataGrid/MenuItem 等子树都能进），
  # 保留带 AutomationId/交互类型的无名图标按钮，同时收集全量可见文本供本地断言/等待匹配（不受前 60 控件裁剪影响）。
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $cr = New-Object System.Windows.Automation.CacheRequest
  $cr.TreeScope = [System.Windows.Automation.TreeScope]::Element -bor [System.Windows.Automation.TreeScope]::Children
  [void]$cr.Add([System.Windows.Automation.AutomationElement]::NameProperty)
  [void]$cr.Add([System.Windows.Automation.AutomationElement]::BoundingRectangleProperty)
  [void]$cr.Add([System.Windows.Automation.AutomationElement]::ControlTypeProperty)
  [void]$cr.Add([System.Windows.Automation.AutomationElement]::AutomationIdProperty)
  [void]$cr.Add([System.Windows.Automation.AutomationElement]::IsEnabledProperty)
  [void]$cr.Add([System.Windows.Automation.AutomationElement]::IsOffscreenProperty)
  [void]$cr.Add([System.Windows.Automation.AutomationElement]::NativeWindowHandleProperty)
  $queue = New-Object System.Collections.Queue
  $queue.Enqueue($rootEl)
  $list = New-Object System.Collections.ArrayList
  $names = New-Object System.Collections.Generic.List[string]
  $visited = 0
  $interactive = @('Edit', 'Document', 'Button', 'CheckBox', 'RadioButton', 'ComboBox', 'ListItem', 'TabItem', 'MenuItem', 'Hyperlink', 'TreeItem', 'DataItem', 'Slider', 'SplitButton', 'ScrollBar', 'HeaderItem')
  $noDescend = @('Text', 'Image', 'Separator')
  $cacheScope = $cr.Activate()
  try {
    while ($queue.Count -gt 0 -and $list.Count -lt $maxNodes) {
      if ($sw.ElapsedMilliseconds -gt $budgetMs) { break }
      $parent = $queue.Dequeue()
      try { $children = $parent.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition) } catch { continue }
      foreach ($ch in $children) {
        if ($sw.ElapsedMilliseconds -gt $budgetMs -or $visited -gt 1500) { break }
        $visited++
        $b = $null
        try { $b = Read-CachedBasic $ch } catch { continue }
        if (-not [string]::IsNullOrWhiteSpace($b.name) -and $names.Count -lt 800) { $names.Add($b.name) }
        $visOk = ($b.w -gt 0 -and $b.h -gt 0) -or ($b.offscreen -and $b.type -in @('ListItem', 'MenuItem'))
        if ($visOk -and ($b.name.Length -gt 0 -or $b.aid.Length -gt 0 -or $interactive -contains $b.type)) {
          [void]$list.Add($ch)
        }
        if ($noDescend -notcontains $b.type -and $list.Count -lt $maxNodes) { $queue.Enqueue($ch) }
      }
    }
  } finally {
    $cacheScope.Dispose()
  }
  if ($null -ne $allTextRef) { $allTextRef.Value = ($names -join "`n") }
  return $list
}

# 同名控件消歧：优先 aid 精确匹配，其次 name 精确匹配；多个同名控件（如每行「删除」按钮）取离缓存中心点最近的那个
function Select-MatchElement($all, [string]$aid, [string]$name, [double]$cx = 0, [double]$cy = 0) {
  $byAid = New-Object System.Collections.ArrayList
  $byName = New-Object System.Collections.ArrayList
  foreach ($el in $all) {
    $b = $null
    try { $b = Read-CachedBasic $el } catch { continue }
    if ($aid -and $b.aid -eq $aid) { [void]$byAid.Add(@{ el = $el; b = $b }) }
    if ($name -and $b.name -eq $name) { [void]$byName.Add(@{ el = $el; b = $b }) }
  }
  $pool = if ($byAid.Count -gt 0) { $byAid } else { $byName }
  if ($pool.Count -eq 0) { return $null }
  if ($pool.Count -eq 1 -or ($cx -eq 0 -and $cy -eq 0)) { return $pool[0].el }
  $best = $pool[0].el; $bestD = [double]::MaxValue
  foreach ($c in $pool) {
    $d = [Math]::Abs([double]$c.b.cx - $cx) + [Math]::Abs([double]$c.b.cy - $cy)
    if ($byAid.Count -gt 0 -and $name -and $c.b.name -ne $name) { $d += 100000 }
    if ($d -lt $bestD) { $bestD = $d; $best = $c.el }
  }
  return $best
}

function Get-ControlTypeRank([string]$t) {
  switch ($t) {
    'Edit' { return 0 }; 'Document' { return 0 }; 'Button' { return 1 }; 'ComboBox' { return 2 }; 'CheckBox' { return 3 }
    'RadioButton' { return 4 }; 'TabItem' { return 5 }; 'MenuItem' { return 6 }; 'Hyperlink' { return 7 }
    'ListItem' { return 8 }; 'TreeItem' { return 9 }; 'Slider' { return 10 }
    'Text' { return 20 }; 'Pane' { return 30 }; default { return 15 }
  }
}

# UIA 隔离执行池：Electron/Chromium 应用（QQ NT 等）渲染进程繁忙时 UIA 可能阻塞十几秒，
# 放到独立 Runspace 并设 2500ms 硬超时，超时自动降级窗口 OCR，守护进程主线程永不卡死。
$script:UiaPool = $null
$script:UiaPoolGen = 0
$script:UiaInFlight = New-Object System.Collections.ArrayList
$script:UiaFnDefsText = ''
$script:LastUiaMetaOut = $null
$script:LastElementMeta = @{}
$script:TableMetaByHwnd = @{}
$script:TableSeq = 0

function Invoke-UiaIsolated([string]$body, [object[]]$argList, [int]$timeoutMs = 2500, [string]$paramDecl = 'param([long]$hwnd, [string]$role)') {
  # 完成项回收；超时项 BeginStop 异步取消并保留在 InFlight 计数中，只有 runspace 真结束才释放池槽位。
  # 当前池的未完成占用达到池宽（4）时立即新建干净池并异步关闭旧池——两个卡死 UIA 不会永久毒死整个 daemon。
  for ($i = $script:UiaInFlight.Count - 1; $i -ge 0; $i--) {
    $e = $script:UiaInFlight[$i]
    if ($e.async.IsCompleted) {
      try { [void]$e.ps.EndInvoke($e.async) } catch {}
      try { $e.ps.Dispose() } catch {}
      $script:UiaInFlight.RemoveAt($i)
    }
  }
  if ($null -eq $script:UiaPool) {
    $script:UiaPool = [runspacefactory]::CreateRunspacePool(1, 4)
    $script:UiaPool.Open()
    $script:UiaPoolGen++
  }
  $curPending = 0
  foreach ($e in $script:UiaInFlight) { if ($e.poolGen -eq $script:UiaPoolGen) { $curPending++ } }
  if ($curPending -ge 4) {
    try { [void]$script:UiaPool.BeginClose() } catch { try { $script:UiaPool.Dispose() } catch {} }
    $script:UiaPool = [runspacefactory]::CreateRunspacePool(1, 4)
    $script:UiaPool.Open()
    $script:UiaPoolGen++
  }
  if (-not $script:UiaFnDefsText) {
    $fnDefs = foreach ($fn in @('ToI32', 'Read-CachedBasic', 'Get-CachedDescendants', 'Get-ControlTypeRank', 'Select-MatchElement')) {
      "function $fn { " + (Get-Item "function:$fn").Definition + " }"
    }
    $script:UiaFnDefsText = ($fnDefs -join "`n")
  }
  $code = $paramDecl + "`nAdd-Type -AssemblyName UIAutomationClient`n" + $script:UiaFnDefsText + "`n" + $body
  $ps = [powershell]::Create()
  $ps.RunspacePool = $script:UiaPool
  [void]$ps.AddScript($code)
  foreach ($a in $argList) { [void]$ps.AddArgument($a) }
  $async = $ps.BeginInvoke()
  $entry = [pscustomobject]@{ ps = $ps; async = $async; poolGen = $script:UiaPoolGen }
  [void]$script:UiaInFlight.Add($entry)
  if ($async.AsyncWaitHandle.WaitOne($timeoutMs)) {
    try {
      $res = $ps.EndInvoke($async)
      [void]$script:UiaInFlight.Remove($entry)
      $ps.Dispose()
      if ($res -and $res.Count -gt 0) { return $res[0] }
      return $null
    } catch {
      [void]$script:UiaInFlight.Remove($entry)
      try { $ps.Dispose() } catch {}
      return $null
    }
  }
  try { [void]$ps.BeginStop() } catch {}
  return $null
}

function Invoke-UIAOpIsolated([long]$hwnd, [string]$aid, [string]$name, [string]$op, [string]$value = '', [double]$cx = 0, [double]$cy = 0) {
  if ($hwnd -le 0 -or (-not $aid -and -not $name)) { return $null }
  $body = @'
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NativeWindowHandleProperty, [int]$hwnd)
$winEl = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
if ($null -eq $winEl) { return @{ ok = $false; not_found = $true } }
$all = Get-CachedDescendants $winEl 320 1500
$targetEl = Select-MatchElement $all $aid $name $cx $cy
if ($null -eq $targetEl) { return @{ ok = $false; not_found = $true } }
$b = Read-CachedBasic $targetEl
if ($b.offscreen) {
  try { $sp = $targetEl.GetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern); if ($null -ne $sp) { $sp.ScrollIntoView() } } catch {}
}
switch ($op) {
  'invoke' { $p = $targetEl.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern); if ($null -ne $p) { $p.Invoke(); return @{ ok = $true; op = 'invoke'; name = $b.name; cx = $b.cx; cy = $b.cy } } }
  'set_value' {
    $p = $targetEl.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    if ($null -ne $p) {
      if ($p.Current.IsReadOnly) { return @{ ok = $false; readonly = $true; name = $b.name; cx = $b.cx; cy = $b.cy } }
      $p.SetValue($value); return @{ ok = $true; op = 'set_value'; name = $b.name; cx = $b.cx; cy = $b.cy }
    }
  }
  'toggle' { $p = $targetEl.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern); if ($null -ne $p) { $p.Toggle(); return @{ ok = $true; op = 'toggle'; name = $b.name; cx = $b.cx; cy = $b.cy } } }
  'expand' { $p = $targetEl.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern); if ($null -ne $p) { $p.Expand(); return @{ ok = $true; op = 'expand'; name = $b.name; cx = $b.cx; cy = $b.cy } } }
  'collapse' { $p = $targetEl.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern); if ($null -ne $p) { $p.Collapse(); return @{ ok = $true; op = 'collapse'; name = $b.name; cx = $b.cx; cy = $b.cy } } }
  'select' { $p = $targetEl.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern); if ($null -ne $p) { $p.Select(); return @{ ok = $true; op = 'select'; name = $b.name; cx = $b.cx; cy = $b.cy } } }
  'focus' { $targetEl.SetFocus(); return @{ ok = $true; op = 'focus'; name = $b.name; cx = $b.cx; cy = $b.cy } }
}
return @{ ok = $false; unsupported = $true; name = $b.name; cx = $b.cx; cy = $b.cy; offscreen = $b.offscreen; type = $b.type }
'@
  return Invoke-UiaIsolated $body @($hwnd, $aid, $name, $op, $value, [double]$cx, [double]$cy) 2000 'param([long]$hwnd, [string]$aid, [string]$name, [string]$op, [string]$value, [double]$cx, [double]$cy)'
}

function Invoke-UIAReadTextIsolated([long]$hwnd, [string]$aid = '', [string]$name = '', [bool]$firstEditor = $false, [double]$cx = 0, [double]$cy = 0) {
  if ($hwnd -le 0) { return $null }
  $body = @'
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NativeWindowHandleProperty, [int]$hwnd)
$winEl = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
if ($null -eq $winEl) { return $null }
$all = Get-CachedDescendants $winEl 320 1500
$targetEl = $null
if ($firstEditor) {
  foreach ($el in $all) { $b0 = Read-CachedBasic $el; if ($b0.type -in @('Edit', 'Document')) { $targetEl = $el; break } }
} else {
  $targetEl = Select-MatchElement $all $aid $name $cx $cy
}
if ($null -eq $targetEl) { return $null }
$b2 = Read-CachedBasic $targetEl
$txt = ''
$vp = $targetEl.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
if ($null -ne $vp) { $txt = $vp.Current.Value }
else {
  $tp = $targetEl.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern)
  if ($null -ne $tp) { $txt = $tp.DocumentRange.GetText(50000) } else { $txt = $b2.name }
}
return @{ ok = $true; name = $b2.name; text = $txt }
'@
  return Invoke-UiaIsolated $body @($hwnd, $aid, $name, $firstEditor, [double]$cx, [double]$cy) 2000 'param([long]$hwnd, [string]$aid, [string]$name, [bool]$firstEditor, [double]$cx, [double]$cy)'
}

function Invoke-WindowTreeIsolated([long]$targetHwnd, [string]$prole = '', [int]$timeoutMs = 2500) {
  $body = @'
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NativeWindowHandleProperty, [int]$hwnd)
$winEl = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
if ($null -eq $winEl) { return @{ ok = $false; error = "UIA 找不到窗口句柄 $hwnd" } }
$txtBuf = ''
$all = Get-CachedDescendants $winEl 320 1500 ([ref]$txtBuf)
$out = New-Object System.Collections.ArrayList
foreach ($el in $all) {
  if ($out.Count -ge 180) { break }
  $b = Read-CachedBasic $el
  if ($b.offscreen -and $b.type -notin @('MenuItem', 'TabItem')) { continue }
  if ($role -and $b.type -notlike "*$role*") { continue }
  $rank = Get-ControlTypeRank $b.type
  [void]$out.Add([pscustomobject]@{
    name = $b.name; type = $b.type; aid = $b.aid
    x = $b.x; y = $b.y; w = $b.w; h = $b.h; cx = $b.cx; cy = $b.cy
    enabled = $b.enabled; offscreen = $b.offscreen; rank = $rank; el = $el
  })
}
$sorted = @($out | Sort-Object rank, y, x | Select-Object -First 60)
$swP = [System.Diagnostics.Stopwatch]::StartNew()
$pub = New-Object System.Collections.ArrayList
for ($i = 0; $i -lt $sorted.Count; $i++) {
  $it = $sorted[$i]
  $pats = @()
  if ($swP.ElapsedMilliseconds -lt 500) {
    try {
      $pats = @($it.el.GetSupportedPatterns() | ForEach-Object {
        $n = $_.ProgrammaticName
        if ($n -like 'Invoke*') { 'invoke' } elseif ($n -like 'Value*') { 'value' } elseif ($n -like 'Toggle*') { 'toggle' } elseif ($n -like 'ExpandCollapse*') { 'expand' } elseif ($n -like 'SelectionItem*') { 'select' } elseif ($n -like 'ScrollItem*') { 'scroll' }
      } | Where-Object { $_ })
    } catch {}
  }
  [void]$pub.Add([pscustomobject]@{ id = "e$($i + 1)"; name = $it.name; type = $it.type; aid = $it.aid; x = $it.x; y = $it.y; w = $it.w; h = $it.h; cx = $it.cx; cy = $it.cy; enabled = $it.enabled; offscreen = $it.offscreen; patterns = $pats })
}
$txtShort = if ($txtBuf.Length -gt 16000) { $txtBuf.Substring(0, 16000) } else { $txtBuf }
return @{ ok = $true; mode = 'window'; hwnd = $hwnd; window = $winEl.Current.Name; count = $pub.Count; items = @($pub.ToArray()); all_text = $txtShort; uia_ms = $sw.ElapsedMilliseconds }
'@
  $res = Invoke-UiaIsolated $body @($targetHwnd, $prole) $timeoutMs
  if ($null -eq $res) { return @{ ok = $false; uia_slow = $true; hwnd = $targetHwnd; count = 0; items = @(); all_text = '' } }
  return $res
}

function Select-ForegroundWindowElement {
  Ensure-UIA
  $fg = [CuNative]::GetForegroundWindow()
  if ($fg -eq [IntPtr]::Zero) { return [System.Windows.Automation.AutomationElement]::RootElement }
  $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NativeWindowHandleProperty, [int]$fg.ToInt64())
  $el = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
  if ($null -ne $el) { return $el }
  return [System.Windows.Automation.AutomationElement]::RootElement
}

# Freefall stale_target 重校验：按缓存控件编号执行前，在隔离池里实时重读一次该控件。
# 控件消失/改名（弹窗遮挡、页面跳转）抛 stale_target 交还模型刷新；仅位置微移则刷新中心点坐标自愈。
function Find-ElementMetaIsolated([long]$hwnd, [string]$target, [string]$aid = '', [int]$timeoutMs = 1200) {
  if ($hwnd -le 0) { return $null }
  $body = @'
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NativeWindowHandleProperty, [int]$hwnd)
$winEl = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
if ($null -eq $winEl) { return @{ ok = $false } }
$all = Get-CachedDescendants $winEl 400 1100
$hitEl = $null
if ($target) {
  foreach ($el in $all) { $b = Read-CachedBasic $el; if ($b.name -eq $target) { $hitEl = $el; break } }
  if ($null -eq $hitEl) { foreach ($el in $all) { $b = Read-CachedBasic $el; if ($b.name -like "*$target*" -and $b.w -gt 0) { $hitEl = $el; break } } }
} elseif ($aid) {
  foreach ($el in $all) { $b = Read-CachedBasic $el; if ($b.aid -eq $aid) { $hitEl = $el; break } }
}
if ($null -eq $hitEl) { return @{ ok = $false } }
$b = Read-CachedBasic $hitEl
return @{ ok = $true; name = $b.name; type = $b.type; aid = $b.aid; x = $b.x; y = $b.y; w = $b.w; h = $b.h; cx = $b.cx; cy = $b.cy; enabled = $b.enabled; offscreen = $b.offscreen }
'@
  return Invoke-UiaIsolated $body @($hwnd, $target, $aid) $timeoutMs 'param([long]$hwnd, [string]$target, [string]$aid)'
}

function Resolve-Element([string]$target, [string]$aid = '', [long]$hwnd = 0, [string]$tableId = '') {
  Ensure-UIA
  if ($target -match '^#\d+$') { $target = 'e' + $target.Substring(1) }
  $key = if ($target) { $target.ToLower() } else { '' }
  $mhw = if ($hwnd -gt 0) { $hwnd } elseif ($script:LastHwnd -gt 0) { [long]$script:LastHwnd } else { [CuNative]::GetForegroundWindow().ToInt64() }
  if ($key -and $script:LastElements.ContainsKey($key)) {
    $info = $script:LastElements[$key]
    if (-not ($hwnd -gt 0 -and $script:LastSomHwnd -gt 0 -and [long]$script:LastSomHwnd -ne $hwnd)) { return $info }
  }
  $metaMap = $script:LastElementMeta
  if ($hwnd -gt 0 -and $script:TableMetaByHwnd.ContainsKey([string]$hwnd)) {
    $metaMap = $script:TableMetaByHwnd[[string]$hwnd].items
  }
  if ($key -and $metaMap -and $metaMap.ContainsKey($key)) {
    $m = $metaMap[$key]
    if ($tableId -and $m.table_id -and $m.table_id -ne $tableId) {
      throw "stale_target: 控件表已更新（请求表 $tableId，当前表 $($m.table_id)），请按最新 #编号 选择控件"
    }
    $scopeHwnd = if ($hwnd -gt 0) { $hwnd } elseif ($m.PSObject.Properties['scope_hwnd'] -and $m.scope_hwnd) { [long]$m.scope_hwnd } else { $mhw }
    return [pscustomobject]@{ id = $m.id; el = $null; name = $m.name; type = $m.type; aid = $m.aid; x = $m.x; y = $m.y; w = $m.w; h = $m.h; cx = $m.cx; cy = $m.cy; enabled = $m.enabled; offscreen = [bool]$m.offscreen; hwnd = $scopeHwnd; patterns = $m.patterns; from_cache = $true }
  }
  if (-not $target -and -not $aid) { return $null }
  $hit = Find-ElementMetaIsolated ([long]$mhw) $target $aid 1200
  if ($hit -and $hit.ok) {
    return [pscustomobject]@{ id = 'search'; el = $null; name = $hit.name; type = $hit.type; aid = $hit.aid; x = $hit.x; y = $hit.y; w = $hit.w; h = $hit.h; cx = $hit.cx; cy = $hit.cy; enabled = $hit.enabled; offscreen = [bool]$hit.offscreen; hwnd = $mhw; patterns = @(); from_cache = $false }
  }
  return $null
}

function Invoke-PhysicalClick([int]$x, [int]$y, [int]$button, [int]$clicks) {
  Set-AiCursor $x $y
  Start-Sleep -Milliseconds 25
  $down = if ($button -eq 1) { [CuNative]::RD } elseif ($button -eq 2) { [CuNative]::MD } else { [CuNative]::LD }
  $up   = if ($button -eq 1) { [CuNative]::RU } elseif ($button -eq 2) { [CuNative]::MU } else { [CuNative]::LU }
  for ($i = 0; $i -lt [Math]::Max(1, $clicks); $i++) {
    [CuNative]::InjectMouse($down, 0)
    Start-Sleep -Milliseconds 18
    [CuNative]::InjectMouse($up, 0)
    if ($clicks -gt 1) { Start-Sleep -Milliseconds 70 }
  }
}

function Invoke-UIAOp($info, [string]$op, [string]$value = '') {
  Ensure-UIA
  $script:LastUiaMetaOut = $null
  if ($null -eq $info) { throw '控件不存在，请先调 tree(match=窗口名) 获取编号' }
  if ($null -eq $info.el) {
    $r = Invoke-UIAOpIsolated ([long]$info.hwnd) ([string]$info.aid) ([string]$info.name) $op $value ([double]($info.cx)) ([double]($info.cy))
    $script:LastUiaMetaOut = $r
    if ($r -and $r.ok) { return [string]$r.op }
    return $null
  }
  $el = $info.el
  try {
    $scroll = $el.GetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern)
    if ($null -ne $scroll -and $info.offscreen) { try { $scroll.ScrollIntoView() } catch {} }
  } catch {}
  switch ($op) {
    'invoke' {
      $p = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
      if ($null -ne $p) { $p.Invoke(); return 'invoke' }
      return $null
    }
    'set_value' {
      $p = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
      if ($null -ne $p) { if ($p.Current.IsReadOnly) { throw "控件只读，无法填值" }; $p.SetValue($value); return 'set_value' }
      return $null
    }
    'toggle' {
      $p = $el.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
      if ($null -ne $p) { $p.Toggle(); return 'toggle' }
      return $null
    }
    'expand' {
      $p = $el.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
      if ($null -ne $p) { $p.Expand(); return 'expand' }
      return $null
    }
    'collapse' {
      $p = $el.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
      if ($null -ne $p) { $p.Collapse(); return 'collapse' }
      return $null
    }
    'select' {
      $p = $el.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
      if ($null -ne $p) { $p.Select(); return 'select' }
      return $null
    }
    'focus' {
      $el.SetFocus(); return 'focus'
    }
    default { return $null }
  }
}

function Save-ScreenPng([string]$outPath, [int]$capX, [int]$capY, [int]$capW, [int]$capH, [bool]$annotate = $false) {
  Ensure-Drawing
  $bmp = New-Object System.Drawing.Bitmap($capW, $capH)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen((New-Object System.Drawing.Point($capX, $capY)), [System.Drawing.Point]::Empty, $bmp.Size)

  # 增量截图指纹：在画光标/标注之前，先对原始画面生成 40×30 缩略图的像素摘要。
  # 缩略图对光标移动、时钟跳动等小面积变化不敏感；对窗口切换、页面跳转等真实变化敏感。
  $thumbFp = ''
  try { $fpr = Get-FpBytes $bmp; $script:LastFpBytes = $fpr.fpdata; $thumbFp = $fpr.fp } catch { $thumbFp = ''; $script:LastFpBytes = '' }

  $marked = New-Object System.Collections.ArrayList
  if ($annotate) {
    $script:LastElements = @{}
    $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(220, 30, 120, 255), 2)
    $font = New-Object System.Drawing.Font('Arial', 9, [System.Drawing.FontStyle]::Bold)
    $badge = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(235, 30, 120, 255))
    $i = 0
    try {
      $fg = $null
      $targetHwnd = if ($script:LastShotHwnd -gt 0) { [IntPtr]$script:LastShotHwnd } else { [CuNative]::GetForegroundWindow() }
      if ($targetHwnd -ne [IntPtr]::Zero) {
        $wcond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NativeWindowHandleProperty, [int]$targetHwnd.ToInt64())
        $fg = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $wcond)
      }
      if ($null -ne $fg) {
        $all = Get-CachedDescendants $fg 120
        $script:LastHwnd = [long]$targetHwnd.ToInt64()
        $script:LastSomHwnd = [long]$targetHwnd.ToInt64()
        foreach ($el in $all) {
          if ($i -ge 20) { break }
          $b = Read-ElementBasic $el
          if ($b.offscreen -or $b.w -lt 6 -or $b.h -lt 6) { continue }
          # 跳过覆盖几乎整个窗口的容器节点（Chromium/Electron 的 Chrome Legacy Window / Document）：画成大框会诱导模型点窗口中心
          if ($b.w -ge ($capW * 0.85) -and $b.h -ge ($capH * 0.85)) { continue }
          $rank = Get-ControlTypeRank $b.type
          if ($rank -gt 12) { continue }
          $info = Read-ElementInfo $el ''
          if ($info.patterns.Count -eq 0) { continue }
          $i++
          $info.id = "s$i"
          $script:LastElements[$info.id.ToLower()] = $info
          $bx = $info.x - $capX; $by = $info.y - $capY
          $g.DrawRectangle($pen, $bx, $by, $info.w, $info.h)
          $g.FillRectangle($badge, $bx, [Math]::Max(0, $by - 16), 22, 16)
          $g.DrawString([string]$i, $font, [System.Drawing.Brushes]::White, $bx + 3, [Math]::Max(0, $by - 16))
          [void]$marked.Add([pscustomobject]@{ id = $info.id; name = $info.name; type = $info.type; x = $info.x; y = $info.y; w = $info.w; h = $info.h })
        }
      }
    } catch {}
    $pen.Dispose(); $font.Dispose(); $badge.Dispose()
  }

  # 鼠标位置画小准星（在截图范围内时），模型能直接看到当前光标在哪
  $cp = Get-CursorPos
  $mx = $cp[0] - $capX; $my = $cp[1] - $capY
  if ($mx -ge -20 -and $mx -le ($capW + 20) -and $my -ge -20 -and $my -le ($capH + 20)) {
    $penC = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(230, 255, 60, 60), 2)
    $g.DrawEllipse($penC, $mx - 9, $my - 9, 18, 18)
    $g.DrawLine($penC, $mx - 14, $my, $mx + 14, $my)
    $g.DrawLine($penC, $mx, $my - 14, $mx, $my + 14)
    $penC.Dispose()
  }
  $g.Dispose()

  $dir = [System.IO.Path]::GetDirectoryName($outPath)
  if ($dir -and -not [System.IO.Directory]::Exists($dir)) { [void][System.IO.Directory]::CreateDirectory($dir) }
  $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  return @{ width = $capW; height = $capH; cursor_x = $cp[0]; cursor_y = $cp[1]; elements = @($marked); fp = $thumbFp; fpdata = $script:LastFpBytes }
}

# 真人接管检测：返回 '' 或接管类型（keyboard/mouse_button/mouse_wheel/mouse_move）
function Test-Takeover {
  try {
    $k = [CuWatch]::Peek()
    if ($k -gt 0) { [void][CuWatch]::Consume(); return [CuWatch]::KindName($k) }
  } catch {}
  return ''
}

# 缩放 JPEG 帧：preview=960px 面板实时直播（不进模型）；model=1280px 喂给视觉模型（比全屏 PNG 省 60%+ 编码与 prefill）
function Save-JpegFrame([string]$tag, [int]$maxW = 1280, [int]$quality = 70, [int]$rx = -99999, [int]$ry = 0, [int]$rw = 0, [int]$rh = 0, [bool]$writeFile = $true) {
  Ensure-Drawing
  if ($rw -gt 0 -and $rh -gt 0) {
    $b = [pscustomobject]@{ X = $rx; Y = $ry; Width = $rw; Height = $rh }
  } else {
    $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
  }
  if ($b.Width -le 0 -or $b.Height -le 0) { throw '截图区域尺寸无效' }
  # 复用抓屏/缩放 Bitmap 与 Graphics、缓存 JPEG 编码器，单帧不再反复分配全屏 Bitmap 和两次编码
  if ($null -eq $script:JpegCapBmp -or $script:JpegCapW -ne $b.Width -or $script:JpegCapH -ne $b.Height) {
    try { if ($script:JpegCapGfx) { $script:JpegCapGfx.Dispose() } } catch {}
    try { if ($script:JpegCapBmp) { $script:JpegCapBmp.Dispose() } } catch {}
    $script:JpegCapBmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height)
    $script:JpegCapGfx = [System.Drawing.Graphics]::FromImage($script:JpegCapBmp)
    $script:JpegCapW = $b.Width; $script:JpegCapH = $b.Height
  }
  $src = $script:JpegCapBmp
  $script:JpegCapGfx.CopyFromScreen([int]$b.X, [int]$b.Y, 0, 0, $src.Size)
  $dstW = [Math]::Min($maxW, $b.Width)
  $dstH = [int][Math]::Max(1, [Math]::Round($b.Height * ($dstW / $b.Width)))
  $dst = $src
  if ($dstW -ne $b.Width -or $dstH -ne $b.Height) {
    if ($null -eq $script:JpegDstBmp -or $script:JpegDstW -ne $dstW -or $script:JpegDstH -ne $dstH) {
      try { if ($script:JpegDstGfx) { $script:JpegDstGfx.Dispose() } } catch {}
      try { if ($script:JpegDstBmp) { $script:JpegDstBmp.Dispose() } } catch {}
      $script:JpegDstBmp = New-Object System.Drawing.Bitmap($dstW, $dstH)
      $script:JpegDstGfx = [System.Drawing.Graphics]::FromImage($script:JpegDstBmp)
      $script:JpegDstGfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::Bilinear
      $script:JpegDstW = $dstW; $script:JpegDstH = $dstH
    }
    $script:JpegDstGfx.DrawImage($src, 0, 0, $dstW, $dstH)
    $dst = $script:JpegDstBmp
  }
  if (-not $script:JpegCodec) {
    $script:JpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
  }
  if ($null -eq $script:JpegEP -or $script:JpegLastQ -ne $quality) {
    try { if ($script:JpegEP) { $script:JpegEP.Dispose() } } catch {}
    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$quality)
    $script:JpegEP = $ep; $script:JpegLastQ = $quality
  }
  $ms = New-Object System.IO.MemoryStream
  try { $dst.Save($ms, $script:JpegCodec, $script:JpegEP); $bytes = $ms.ToArray() } finally { $ms.Dispose() }
  $b64 = [Convert]::ToBase64String($bytes)
  $out = $null
  if ($writeFile) {
    $uniq = if ($tag -eq 'live') { 'latest' } else { [Guid]::NewGuid().ToString('N').Substring(0, 8) }
    $out = Join-Path $env:TEMP ("aivoice-cu\frame_${tag}_${uniq}.jpg")
    $dir = [System.IO.Path]::GetDirectoryName($out)
    if ($dir -and -not [System.IO.Directory]::Exists($dir)) { [void][System.IO.Directory]::CreateDirectory($dir) }
    [System.IO.File]::WriteAllBytes($out, $bytes)
    $nowClean = Get-Date
    if (-not $script:LastJpegClean -or ($nowClean - $script:LastJpegClean).TotalMinutes -ge 5) {
      $script:LastJpegClean = $nowClean
      try {
        $expire = $nowClean.AddMinutes(-15)
        Get-ChildItem -Path $dir -Filter 'frame_*.jpg' -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -lt $expire } | Remove-Item -Force -ErrorAction SilentlyContinue
      } catch {}
    }
  }
  return @{ path = $out; b64 = $b64; width = $dstW; height = $dstH; origin_x = $b.X; origin_y = $b.Y; mime = 'image/jpeg' }
}

# PrintWindow 直抓目标窗口自身位图（不受置顶悬浮球/其它遮挡窗口覆盖影响，也不按 VirtualScreen 夹紧而裁掉顶部标题栏）。
# 返回 $null 时调用方回退普通屏幕像素截图。
function Save-WindowPrintJpeg([long]$hwnd, [int]$maxW = 1280, [int]$quality = 68) {
  Ensure-Drawing
  if ($hwnd -le 0) { return $null }
  try {
    if (-not ('CuPwCap' -as [type])) {
      Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CuPwCap {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
}
'@
    }
    if ([CuPwCap]::IsIconic([IntPtr]$hwnd)) { return $null }
    $wr = Get-VisibleWindowRect $hwnd
    $fw = [int]($wr.R - $wr.L); $fh = [int]($wr.B - $wr.T)
    if ($fw -lt 40 -or $fh -lt 40) { return $null }
    $src = New-Object System.Drawing.Bitmap($fw, $fh)
    $g = [System.Drawing.Graphics]::FromImage($src)
    $hdc = $g.GetHdc()
    $ok = [CuPwCap]::PrintWindow([IntPtr]$hwnd, $hdc, 2)
    if (-not $ok) { $ok = [CuPwCap]::PrintWindow([IntPtr]$hwnd, $hdc, 0) }
    $g.ReleaseHdc($hdc)
    $g.Dispose()
    if (-not $ok) { $src.Dispose(); return $null }
    $c0 = $src.GetPixel([int]($fw / 2), [int]($fh / 2))
    $sameAll = $true
    foreach ($py in @(0.1, 0.3, 0.5, 0.7, 0.9)) {
      foreach ($px in @(0.1, 0.3, 0.5, 0.7, 0.9)) {
        $c = $src.GetPixel([int]($fw * $px), [int]($fh * $py))
        if ($c.R -ne $c0.R -or $c.G -ne $c0.G -or $c.B -ne $c0.B) { $sameAll = $false; break }
      }
      if (-not $sameAll) { break }
    }
    if ($sameAll) { $src.Dispose(); return $null }
    $dstW = [Math]::Min($maxW, $fw)
    $dstH = [int][Math]::Max(1, [Math]::Round($fh * ($dstW / $fw)))
    $dst = $src
    $dstBmp = $null
    if ($dstW -ne $fw -or $dstH -ne $fh) {
      $dstBmp = New-Object System.Drawing.Bitmap($dstW, $dstH)
      $gd = [System.Drawing.Graphics]::FromImage($dstBmp)
      $gd.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::Bilinear
      $gd.DrawImage($src, 0, 0, $dstW, $dstH)
      $gd.Dispose()
      $dst = $dstBmp
    }
    if (-not $script:JpegCodec) { $script:JpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1 }
    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$quality)
    $ms = New-Object System.IO.MemoryStream
    try { $dst.Save($ms, $script:JpegCodec, $ep); $bytes = $ms.ToArray() } finally { $ms.Dispose(); $ep.Dispose(); if ($dstBmp) { $dstBmp.Dispose() }; $src.Dispose() }
    return @{ b64 = [Convert]::ToBase64String($bytes); width = $dstW; height = $dstH; phys_w = $fw; phys_h = $fh; origin_x = [int]$wr.L; origin_y = [int]$wr.T }
  } catch { return $null }
}

# 任务目标窗口锁定（跨显示器防串屏，通用不写死软件）：focus_app/launch/activate 成功时记录目标 hwnd。
# 后续默认观察/截图锁定目标窗口所在屏幕与矩形，即使前台被另一台显示器上的窗口抢走也不串屏；
# 但若前台切到的是目标同一进程的新窗口/弹窗（模态对话框、设置窗）或归属目标 root owner 的弹窗，则跟随弹窗（不裁掉应用新弹窗）。
$script:TargetHwnd = 0
function Resolve-TargetCaptureHwnd([long]$explicitHwnd = 0, [string]$scope = '') {
  if ($explicitHwnd -gt 0) { return [IntPtr]$explicitHwnd }
  if ($scope -eq 'full') { return [IntPtr]::Zero }
  $fg = [CuNative]::GetForegroundWindow()
  $th = [IntPtr][long]$script:TargetHwnd
  if ($th -eq [IntPtr]::Zero) { return $fg }
  if (-not [CuNative]::IsWindow($th) -or [CuNative]::IsIconic($th)) { return $fg }
  if ($fg -eq $th) { return $fg }
  if ($fg -eq [IntPtr]::Zero) { return $th }
  $thPid = [uint32]0; [void][CuNative]::GetWindowThreadProcessId($th, [ref]$thPid)
  $fgPid = [uint32]0; [void][CuNative]::GetWindowThreadProcessId($fg, [ref]$fgPid)
  if ($thPid -ne 0 -and $fgPid -eq $thPid) { return $fg }
  if ([CuNative]::GetAncestor($fg, 3) -eq $th) { return $fg }
  return $th
}

# 模型附图统一出口（observe / watch 用）：优先锁定当前任务目标窗口（无目标时才用前台窗口局部），避免整屏缩略图里
# 目标控件只占几十像素或跨屏串台；缩到 ≤maxW 宽 JPEG，并同步登记 LastShot 原点+缩放比供 relative=true 精确换算。
function Get-ModelFrame([string]$tag, [int]$maxW = 1280, [int]$quality = 72, [int]$fx = [int]::MinValue, [int]$fy = 0, [int]$fw = 0, [int]$fh = 0, [long]$hwnd = 0) {
  Ensure-Drawing
  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  if ($fx -eq [int]::MinValue) {
    $fgh = Resolve-TargetCaptureHwnd 0 ''
    if ($fgh -ne [IntPtr]::Zero) {
      $r = Get-VisibleWindowRect ([long]$fgh)
      if (($r.R - $r.L) -ge 200 -and ($r.B - $r.T) -ge 150) {
        $c = Get-CropRect $r.L $r.T ($r.R - $r.L) ($r.B - $r.T)
        $fx = $c.x; $fy = $c.y; $fw = $c.w; $fh = $c.h; $hwnd = [long]$fgh
      }
    }
  }
  if ($fw -le 0 -or $fh -le 0) { $fx = $vs.X; $fy = $vs.Y; $fw = $vs.Width; $fh = $vs.Height; $hwnd = 0 }
  $m = Save-JpegFrame $tag $maxW $quality $fx $fy $fw $fh
  $script:LastShotOriginX = $fx; $script:LastShotOriginY = $fy
  $script:LastShotScaleX = $(if ($m.width -lt $fw) { $fw / $m.width } else { 1.0 })
  $script:LastShotScaleY = $(if ($m.height -lt $fh) { $fh / $m.height } else { 1.0 })
  $script:LastShotModelW = $m.width; $script:LastShotModelH = $m.height
  $script:LastShotHwnd = $hwnd
  return @{ path = $m.path; b64 = $m.b64; width = $m.width; height = $m.height; src_x = $fx; src_y = $fy; src_w = $fw; src_h = $fh; hwnd = $hwnd }
}

function Save-TakeoverFrame([string]$reason) {
  Ensure-Drawing
  $out = Join-Path $env:TEMP ('aivoice-cu\takeover_' + $reason + '.png')
  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $full = Save-ScreenPng $out $vs.X $vs.Y $vs.Width $vs.Height $false
  return @{ path = $out; width = $full.width; height = $full.height; origin_x = $vs.X; origin_y = $vs.Y; cursor_x = $full.cursor_x; cursor_y = $full.cursor_y; fpdata = $full.fpdata }
}

function New-TakeoverResult([string]$action, [string]$kind, [int]$doneSteps = -1) {
  # 中断路径只抓一次 JPEG（复用缓存编码器与 Bitmap，~30~50ms），不再现存全屏 PNG + 二次抓屏编码（旧路径 ~300ms）
  $m = Save-JpegFrame 'takeover_model' 1280 70
  $cp = Get-CursorPos
  $ret = @{
    ok = $false; action = $action; interrupted = 'human_takeover'; takeover_kind = $kind
    path = $m.path; model_path = $m.path; model_b64 = $m.b64
    width = $m.width; height = $m.height; origin_x = $m.origin_x; origin_y = $m.origin_y
    cursor_x = $cp[0]; cursor_y = $cp[1]
    error = "检测到用户手动操作了电脑（$kind），已立即中断后续动作"
  }
  if ($doneSteps -ge 0) { $ret['done'] = $doneSteps }
  return $ret
}

# 突破 Windows 前台锁的稳健激活：先还原窗口，模拟一次 Alt 解除前台限制，再置前台并校验
function Set-ForegroundWindowRobust([IntPtr]$h) {
  if ($h -eq [IntPtr]::Zero) { return $false }
  for ($try = 0; $try -lt 3; $try++) {
    # 只有最小化窗口才 SW_RESTORE：直接对最大化窗口调 SW_RESTORE 会把它还原成非最大化尺寸
    if ([CuNative]::IsIconic($h)) { [void][CuNative]::ShowWindow($h, 9) }
    if ($try -gt 0) {
      # 第一轮直接 SetForegroundWindow 优先（不产生额外 Alt 键副作用）；失败后再用 Alt 解锁前台
      [CuNative]::InjectKey(0x12, $false)
      [CuNative]::InjectKey(0x12, $true)
    }
    [void][CuNative]::SetForegroundWindow($h)
    [void][CuNative]::BringWindowToTop($h)
    Start-Sleep -Milliseconds (40 + $try * 50)
    if ([CuNative]::GetForegroundWindow() -eq $h) { return $true }
  }
  return ([CuNative]::GetForegroundWindow() -eq $h)
}

# 轻量焦点守卫：目标窗口自身或其拥有的弹窗/模态子窗在前台都算归属正确，避免抢回弹窗焦点或误拦截
function Assert-WindowFocus([long]$hwnd) {
  if ($hwnd -le 0) { return $true }
  $h = [IntPtr]$hwnd
  $fg = [CuNative]::GetForegroundWindow()
  if ($fg -eq $h -or [CuNative]::GetAncestor($fg, 3) -eq $h) { return $true }
  [void](Set-ForegroundWindowRobust $h)
  $fg2 = [CuNative]::GetForegroundWindow()
  return ($fg2 -eq $h -or [CuNative]::GetAncestor($fg2, 3) -eq $h)
}

# 本地准实时感知：高频缩略图监测画面，加载稳定即刻返回；期间用户接管立即中断
function Wait-ScreenSettled([int]$ox, [int]$oy, [int]$ow, [int]$oh, [int]$timeoutMs = 1500, [int]$stableMs = 180, [int]$quietMs = 350, [int]$modelW = 1280, [int]$modelQ = 72, [bool]$alwaysFrame = $false, [double]$minChange = 0.005, [byte[]]$baselineBytes = $null, [bool]$textMode = $false) {
  Ensure-Drawing
  if ($ow -le 0 -or $oh -le 0) {
    $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $ox = $b.X; $oy = $b.Y; $ow = $b.Width; $oh = $b.Height
  }
  $first = Get-ThumbRatio $ox $oy $ow $oh $null
  $prev = $first.data
  $t0 = [System.Diagnostics.Stopwatch]::StartNew()
  $changed = $false; $maxRatio = 0.0; $maxRatioPre = 0.0; $lastChangeAt = 0; $reason = 'timeout'
  $minBase = [Math]::Max(0.003, $minChange * 4.0)
  # 动作前基线帧对比：瞬间完成并静止的写动作（秒开弹窗、秒打字）在观察起点画面已变化，必须对比动作前基线才不会漏报 changed
  $shareThresh = if ($textMode) { 0.001 } else { 0.0012 }
  if ($baselineBytes -and $first.data.Length -eq $baselineBytes.Length) {
    try {
      $db0 = [CuImg]::DiffBox($first.data, $baselineBytes, 64, 40)
      $sh0 = [CuImg]::DiffShareAt($first.data, $baselineBytes, 64, 40, 12)
      if ($db0[0] -gt $maxRatioPre) { $maxRatioPre = $db0[0] }
      if ($db0[0] -ge $minBase -or $sh0 -ge $shareThresh) { $changed = $true; $lastChangeAt = 0 }
    } catch {}
  }
  $interval = 35
  # Freefall _already_changing：记录本次等待中反复变化的脏矩形；同一包围盒内持续循环动画（视频/广告）
  # 连续命中 3 次且未扩散到新区域时，视为背景动画不再阻塞 stable（否则 observe 每次都白等满超时）。
  $animRects = New-Object System.Collections.ArrayList
  $animHits = 0
  $lastRect = @()
  $lastArea = 0.0
  while ($t0.ElapsedMilliseconds -lt $timeoutMs) {
    $tk = Test-Takeover
    if ($tk) { return (New-TakeoverResult 'watch' $tk) }
    $s = Get-ThumbRatio $ox $oy $ow $oh $prev
    $prev = $s.data
    if ($s.ratio -gt $maxRatio) { $maxRatio = $s.ratio }
    if ($s.rect.Count -eq 4 -and $s.rect[2] -gt 0) { $lastRect = $s.rect; $lastArea = $s.area }
    # 同时对比「上一帧」（突变）与「动作前基线帧」（淡入/渐进动画累计变化），避免下拉框淡入每步都低于阈值而漏检
    $ratioBase = 0.0; $ratioPre = 0.0; $sharePre = 0.0
    try { if ($s.data.Length -eq $first.data.Length) { $ratioBase = [CuImg]::DiffRatio($s.data, $first.data) } } catch {}
    try { if ($baselineBytes -and $s.data.Length -eq $baselineBytes.Length) { $dbPre = [CuImg]::DiffBox($s.data, $baselineBytes, 64, 40); $ratioPre = $dbPre[0]; $sharePre = [CuImg]::DiffShareAt($s.data, $baselineBytes, 64, 40, 12); if ($ratioPre -gt $maxRatioPre) { $maxRatioPre = $ratioPre } } } catch {}
    if ($s.ratio -ge $minChange -or $ratioBase -ge $minBase -or $ratioPre -ge $minBase -or $sharePre -ge $shareThresh) {
      $changed = $true
      $isBgAnim = $false
      if ($s.rect.Count -eq 4 -and $s.rect[2] -gt 0) {
        $inKnown = $false
        foreach ($r in $animRects) {
          if ($r -and $r.Count -eq 4 -and $s.rect[0] -ge ($r[0] - 2) -and $s.rect[1] -ge ($r[1] - 2) -and ($s.rect[0] + $s.rect[2]) -le ($r[0] + $r[2] + 2) -and ($s.rect[1] + $s.rect[3]) -le ($r[1] + $r[3] + 2)) { $inKnown = $true; break }
        }
        if ($inKnown) { $animHits++ } else { [void]$animRects.Add(@($s.rect)); $animHits = 0 }
        if ($animHits -ge 3) { $isBgAnim = $true }
      }
      if (-not $isBgAnim) { $lastChangeAt = $t0.ElapsedMilliseconds }
    } elseif ($changed -and ($t0.ElapsedMilliseconds - $lastChangeAt) -ge $stableMs) {
      $reason = 'stable'; break
    } elseif (-not $changed -and $t0.ElapsedMilliseconds -ge $quietMs) {
      Start-Sleep -Milliseconds 60
      $s2 = Get-ThumbRatio $ox $oy $ow $oh $prev
      $rb2 = 0.0; $rp2 = 0.0; $shp2 = 0.0
      try { if ($s2.data.Length -eq $first.data.Length) { $rb2 = [CuImg]::DiffRatio($s2.data, $first.data) } } catch {}
      try { if ($baselineBytes -and $s2.data.Length -eq $baselineBytes.Length) { $db2 = [CuImg]::DiffBox($s2.data, $baselineBytes, 64, 40); $rp2 = $db2[0]; $shp2 = [CuImg]::DiffShareAt($s2.data, $baselineBytes, 64, 40, 12); if ($rp2 -gt $maxRatioPre) { $maxRatioPre = $rp2 } } } catch {}
      if ($s2.ratio -ge $minChange -or $rb2 -ge $minBase -or $rp2 -ge $minBase -or $shp2 -ge $shareThresh) { $changed = $true; $lastChangeAt = $t0.ElapsedMilliseconds; continue }
      $reason = 'unchanged'; break
    }
    Start-Sleep -Milliseconds $interval
  }
  $t0.Stop()
  if ($reason -eq 'timeout' -and $changed) { $reason = 'timeout_after_change' }
  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  # 指纹必须覆盖整个虚拟桌面（与 screenshot 的指纹同口径）：局部区域轮询时补一次整屏缩略图
  if (-not $alwaysFrame -and ($ox -ne $vs.X -or $oy -ne $vs.Y -or $ow -ne $vs.Width -or $oh -ne $vs.Height)) { try { [void](Get-ThumbRatio 0 0 0 0 $null) } catch {} }
  $cp = Get-CursorPos
  $screenRect = @()
  if ($lastRect.Count -eq 4) {
    $screenRect = @([int]($ox + $lastRect[0] * $ow / 64), [int]($oy + $lastRect[1] * $oh / 40), [int]($lastRect[2] * $ow / 64), [int]($lastRect[3] * $oh / 40))
  }
  # 不再落整屏 PNG（4480×1600 编码 ~330ms，且模型此前拿到的是整屏缩略图而非目标窗口）：
  # 光标走 GetCursorPos，指纹取自轮询缩略图；只有画面变了才出一张前台窗口局部模型帧
  $ret = @{
    ok = $true; action = 'watch'; settled = ($reason -eq 'stable' -or $reason -eq 'unchanged')
    reason = $reason; changed = $changed; waited_ms = $t0.ElapsedMilliseconds
    change_ratio = [Math]::Round([Math]::Max($maxRatio, $maxRatioPre), 4); changed_rect = $screenRect; changed_area = [Math]::Round($lastArea, 4); anim_suppressed = ($animHits -ge 3)
    path = $null; width = $vs.Width; height = $vs.Height; origin_x = $vs.X; origin_y = $vs.Y
    cursor_x = $cp[0]; cursor_y = $cp[1]; fpdata = $script:LastThumbFp
    model_path = $null; model_b64 = $null; model_width = 0; model_height = 0; hwnd = 0
  }
  if ($changed -or $alwaysFrame) {
    $mf = Get-ModelFrame 'watch_model' $modelW $modelQ
    $ret.model_path = $mf.path; $ret.model_b64 = $mf.b64; $ret.model_width = $mf.width; $ret.model_height = $mf.height
    $ret.width = $mf.src_w; $ret.height = $mf.src_h; $ret.origin_x = $mf.src_x; $ret.origin_y = $mf.src_y; $ret.hwnd = $mf.hwnd
  }
  return $ret
}

function Get-WindowArea([long]$hwnd) {
  if ($hwnd -le 0) { return 0 }
  $r = New-Object CuNative+RECT
  if ([CuNative]::GetWindowRect([IntPtr]$hwnd, [ref]$r)) { return [long]($r.R - $r.L) * [long]($r.B - $r.T) }
  return 0
}

# 应用启动解析：已运行窗口 → 内置别名(含微信 Weixin/WeChat) → 常见安装目录 → 开始菜单快捷方式 → PATH
function Resolve-AppLaunch([string]$app) {
  $app = $app.Trim()
  if (Test-Path $app) {
    # 快捷方式先解析出真实目标 exe：已运行（含托盘）时复用已有实例，绝不重复 Start-Process 触发登录/多开
    $targetExe = $app
    if ($app -match '\.lnk$') {
      try { $wsTmp = New-Object -ComObject WScript.Shell; $scTmp = $wsTmp.CreateShortcut($app); if ($scTmp.TargetPath) { $targetExe = $scTmp.TargetPath } } catch {}
    }
    if ($targetExe -match ".exe$" -and -not [bool](PV $p "new_instance" $false)) {
      $exeBase = [System.IO.Path]::GetFileNameWithoutExtension($targetExe)
      $existing = @(Get-Process -Name $exeBase -ErrorAction SilentlyContinue)
      if ($existing.Count -gt 0) {
        $withMain = @($existing | Where-Object { $_.MainWindowHandle -ne 0 } | Sort-Object { -[long](Get-WindowArea $_.MainWindowHandle) })
        if ($withMain.Count -gt 0) { return @{ target = $targetExe; kind = "running"; hwnd = [long]$withMain[0].MainWindowHandle; pid = $withMain[0].Id } }
        # 进程已在后台/托盘运行（无主窗口句柄）：标记 tray_running 走唤起分支，绝不重复 Start-Process 裸 exe
        return @{ target = $exeBase; exe = $targetExe; kind = 'tray_running'; pid = $existing[0].Id }
      }
    }
    return @{ target = $app; kind = "direct" }
  }
  if ($app -match '^"[^"]+\.(exe|bat|cmd|lnk)"\s*' -or $app -match '^\S+\.(exe|bat|cmd)\s+\S') { return @{ target = $app; kind = 'direct' } }
  # 注意排除 Windows 盘符（如 C:\...）：不存在的路径仍提取文件名走别名/搜索兜底
  if ($app -match '^[a-zA-Z][a-zA-Z0-9+.-]{1,}:') { return @{ target = $app; kind = 'direct' } }
  $leaf = ($app -replace '.*[\\/]', '') -replace '"', ''
  $cleanApp = (($leaf -split '\s+')[0] -replace '\.exe$', '').Trim()
  $aliasMap = @{
    'wechat' = @('Weixin', 'WeChat'); '微信' = @('Weixin', 'WeChat')
    'qq' = @('QQ'); '钉钉' = @('DingTalk'); 'dingtalk' = @('DingTalk')
    'chrome' = @('chrome'); 'edge' = @('msedge'); 'firefox' = @('firefox')
    'notepad' = @('notepad'); '记事本' = @('notepad')
    'calc' = @('calc'); '计算器' = @('calc'); 'calculator' = @('calc')
    'paint' = @('mspaint'); '画图' = @('mspaint')
    'explorer' = @('explorer'); '资源管理器' = @('explorer')
    'cmd' = @('cmd'); '终端' = @('cmd'); 'terminal' = @('wt', 'cmd')
    'taskmgr' = @('taskmgr'); '任务管理器' = @('taskmgr')
    'settings' = @('ms-settings:'); '设置' = @('ms-settings:')
    'steam' = @('steam'); 'vscode' = @('Code'); 'code' = @('Code')
  }
  $key = $cleanApp.ToLower()
  $names = if ($aliasMap.ContainsKey($key)) { $aliasMap[$key] } else { @($cleanApp) }
  foreach ($n in $names) {
    if ($n -like '*:*') { return @{ target = $n; kind = 'protocol' } }
    # 1. 已在运行且有可见主窗口：直接复用激活，不重复启动
    $proc = Get-Process -Name $n -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if ($null -ne $proc) { return @{ target = $n; kind = 'running'; hwnd = [long]$proc.MainWindowHandle; pid = $proc.Id } }
  }
  if ($cleanApp -match '微信|weixin|wechat') {
    $wxProc = Get-Process -Name 'Weixin', 'WeChat' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if ($null -ne $wxProc) { return @{ target = $wxProc.ProcessName; kind = 'running'; hwnd = [long]$wxProc.MainWindowHandle; pid = $wxProc.Id } }
  }
  # 1b. 进程已在后台/托盘运行（无主窗口句柄）：先于标题兜底判定（同进程名才可靠），标记 tray_running 走快捷方式唤起已有实例
  foreach ($n in $names) {
    $bg = Get-Process -Name $n -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $bg) { return @{ target = $n; kind = 'tray_running'; pid = $bg.Id } }
  }
  # 1c. 标题兜底：必须是独立词命中（「QQ」不能命中「QQ邮箱」浏览器窗口，「微信」不能命中「企业微信」）
  if ($cleanApp.Length -ge 2 -and $cleanApp -notmatch '\s') {
    $byTitle = @(Get-TopWindows '' | Where-Object { $_.w -ge 150 -and $_.h -ge 100 -and (Test-TitleTokenMatch $_.title $cleanApp) } | Sort-Object { -not $_.focused }, { $_.minimized }, { -($_.w * $_.h) } | Select-Object -First 1)
    if ($byTitle.Count -gt 0) { return @{ target = $byTitle[0].process; kind = 'running'; hwnd = [long]$byTitle[0].hwnd; pid = [int]$byTitle[0].pid } }
  }
  # 2. 常见安装目录（覆盖未加 PATH 的桌面软件）
  $pf86 = [System.Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
  $searchDirs = @($env:ProgramFiles, $pf86, $env:LOCALAPPDATA, (Join-Path $env:LOCALAPPDATA 'Programs')) | Where-Object { $_ -and (Test-Path $_) }
  $relPaths = @()
  foreach ($n in $names) {
    $relPaths += @(
      "Tencent\Weixin\$n.exe", "Tencent\WeChat\$n.exe", "Tencent\QQ\$n.exe",
      "Google\Chrome\Application\$n.exe", "Microsoft\Edge\Application\$n.exe",
      "Mozilla Firefox\$n.exe", "Steam\$n.exe", "$n\$n.exe"
    )
  }
  foreach ($d in $searchDirs) {
    foreach ($rel in $relPaths) {
      $cand = Join-Path $d $rel
      if (Test-Path $cand) { return @{ target = $cand; kind = 'path' } }
    }
  }
  # 3. 非系统盘常见安装目录兜底（如 D:\Program Files\Tencent\Weixin\Weixin.exe）
  foreach ($drv in @('D:\', 'E:\')) {
    if (-not (Test-Path $drv)) { continue }
    foreach ($sub in @('Program Files', 'Program Files (x86)', 'Apps', 'Tools')) {
      $base = Join-Path $drv $sub
      if (-not (Test-Path $base)) { continue }
      foreach ($rel in $relPaths) {
        $cand = Join-Path $base $rel
        if (Test-Path $cand) { return @{ target = $cand; kind = 'path' } }
      }
    }
  }
  # 4. 开始菜单快捷方式（优先精确匹配；查个人微信时排除企业微信）
  $menuDirs = @(
    (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'),
    (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs')
  ) | Where-Object { $_ -and (Test-Path $_) }
  foreach ($appName in @($cleanApp) + $names) {
    if (-not $appName) { continue }
    $allLnk = @(Get-ChildItem -Path $menuDirs -Filter ("*" + $appName + "*.lnk") -Recurse -ErrorAction SilentlyContinue | Where-Object { $_.BaseName -notmatch "^卸载" })
    if ($allLnk.Count -eq 0) { continue }
    $wshLnk = New-Object -ComObject WScript.Shell
    # 快捷方式真实目标 exe 与查询同名最可靠（「腾讯QQ.lnk」→ QQ.exe 命中 query=QQ，「QQ邮箱.lnk」→ QQMail.exe 不命中）
    $exeHit = @($allLnk | Where-Object { try { [System.IO.Path]::GetFileNameWithoutExtension([string]$wshLnk.CreateShortcut($_.FullName).TargetPath) -ieq $appName } catch { $false } } | Select-Object -First 1)
    if ($exeHit.Count -gt 0) { return @{ target = $exeHit[0].FullName; kind = 'shortcut' } }
    $exact = @($allLnk | Where-Object { $_.BaseName -ieq $appName } | Select-Object -First 1)
    if ($exact.Count -gt 0) { return @{ target = $exact[0].FullName; kind = 'shortcut' } }
    $token = @($allLnk | Where-Object { Test-TitleTokenMatch $_.BaseName $appName } | Sort-Object { $_.BaseName.Length } | Select-Object -First 1)
    if ($token.Count -gt 0) { return @{ target = $token[0].FullName; kind = 'shortcut' } }
    # 只剩弱包含且只有一个候选才兜底；多个相似快捷方式（QQ邮箱/QQ音乐/腾讯QQ）绝不盲选最短名
    if ($allLnk.Count -eq 1) { return @{ target = $allLnk[0].FullName; kind = 'shortcut' } }
  }
  return @{ target = ($names[0] + '.exe'); kind = 'path_fallback' }
}

# 写操作包装层：开启 observe 时，执行完自动等待画面稳定并回传最新帧（边做边看）
function Invoke-CUAction([string]$a, $p) {
  $prevFgPtr = [CuNative]::GetForegroundWindow()
  $prevFgHwnd = $(if ($prevFgPtr) { $prevFgPtr.ToInt64() } else { 0 })
  # 动作前缩略图基线：供写后 observe 判断「动作本身是否已改变画面」（旧版基线在动作后才抓，秒完成动作全被误判 changed=false）
  $alPre = $a.ToLower()
  $isWritePre = $alPre -in @('click', 'type', 'human_type', 'key', 'scroll', 'drag', 'launch', 'activate', 'window', 'snap', 'tile', 'uia', 'batch')
  $wantObservePre = [bool](PV $p 'observe' $false)
  $preBaseBytes = $null
  if ($isWritePre -and $wantObservePre -and -not [bool](PV $p 'preview_only' $false)) {
    try {
      $obsHwndPre = [long](PV $p 'hwnd' 0)
      if ($obsHwndPre -le 0) { $obsHwndPre = [long](Resolve-TargetCaptureHwnd 0 '') }
      $obsOXpre = 0; $obsOYpre = 0; $obsOWpre = 0; $obsOHpre = 0
      if ($obsHwndPre -gt 0) {
        $orr0 = Get-VisibleWindowRect $obsHwndPre
        if (($orr0.R - $orr0.L) -ge 100 -and ($orr0.B - $orr0.T) -ge 80) { $obsOXpre = $orr0.L; $obsOYpre = $orr0.T; $obsOWpre = ($orr0.R - $orr0.L); $obsOHpre = ($orr0.B - $orr0.T) }
      }
      $preThumb = Get-ThumbRatio $obsOXpre $obsOYpre $obsOWpre $obsOHpre $null
      $preBaseBytes = $preThumb.data
    } catch {}
  }
  try { $res = Invoke-CUActionCore $a $p }
  catch {
    $msg = $_.Exception.Message
    $errRet = @{ ok = $false; action = $a.ToLower(); error = $msg }
    if ($msg -like 'stale_target*') { $errRet['stale_target'] = $true }
    return $errRet
  }
  # 记录/切换任务目标窗口（在 observe 观察帧之前更新，确保本次动作的附图也锁定到新目标窗口）
  $al = $a.ToLower()
  $prevOnly = [bool](PV $p 'preview_only' $false)
  if (-not $prevOnly -and $res -and $res.ok -ne $false) {
    if (($al -eq 'focus_app' -or $al -eq 'launch' -or $al -eq 'activate') -and $null -ne $res.hwnd -and [long]$res.hwnd -gt 0) {
      $script:TargetHwnd = [long]$res.hwnd
    } elseif ($al -eq 'screen' -and [long](PV $p 'hwnd' 0) -gt 0 -and (PV $p 'scope' '') -ne 'full') {
      $script:TargetHwnd = [long](PV $p 'hwnd' 0)
    }
  }
  $wantObserve = [bool](PV $p 'observe' $false)
  $isWrite = $a.ToLower() -in @('click', 'type', 'human_type', 'key', 'scroll', 'drag', 'launch', 'activate', 'window', 'snap', 'tile', 'uia', 'batch')
  if ($wantObserve -and $isWrite -and $res.ok -ne $false -and $res.interrupted -ne 'human_takeover') {
    try {
    # 缩略图快采（~35ms/poll）后 settle 预算收紧：UIA 直控 350→260ms、写操作 900→800ms，稳定/静止判定也更快；
    # 调用方可传 observe_budget_ms / observe_stable_ms / observe_quiet_ms 覆盖（如 vision_click 自愈探测只需短窗）
    $obsBudget = [int](PV $p 'observe_budget_ms' 0)
    $obsStable = [int](PV $p 'observe_stable_ms' 0)
    $obsQuiet = [int](PV $p 'observe_quiet_ms' 0)
    $obsMinChange = [double](PV $p 'observe_min_change' 0.0008)
    if ($obsBudget -le 0) { $obsBudget = if ($res.via_uia -eq $true) { 260 } else { 800 } }
    if ($obsStable -le 0) { $obsStable = 70 }
    if ($obsQuiet -le 0) { $obsQuiet = 100 }
    # 有动作前基线的写后观察：WinUI 跨线程 SetValue 重绘常延迟 150~300ms，quiet/budget 下限防在重绘前误判 unchanged（快变化仍 stableMs 提前返回）
    if ($preBaseBytes) { if ($obsBudget -lt 520) { $obsBudget = 520 }; if ($obsQuiet -lt 220) { $obsQuiet = 220 } }
    # 观察范围限定到本次动作的目标窗口矩形（旧版对全 VirtualScreen 帧差，小窗口文字/气泡变化被多屏总面积摊薄成「无变化」）
    $obsHwnd = [long](PV $p 'hwnd' 0)
    if ($obsHwnd -le 0 -and $res.hwnd -and [long]$res.hwnd -gt 0) { $obsHwnd = [long]$res.hwnd }
    if ($obsHwnd -le 0) { try { $obsHwnd = [long](Resolve-TargetCaptureHwnd 0 '') } catch { $obsHwnd = 0 } }
    $obsOX = 0; $obsOY = 0; $obsOW = 0; $obsOH = 0
    if ($obsHwnd -gt 0) {
      try {
        $orr = Get-VisibleWindowRect $obsHwnd
        if (($orr.R - $orr.L) -ge 100 -and ($orr.B - $orr.T) -ge 80) { $obsOX = $orr.L; $obsOY = $orr.T; $obsOW = ($orr.R - $orr.L); $obsOH = ($orr.B - $orr.T) }
      } catch {}
    }
    $w = Wait-ScreenSettled $obsOX $obsOY $obsOW $obsOH $obsBudget $obsStable $obsQuiet 1280 72 $true $obsMinChange $preBaseBytes ($al -eq 'type')
    if ($w.interrupted -eq 'human_takeover') {
      # 动作本身已执行完成，仅在事后观察期检测到用户接管：保留动作成功事实，同时标记接管暂停
      $res['interrupted'] = 'human_takeover'
      $res['takeover_kind'] = $w.takeover_kind
      $res['paused_after_action'] = $true
      $res['observe_path'] = $w.path
      $res['observe_width'] = $w.width; $res['observe_height'] = $w.height
      return (Add-CuForegroundMeta $res $prevFgHwnd)
    }
    $res['observe'] = @{ reason = $w.reason; changed = $w.changed; waited_ms = $w.waited_ms; changed_rect = $w.changed_rect; changed_area = $w.changed_area; anim_suppressed = $w.anim_suppressed }
    if ($w.changed -or $w.model_b64 -or $w.path) {
      $res['observe_path'] = $(if ($w.model_path) { $w.model_path } else { $w.path })
      if ($w.model_b64) { $res['observe_b64'] = $w.model_b64 }
      $res['observe_mime'] = $(if ($w.model_path) { 'image/jpeg' } else { 'image/png' })
      $res['observe_width'] = $w.width; $res['observe_height'] = $w.height
      $res['observe_model_width'] = $w.model_width; $res['observe_model_height'] = $w.model_height
      $res['observe_origin_x'] = $w.origin_x; $res['observe_origin_y'] = $w.origin_y
      $res['observe_cursor_x'] = $w.cursor_x; $res['observe_cursor_y'] = $w.cursor_y
      $res['observe_fpdata'] = $w.fpdata
    }
    } catch { $res['observe_note'] = $_.Exception.Message }
  }
  if ($isWrite) {
    if ($null -ne $w -and $w.hwnd) { $res['observe_hwnd'] = [long]$w.hwnd }
    return (Add-CuForegroundMeta $res $prevFgHwnd)
  }
  return $res
}

# 动作本体：返回 hashtable，不直接输出（daemon 与单次模式都用它）
function Invoke-CUActionCore([string]$a, $p) {
  $a = $a.ToLower()
  if ($a -eq 'screenshot') { $a = 'screen' }
  $px = [int](PV $p 'x' 0); $py = [int](PV $p 'y' 0)
  $pw = [int](PV $p 'w' 0); $ph = [int](PV $p 'h' 0)
  $ptox = [int](PV $p 'to_x' 0); $ptoy = [int](PV $p 'to_y' 0)
  $pdelta = [int](PV $p 'delta' 0)
  $pmonitor = [int](PV $p 'monitor' -1)
  $ptext = [string](PV $p 'text' ''); $pkeys = [string](PV $p 'keys' '')
  $ppath = [string](PV $p 'path' ''); $pmatch = [string](PV $p 'match' '')
  $pscope = [string](PV $p 'scope' ''); $prole = [string](PV $p 'role' '')
  $ptarget = [string](PV $p 'target' ''); $pop = [string](PV $p 'op' '')
  $pmethod = [string](PV $p 'method' '')
  $phwnd = [long](ToI32 (PV $p 'hwnd' 0))
  $pbutton = [int](PV $p 'button' 0); $pclicks = [int](PV $p 'clicks' 1)
  $pdelay = [int](PV $p 'delay' 0)
  $pannotate = [bool](PV $p 'annotate' $false)
  $pctrl = [bool](PV $p 'ctrl' $false); $palt = [bool](PV $p 'alt' $false)
  $pshift = [bool](PV $p 'shift' $false); $pwin = [bool](PV $p 'win' $false)
  $pimage = [string](PV $p 'image' '')
  $pside = [string](PV $p 'side' ''); $pleft = [string](PV $p 'left' ''); $pright = [string](PV $p 'right' '')
  $ptimeout = [int](PV $p 'timeout_ms' 5000); $ptol = [int](PV $p 'tolerance' 24)
  $pduration = [int](PV $p 'duration_ms' 0)
  $pallow = [bool](PV $p 'allow_dangerous' $false)
  $pclear = [bool](PV $p 'clear' $false)
  $penter = [bool](PV $p 'enter' $false)

  switch ($a) {
    'ping' {
      Ensure-Drawing
      $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
      return @{
        ok = $true; platform = [System.Environment]::OSVersion.Platform.ToString()
        user = $env:USERNAME; ps = $PSVersionTable.PSVersion.ToString()
        screen_w = $vs.Width; screen_h = $vs.Height
        displays = @([System.Windows.Forms.Screen]::AllScreens).Count
      }
    }
    'displays' {
      Ensure-Drawing
      $out = @()
      $i = 0
      foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
        $b = $s.Bounds
        $out += [pscustomobject]@{ index = $i; device = $s.DeviceName; primary = [bool]$s.Primary; x = $b.X; y = $b.Y; w = $b.Width; h = $b.Height }
        $i++
      }
      return @{ ok = $true; action = 'displays'; count = $out.Count; displays = $out }
    }
    'screen' {
      Ensure-Drawing
      $out = if ($ppath) { $ppath } else { Join-Path $env:TEMP 'aivoice_screen.png' }
      $shotHwnd = 0
      if ($pmonitor -ge 0) {
        $screens = @([System.Windows.Forms.Screen]::AllScreens)
        if ($pmonitor -ge $screens.Count) { throw "显示器序号 $pmonitor 不存在（共 $($screens.Count) 台）" }
        $b = $screens[$pmonitor].Bounds
        $px = $b.X; $py = $b.Y; $pw = $b.Width; $ph = $b.Height
      } elseif ($phwnd -gt 0 -or ($pmatch -and $pw -le 0)) {
        $wh = Find-WindowHwnd $pmatch $phwnd
        if ($wh -eq [IntPtr]::Zero) { throw "找不到窗口「$pmatch」用于裁剪截图" }
        if ([CuNative]::IsIconic($wh)) { [void][CuNative]::ShowWindow($wh, 9); Start-Sleep -Milliseconds 150 }
        # match 裁剪截的是「屏幕区域」：目标窗口被遮挡时截到的是别人的内容，先把目标窗口置前台再截
        if ([CuNative]::GetForegroundWindow() -ne $wh) { [void](Set-ForegroundWindowRobust $wh); Start-Sleep -Milliseconds 120 }
        $wr = Get-VisibleWindowRect ([long]$wh)
        if (($wr.R - $wr.L) -lt 100 -or ($wr.B - $wr.T) -lt 100) { throw "窗口「$pmatch」尺寸异常或尚未展开，无法裁剪截图" }
        $c = Get-CropRect $wr.L $wr.T ($wr.R - $wr.L) ($wr.B - $wr.T)
        $px = $c.x; $py = $c.y; $pw = $c.w; $ph = $c.h
        $shotHwnd = [long]$wh.ToInt64()
        $script:LastShotHwnd = $shotHwnd
      } elseif (($pw -le 0 -or $ph -le 0) -and (PV $p 'scope' '') -ne 'full') {
        # 默认截图同样走目标窗口锁定（跨显示器不串到另一屏前台应用），无锁定目标时回退当前前台窗口
        $fgh = Resolve-TargetCaptureHwnd ([long]$phwnd) $pscope
        $doneCrop = $false
        if ($fgh -ne [IntPtr]::Zero) {
          $fr = Get-VisibleWindowRect ([long]$fgh)
          if (($fr.R - $fr.L) -ge 200 -and ($fr.B - $fr.T) -ge 150) {
            $c = Get-CropRect $fr.L $fr.T ($fr.R - $fr.L) ($fr.B - $fr.T)
            $px = $c.x; $py = $c.y; $pw = $c.w; $ph = $c.h
            $shotHwnd = [long]$fgh.ToInt64()
            $script:LastShotHwnd = $shotHwnd
            $doneCrop = $true
          }
        }
        if (-not $doneCrop) {
          $vs0 = [System.Windows.Forms.SystemInformation]::VirtualScreen
          $px = $vs0.X; $py = $vs0.Y; $pw = $vs0.Width; $ph = $vs0.Height
        }
      } elseif ($pw -le 0 -or $ph -le 0) {
        $vs0 = [System.Windows.Forms.SystemInformation]::VirtualScreen
        $px = $vs0.X; $py = $vs0.Y; $pw = $vs0.Width; $ph = $vs0.Height
      }
      $previewOnly = [bool](PV $p 'preview_only' $false)
      $modelOnly = [bool](PV $p 'model_only' $false)
      if (-not $previewOnly) {
        $script:LastShotOriginX = $px; $script:LastShotOriginY = $py
        if ($shotHwnd -gt 0) { $script:LastShotHwnd = $shotHwnd }
      }
      $rtModelW = [int](PV $p 'modelw' 0); if ($rtModelW -le 0) { $rtModelW = 1280 }
      $rtModelQ = [int](PV $p 'modelq' 0); if ($rtModelQ -le 0) { $rtModelQ = 72 }
      $forceModel = ($rtModelW -ne 1280) -or ($rtModelQ -ne 72)
      if ($modelOnly) {
        if ([bool](PV $p 'print_window' $false)) {
          $pwh = if ($shotHwnd -gt 0) { [long]$shotHwnd } else { [long](Resolve-TargetCaptureHwnd $phwnd $pscope) }
          $pwR = Save-WindowPrintJpeg $pwh $rtModelW $rtModelQ
          if ($pwR -ne $null) {
            $script:LastShotOriginX = [int]$pwR.origin_x; $script:LastShotOriginY = [int]$pwR.origin_y
            $script:LastShotScaleX = [double]$pwR.phys_w / [double]$pwR.width
            $script:LastShotScaleY = [double]$pwR.phys_h / [double]$pwR.height
            $script:LastShotModelW = $pwR.width; $script:LastShotModelH = $pwR.height
            $script:LastShotHwnd = [long]$pwh
            return @{
              ok = $true; action = 'screen'; model_only = $true; path = $null; model_path = $null; model_b64 = $pwR.b64
              width = $pwR.phys_w; height = $pwR.phys_h; hwnd = $pwh
              model_width = $pwR.width; model_height = $pwR.height
              scale_x = [Math]::Round($script:LastShotScaleX, 6); scale_y = [Math]::Round($script:LastShotScaleY, 6)
              origin_x = $pwR.origin_x; origin_y = $pwR.origin_y; via_print_window = $true
            }
          }
        }
        # 模型帧只编码一次进内存 base64 直出，不落盘（省磁盘读写 + Node readFileSync）
        $mframeOnly = Save-JpegFrame 'screen_model' $rtModelW $rtModelQ $px $py $pw $ph $false
        if (-not $previewOnly) {
          $script:LastShotScaleX = $(if ($mframeOnly.width -gt 0 -and $mframeOnly.width -lt $pw) { $pw / $mframeOnly.width } else { 1.0 })
          $script:LastShotScaleY = $(if ($mframeOnly.height -gt 0 -and $mframeOnly.height -lt $ph) { $ph / $mframeOnly.height } else { 1.0 })
          $script:LastShotModelW = $mframeOnly.width; $script:LastShotModelH = $mframeOnly.height
        }
        return @{
          ok = $true; action = 'screen'; model_only = $true; path = $null; model_path = $null; model_b64 = $mframeOnly.b64
          width = $pw; height = $ph; hwnd = $shotHwnd
          model_width = $mframeOnly.width; model_height = $mframeOnly.height
          scale_x = [Math]::Round($script:LastShotScaleX, 6); scale_y = [Math]::Round($script:LastShotScaleY, 6)
          origin_x = $px; origin_y = $py
        }
      }
      $full = Save-ScreenPng $out $px $py $pw $ph $pannotate
      $mframe = if ($pw -gt $rtModelW -or $forceModel) { Save-JpegFrame 'screen_model' $rtModelW $rtModelQ $px $py $pw $ph $true } else { $null }
      if (-not $previewOnly) {
        $script:LastShotScaleX = $(if ($mframe -and $mframe.width -lt $pw) { $pw / $mframe.width } else { 1.0 })
        $script:LastShotScaleY = $(if ($mframe -and $mframe.height -lt $ph) { $ph / $mframe.height } else { 1.0 })
        $script:LastShotModelW = $(if ($mframe) { $mframe.width } else { $pw })
        $script:LastShotModelH = $(if ($mframe) { $mframe.height } else { $ph })
      }
      $res = @{
        ok = $true; action = 'screen'; path = $out; model_path = $(if ($mframe) { $mframe.path } else { $null }); model_b64 = $(if ($mframe) { $mframe.b64 } else { $null })
        width = $full.width; height = $full.height; hwnd = $shotHwnd
        model_width = $script:LastShotModelW; model_height = $script:LastShotModelH
        scale_x = [Math]::Round($script:LastShotScaleX, 6); scale_y = [Math]::Round($script:LastShotScaleY, 6)
        origin_x = $px; origin_y = $py; cursor_x = $full.cursor_x; cursor_y = $full.cursor_y
        fp = $full.fp; fpdata = $full.fpdata
      }
      if ($pannotate) { $res.annotated = $full.elements }
      return $res
    }
    'click' {
      $info = $null
      $tblId = [string](PV $p 'table_id' '')
      if ($ptarget -and $ptarget -match '^#' -and $ptarget -notmatch '^#\d+$') { throw "控件编号格式错误 target='$ptarget'（#编号 的 # 后只能是数字，如 #3；按文字点击请直接传文字不带 #，或先 ui_tree 查编号）" }
      if ($ptarget) { $info = Resolve-Element $ptarget '' $phwnd $tblId }
      if ($ptarget -and $null -eq $info) { throw "找不到控件 target=$ptarget（请先 tree/ui_tree 获取最新 #编号，或改用 vision_click），已取消点击以防盲点其他位置" }
      if (-not $ptarget -and -not $info -and ($null -eq (PV $p 'x' $null) -or $null -eq (PV $p 'y' $null))) { throw "坐标点击缺少 x 或 y（收到 x=$(PV $p 'x' $null), y=$(PV $p 'y' $null)），已取消以防按默认 0 坐标误点屏幕边缘" }
      $useUia = ($pmethod -eq 'uia') -or ($info -ne $null -and $pmethod -ne 'physical' -and $info.hwnd -gt 0)
      if ($useUia -and $info -ne $null) {
        $did = Invoke-UIAOp $info 'invoke'
        if ($null -eq $did -and $info.type -in @('TabItem', 'RadioButton', 'ListItem', 'TreeItem')) { $did = Invoke-UIAOp $info 'select' }
        if ($null -ne $did) {
          if ($pdelay -gt 0) { Start-Sleep -Milliseconds $pdelay }
          return @{ ok = $true; action = 'click'; method = 'uia'; via_uia = $true; target = $info.id; name = $info.name; type = $info.type }
        }
        if ($script:LastUiaMetaOut -and $script:LastUiaMetaOut.not_found) {
          throw "stale_target: 控件「$($info.name)」已不在当前窗口（可能已跳转或被遮挡），请按最新控件表操作，禁止按旧坐标盲点"
        }
        if ($pmethod -eq 'uia') { throw "控件「$($info.name)」不支持后台调用（可改用 method='physical' 物理点击）" }
      }
      $cx = if ($info -ne $null) { [int]$info.cx } else { $px }
      $cy = if ($info -ne $null) { [int]$info.cy } else { $py }
      # UIA 实时重读时若目标位置微移（未失效），用刚读到的最新中心点物理点击，不点缓存旧位置
      if ($info -ne $null -and $script:LastUiaMetaOut -and $null -ne $script:LastUiaMetaOut.cx -and [int]$script:LastUiaMetaOut.cx -gt 0) {
        $cx = [int]$script:LastUiaMetaOut.cx; $cy = [int]$script:LastUiaMetaOut.cy
      }
      if ($info -eq $null -and [bool](PV $p 'relative' $false)) {
        $rp = Convert-RelativePoint $cx $cy
        $cx = $rp[0]; $cy = $rp[1]
      }
      $tk = Test-Takeover
      if ($tk) { return (New-TakeoverResult 'click' $tk) }
      $guardHwnd = if ($info -ne $null -and $info.hwnd -gt 0) { [long]$info.hwnd } elseif ($phwnd -gt 0) { $phwnd } elseif ([bool](PV $p 'relative' $false) -and $script:LastShotHwnd -gt 0) { [long]$script:LastShotHwnd } else { 0 }
      if ($guardHwnd -gt 0 -and -not (Assert-WindowFocus $guardHwnd)) {
        return @{ ok = $false; action = 'click'; error = "目标窗口 ($guardHwnd) 未能获得前台焦点，已取消点击以防误触其他窗口" }
      }
      $pholdMs = [int](PV $p 'hold_ms' 0)
      if ($pholdMs -gt 0 -and $pbutton -eq 0) {
        $holdTarget = [Math]::Min(5000, [Math]::Max(100, $pholdMs))
        Set-AiCursor $cx $cy
        Start-Sleep -Milliseconds 25
        [CuNative]::InjectMouse([CuNative]::LD, 0)
        $held = 0
        $abortedHold = $null
        while ($held -lt $holdTarget) {
          $tkh = Test-Takeover
          if ($tkh) { $abortedHold = $tkh; break }
          Start-Sleep -Milliseconds 40
          $held += 40
        }
        [CuNative]::InjectMouse([CuNative]::LU, 0)
        if ($abortedHold) { return (New-TakeoverResult 'click' $abortedHold) }
      } else {
        Invoke-PhysicalClick $cx $cy $pbutton $pclicks
      }
      if ($pdelay -gt 0) { Start-Sleep -Milliseconds $pdelay }
      return @{ ok = $true; action = 'click'; method = 'physical'; x = $cx; y = $cy; button = $pbutton; clicks = $pclicks; target = $(if ($info) { $info.id } else { $null }); name = $(if ($info) { $info.name } else { '' }) }
    }
    'move' {
      $info = $null
      if ($ptarget) { $info = Resolve-Element $ptarget '' $phwnd ([string](PV $p 'table_id' '')) }
      $cx = if ($info -ne $null) { $info.cx } else { $px }
      $cy = if ($info -ne $null) { $info.cy } else { $py }
      if ($info -eq $null -and [bool](PV $p 'relative' $false)) { $rp = Convert-RelativePoint $cx $cy; $cx = $rp[0]; $cy = $rp[1] }
      Set-AiCursor $cx $cy
      return @{ ok = $true; action = 'move'; x = $cx; y = $cy }
    }
    'mouse_down' {
      if ([bool](PV $p 'relative' $false)) { $rp = Convert-RelativePoint $px $py; $px = $rp[0]; $py = $rp[1] }
      $tkd = Test-Takeover
      if ($tkd) { return (New-TakeoverResult 'mouse_down' $tkd) }
      Set-AiCursor $px $py
      Start-Sleep -Milliseconds 25
      [CuNative]::InjectMouse([CuNative]::LD, 0)
      return @{ ok = $true; action = 'mouse_down'; x = $px; y = $py }
    }
    'mouse_up' {
      if ([bool](PV $p 'relative' $false)) { $rp = Convert-RelativePoint $px $py; $px = $rp[0]; $py = $rp[1] }
      [CuNative]::InjectMouse([CuNative]::LU, 0)
      return @{ ok = $true; action = 'mouse_up'; x = $px; y = $py }
    }
    'scroll' {
      if ($ptarget) {
        $info = Resolve-Element $ptarget '' $phwnd ([string](PV $p 'table_id' ''))
        if ($null -ne $info) { $px = $info.cx; $py = $info.cy }
      }
      if ($px -ne 0 -or $py -ne 0) {
        if ([bool](PV $p 'relative' $false)) { $rp = Convert-RelativePoint $px $py; $px = $rp[0]; $py = $rp[1] }
        Set-AiCursor $px $py; Start-Sleep -Milliseconds 20
      }
      $phdelta = [int](PV $p 'hdelta' 0)
      if ($pdelta -eq 0 -and $phdelta -eq 0) { $pdelta = -3 }
      if ($pdelta -ne 0) { [CuNative]::InjectMouse([CuNative]::WHEEL, ($pdelta * 120)) }
      if ($phdelta -ne 0) { [CuNative]::InjectMouse(0x1000, ($phdelta * 120)) }
      if ($pdelay -gt 0) { Start-Sleep -Milliseconds $pdelay }
      return @{ ok = $true; action = 'scroll'; x = $px; y = $py; delta = $pdelta; hdelta = $phdelta }
    }
    'drag' {
      $info = $null
      if ($ptarget) { $info = Resolve-Element $ptarget '' $phwnd ([string](PV $p 'table_id' '')) }
      if ($info -ne $null) { $px = $info.cx; $py = $info.cy }
      elseif ([bool](PV $p 'relative' $false)) {
        $rp = Convert-RelativePoint $px $py; $px = $rp[0]; $py = $rp[1]
        $rp2 = Convert-RelativePoint $ptox $ptoy; $ptox = $rp2[0]; $ptoy = $rp2[1]
      }
      Set-AiCursor $px $py
      Start-Sleep -Milliseconds 40
      [CuNative]::InjectMouse([CuNative]::LD, 0)
      Start-Sleep -Milliseconds 30
      $steps = [Math]::Max(4, [Math]::Min(40, [int]([Math]::Max([Math]::Abs($ptox - $px), [Math]::Abs($ptoy - $py)) / 15)))
      for ($i = 1; $i -le $steps; $i++) {
        $ix = [int]($px + ($ptox - $px) * $i / $steps)
        $iy = [int]($py + ($ptoy - $py) * $i / $steps)
        Set-AiCursor $ix $iy
        Start-Sleep -Milliseconds 10
      }
      [CuNative]::InjectMouse([CuNative]::LU, 0)
      if ($pdelay -gt 0) { Start-Sleep -Milliseconds $pdelay }
      return @{ ok = $true; action = 'drag'; from_x = $px; from_y = $py; to_x = $ptox; to_y = $ptoy }
    }
    'type' {
      $info = $null
      if ($ptarget -and $ptarget -match '^#' -and $ptarget -notmatch '^#\d+$') { throw "控件编号格式错误 target='$ptarget'（# 后只能是数字编号；输入到指定文字控件请先 tree/ui_tree 拿编号）" }
      if ($ptarget) { $info = Resolve-Element $ptarget '' $phwnd ([string](PV $p 'table_id' '')) }
      if ($ptarget -and $null -eq $info) { throw "找不到输入目标控件 target=$ptarget，已取消输入以防文字误入其他窗口/群聊" }
      if ($null -ne $info -and $pmethod -ne 'clipboard' -and $pmethod -ne 'unicode' -and $info.hwnd -gt 0) {
        $did = Invoke-UIAOp $info 'set_value' $ptext
        if ($did -eq 'set_value') {
          if ($penter) { Start-Sleep -Milliseconds 40; [void](Assert-WindowFocus ([long]$info.hwnd)); [CuNative]::SendCombo([uint32[]]@(), [uint32[]]@([uint32]0x0D)); Start-Sleep -Milliseconds 60 }
          return @{ ok = $true; action = 'type'; method = 'uia'; via_uia = $true; target = $info.id; name = $info.name; length = $ptext.Length; enter = $penter }
        }
        if ($script:LastUiaMetaOut -and $script:LastUiaMetaOut.not_found) {
          throw "stale_target: 控件「$($info.name)」已不存在，请重新 tree 获取最新编号"
        }
        if ($pmethod -eq 'uia') { throw "控件「$($info.name)」不支持直接填值（只读或自绘控件，可改用 method='clipboard'）" }
      }
      $tk = Test-Takeover
      if ($tk) { return (New-TakeoverResult 'type' $tk) }
      $guardHwnd = if ($info -ne $null -and $info.hwnd -gt 0) { [long]$info.hwnd } elseif ($phwnd -gt 0) { $phwnd } else { 0 }
      if ($guardHwnd -gt 0 -and -not (Assert-WindowFocus $guardHwnd)) {
        return @{ ok = $false; action = 'type'; error = "目标窗口 ($guardHwnd) 未能获得前台焦点，已取消输入以防文字误入其他窗口" }
      }
      # 指定了 target 控件但 UIA 未直接填值：先物理点击该控件中心获取焦点，再输入
      if ($info -ne $null -and [int]$info.cx -gt 0) { Invoke-PhysicalClick ([int]$info.cx) ([int]$info.cy) 0 1; Start-Sleep -Milliseconds 60 }
      # clear=true 时先 Ctrl+A 全选输入框内残留草稿，随后输入直接覆盖（避免旧表情/旧文本混进新消息）
      if ($pclear) { [CuNative]::SendCombo([uint32[]]@([uint32]0x11), [uint32[]]@([uint32]0x41)); Start-Sleep -Milliseconds 45 }
      # 默认走 SendInput Unicode（支持中文/emoji、不碰剪贴板、不经输入法）；长文本或显式 clipboard 才走剪贴板粘贴
      if ($pmethod -eq 'clipboard' -or $ptext.Length -gt 400) {
        Ensure-Forms
        $prev = Backup-ClipboardData
        $setOk = $false
        for ($try = 0; $try -lt 4; $try++) {
          try { [System.Windows.Forms.Clipboard]::SetText($ptext); $setOk = $true; break } catch { Start-Sleep -Milliseconds 30 }
        }
        if (-not $setOk) { throw '剪贴板写入失败（可能被其它程序占用），已中止以防粘贴旧剪贴板内容' }
        $seqAfterSet = [CuNative]::GetClipboardSequenceNumber()
        [CuNative]::SendCombo([uint32[]]@([uint32]0x11), [uint32[]]@([uint32]0x56))
        $waitMs = if ($pdelay -gt 0) { $pdelay } else { 180 }
        Start-Sleep -Milliseconds $waitMs
        Restore-ClipboardData $prev $seqAfterSet
        if ($penter) { Start-Sleep -Milliseconds 40; [void](Assert-WindowFocus $guardHwnd); [CuNative]::SendCombo([uint32[]]@(), [uint32[]]@([uint32]0x0D)); Start-Sleep -Milliseconds 60 }
        return @{ ok = $true; action = 'type'; method = 'clipboard'; target = $(if ($info) { $info.id } else { $null }); length = $ptext.Length; enter = $penter }
      }
      [void][CuNative]::SendUnicodeText($ptext, $true)
      if ($penter) {
        # enter=true：输入与回车在同一 daemon 原子动作内连续下发（45ms 缓冲确保末字符 WM_CHAR 已被应用接收），不插一轮模型调用
        Start-Sleep -Milliseconds 45
        [CuNative]::SendCombo([uint32[]]@(), [uint32[]]@([uint32]0x0D))
        Start-Sleep -Milliseconds 60
      } elseif ($pdelay -gt 0) { Start-Sleep -Milliseconds $pdelay }
      return @{ ok = $true; action = 'type'; method = 'unicode'; target = $(if ($info) { $info.id } else { $null }); length = $ptext.Length; enter = $penter }
    }
    'key' {
      $tk = Test-Takeover
      if ($tk) { return (New-TakeoverResult 'key' $tk) }
      if ($phwnd -gt 0 -and -not (Assert-WindowFocus $phwnd)) {
        return @{ ok = $false; action = 'key'; error = "目标窗口 ($phwnd) 未能获得前台焦点，已取消按键" }
      }
      $spec = Convert-KeySpec $pkeys $pctrl $palt $pshift $pwin
      if ($spec.keys.Count -eq 0) { throw "无法识别的按键：$pkeys（支持 enter/tab/esc/f5/alt+tab/{ENTER}/^s 或按键名）" }
      if (-not $pallow) {
        $danger = Test-DangerousCombo $spec
        if ($danger) { throw $danger }
      }
      $mArr = [uint32[]]@($spec.mods | ForEach-Object { [uint32]$_ })
      $kArr = [uint32[]]@($spec.keys | ForEach-Object { [uint32]$_ })
      $fileList = Get-ValidatedFilePaths (PV $p 'files' $null)
      if ($fileList.Count -gt 0) {
        # 通用文件剪贴板原语（不绑定任何软件）：先备份并把文件放进系统剪贴板 → 发送按键（如 Ctrl+V）→ 等应用读走后恢复原剪贴板
        Ensure-Forms
        $bak = Backup-ClipboardData
        Set-ClipboardFileList $fileList
        [uint32]$seqAfterSet = 0
        try { $seqAfterSet = [CuNative]::GetClipboardSequenceNumber() } catch {}
        Start-Sleep -Milliseconds 40
        [CuNative]::SendCombo($mArr, $kArr)
        $holdMs = [int](PV $p 'paste_wait_ms' 650); if ($holdMs -lt 150) { $holdMs = 150 }; if ($holdMs -gt 4000) { $holdMs = 4000 }
        Start-Sleep -Milliseconds $holdMs
        try { Restore-ClipboardData $bak $seqAfterSet } catch {}
        return @{ ok = $true; action = 'key'; seq = ($pkeys + ' [VK ' + ($spec.keys -join ',') + ']'); keys = $spec.keys; files_pasted = $fileList.Count }
      }
      [CuNative]::SendCombo($mArr, $kArr)
      if ($pdelay -gt 0) { Start-Sleep -Milliseconds $pdelay }
      return @{ ok = $true; action = 'key'; seq = ($pkeys + ' [VK ' + ($spec.keys -join ',') + ']'); keys = $spec.keys }
    }
    'clipboard' {
      Ensure-Forms
      $clipFiles = Get-ValidatedFilePaths (PV $p 'files' $null)
      if ($clipFiles.Count -gt 0) {
        Set-ClipboardFileList $clipFiles
        return @{ ok = $true; action = 'clipboard'; mode = 'files'; count = $clipFiles.Count }
      }
      if ($ptext -ne '') {
        $setOk = $false; $errMsg = ''
        for ($try = 0; $try -lt 6; $try++) {
          try { [System.Windows.Forms.Clipboard]::SetText($ptext); $setOk = $true; break } catch { $errMsg = $_.Exception.Message; Start-Sleep -Milliseconds 50 }
        }
        if (-not $setOk) { throw "剪贴板文字写入失败（可能被其它程序占用）：$errMsg" }
        $checkTxt = $null
        for ($try = 0; $try -lt 4; $try++) {
          try { $checkTxt = [System.Windows.Forms.Clipboard]::GetText(); break } catch { Start-Sleep -Milliseconds 30 }
        }
        $normCheck = if ($null -eq $checkTxt) { '' } else { ([string]$checkTxt).Replace("`r`n", "`n") }
        $normWant = ([string]$ptext).Replace("`r`n", "`n")
        if ($normCheck -cne $normWant) { throw '剪贴板写入后回读校验不一致（可能被其它程序并发覆盖）' }
        return @{ ok = $true; action = 'clipboard_write'; length = $ptext.Length; verified = $true }
      } else {
        $txt = ''; $readOk = $false
        for ($try = 0; $try -lt 5; $try++) {
          try { $txt = [System.Windows.Forms.Clipboard]::GetText(); $readOk = $true; break } catch { Start-Sleep -Milliseconds 40 }
        }
        if (-not $readOk) { throw '剪贴板读取失败（剪贴板被其它程序占用）' }
        return @{ ok = $true; action = 'clipboard_read'; text = $txt }
      }
    }
    'windows' {
      $list = @(Get-TopWindows $pmatch)
      return @{ ok = $true; action = 'windows'; count = $list.Count; windows = $list }
    }
    'gate_state' {
      return (Get-GateWindowState $phwnd $pmatch)
    }
    'fg_info' {
      $fgh = [CuNative]::GetForegroundWindow()
      $fgHwnd = 0
      try { $fgHwnd = $fgh.ToInt64() } catch { $fgHwnd = [long]$fgh }
      if ($fgHwnd -le 0) { return @{ ok = $true; action = 'fg_info'; hwnd = 0 } }
      $fr = Get-VisibleWindowRect $fgHwnd
      $fm = Get-WindowMetaLite $fgHwnd
      return @{ ok = $true; action = 'fg_info'; hwnd = $fgHwnd; x = [int]$fr.L; y = [int]$fr.T; w = [int]($fr.R - $fr.L); h = [int]($fr.B - $fr.T); title = [string]$fm.title; proc = [string]$fm.proc; pid = [int]$fm.pid }
    }
    'wait_event' {
      $since = [long](PV $p 'since_ts' 0)
      $tOut = [int](PV $p 'timeout_ms' 1500)
      $sw = [Diagnostics.Stopwatch]::StartNew()
      while ($sw.ElapsedMilliseconds -lt $tOut) {
        $tk = Test-Takeover
        if ($tk) { return (New-TakeoverResult 'wait_event' $tk) }
        if ([CuWinEvents]::LastTs -gt $since) {
          return @{ ok = $true; action = 'wait_event'; fired = $true; ts = [CuWinEvents]::LastTs; hwnd = [CuWinEvents]::LastHwnd; event = [CuWinEvents]::LastEvent; pid = [CuWinEvents]::LastPid; waited_ms = $sw.ElapsedMilliseconds }
        }
        Start-Sleep -Milliseconds 15
      }
      return @{ ok = $true; action = 'wait_event'; fired = $false; ts = [CuWinEvents]::LastTs; waited_ms = $sw.ElapsedMilliseconds }
    }
    'activate' {
      $found = Find-WindowHwnd $pmatch $phwnd
      if ($found -eq [IntPtr]::Zero) { throw "找不到标题包含「$pmatch」的窗口" }
      [void](Set-ForegroundWindowRobust $found)
      return @{ ok = $true; action = 'activate'; match = $pmatch; hwnd = $found.ToInt64() }
    }
    'window' {
      $found = Find-WindowHwnd $pmatch $phwnd
      if ($found -eq [IntPtr]::Zero) { throw "找不到标题包含「$pmatch」的窗口" }
      $op = if ($pop) { $pop.ToLower() } else { 'focus' }
      switch ($op) {
        'focus'    { [void](Set-ForegroundWindowRobust $found) }
        'minimize' { [void][CuNative]::ShowWindow($found, 6) }
        'maximize' { [void][CuNative]::ShowWindow($found, 3) }
        'restore'  { [void][CuNative]::ShowWindow($found, 9) }
        'close'    { [void][CuNative]::PostMessage($found, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) }
        default    { throw "未知窗口操作: $op（支持 focus/minimize/maximize/restore/close）" }
      }
      return @{ ok = $true; action = 'window'; op = $op; hwnd = $found.ToInt64() }
    }
    'launch' {
      $app = if ($ptarget) { $ptarget } else { $ppath }
      if (-not $app) { throw 'launch 需要 path 或 target（应用名/路径/网址）' }
      $newInst = [bool](PV $p 'new_instance' $false)
      $beforeHwnds = @{}
      foreach ($w in @(Get-TopWindows '')) { $beforeHwnds[[string]$w.hwnd] = $true }
      $rl = Resolve-AppLaunch $app
      if (-not $newInst -and $rl.kind -eq 'running') {
        $rh = [IntPtr]$rl.hwnd
        $fgOk = Set-ForegroundWindowRobust $rh
        return @{ ok = $true; action = 'launch'; app = $app; resolved = $rl.target; via = 'running'; already_running = $true; focused = $fgOk; hwnd = $rl.hwnd; pid = $rl.pid; waited_ms = 120 }
      }
      if (-not $newInst -and $rl.kind -eq 'tray_running') {
        # 已在托盘/后台运行：优先用开始菜单快捷方式或原 exe 唤起已有实例，等待主窗口出现
        $menuDirs = @((Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'), (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs'))
        $wakeTarget = $rl.target
        $appLeaf = ($app -replace '.*[\\/]', '') -replace '\.exe$', ''
        $allLnk = @(Get-ChildItem -Path $menuDirs -Filter "*.lnk" -Recurse -ErrorAction SilentlyContinue)
        $lnkHit = $null
        if ($rl.exe) {
          $wsh = New-Object -ComObject WScript.Shell
          $lnkHit = $allLnk | Where-Object { try { $wsh.CreateShortcut($_.FullName).TargetPath -eq $rl.exe } catch { $false } } | Select-Object -First 1
        }
        if ($null -eq $lnkHit) { $lnkHit = $allLnk | Where-Object { $_.BaseName -ieq $appLeaf } | Select-Object -First 1 }
        if ($null -eq $lnkHit) { $lnkHit = $allLnk | Where-Object { Test-TitleTokenMatch $_.BaseName $appLeaf } | Select-Object -First 1 }
        if ($null -ne $lnkHit) { $wakeTarget = $lnkHit.FullName }
        try { Start-Process -FilePath $wakeTarget -ErrorAction Stop } catch {}
        $wt0 = [System.Diagnostics.Stopwatch]::StartNew()
        $whit = 0
        while ($wt0.ElapsedMilliseconds -lt 3500) {
          Start-Sleep -Milliseconds 150
          $cand = @(Get-Process -Name $rl.target -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Sort-Object { -[long](Get-WindowArea $_.MainWindowHandle) })
          if ($cand.Count -gt 0) { $whit = [long]$cand[0].MainWindowHandle; break }
        }
        if ($whit -gt 0) {
          $fgOk = Set-ForegroundWindowRobust ([IntPtr]$whit)
          return @{ ok = $true; action = 'launch'; app = $app; via = 'tray_wake'; already_running = $true; focused = $fgOk; hwnd = $whit; pid = $rl.pid; waited_ms = $wt0.ElapsedMilliseconds }
        }
        # 唤起后若只弹出登录确认小窗（如微信「进入微信」），返回该窗口供模型 UIA 点击，而非报失败诱发重复启动
        $dlgHwnd = Get-AppMainWindow $appLeaf $rl.pid
        if ($dlgHwnd -ne [IntPtr]::Zero) {
          [void](Set-ForegroundWindowRobust $dlgHwnd)
          return @{ ok = $true; action = 'launch'; app = $app; via = 'tray_wake_dialog'; already_running = $true; focused = $true; hwnd = $dlgHwnd.ToInt64(); pid = $rl.pid; waited_ms = $wt0.ElapsedMilliseconds }
        }
        return @{ ok = $false; action = 'launch'; app = $app; error = "应用「$app」已在后台运行（可能收在系统托盘），未能自动展开主窗口，请手动点击托盘图标后再试" }
      }
      $resolved = $rl.target; $exe = $resolved; $argLine = $null
      if ($resolved -match '^"([^"]+)"\s*(.*)$') { $exe = $Matches[1]; if ($Matches[2]) { $argLine = $Matches[2] } }
      elseif ($resolved -match '^(\S+\.(exe|bat|cmd|com|lnk))\s+(.*)$') { $exe = $Matches[1]; $argLine = $Matches[3] }
      $t0 = [System.Diagnostics.Stopwatch]::StartNew()
      try {
        $sp = if ($argLine) { Start-Process -FilePath $exe -ArgumentList $argLine -PassThru -ErrorAction Stop } else { Start-Process -FilePath $exe -PassThru -ErrorAction Stop }
        # 智能等待新窗口出现（每 80ms 轮询，最多 3s），出现即返回，不再固定 Sleep 500ms
        $foundHwnd = 0; $foundTitle = ''
        while ($t0.ElapsedMilliseconds -lt 3000) {
          Start-Sleep -Milliseconds 80
          if ($sp.HasExited -and $sp.ExitCode -ne 0) { break }
          $sp.Refresh()
          if ($sp.MainWindowHandle -ne 0) { $foundHwnd = [long]$sp.MainWindowHandle; $foundTitle = $sp.MainWindowTitle; break }
          $newWin = @(Get-TopWindows '').Where({ -not $beforeHwnds.ContainsKey([string]$_.hwnd) -and $_.w -gt 100 -and $_.h -gt 100 }) | Select-Object -First 1
          if ($null -ne $newWin) { $foundHwnd = $newWin.hwnd; $foundTitle = $newWin.title; break }
          if ($exe -match '^(notepad|calc|mspaint|cmd|explorer|taskmgr)') { break }
        }
        return @{ ok = $true; action = 'launch'; app = $app; resolved = $exe; pid = $sp.Id; title = $foundTitle; hwnd = $foundHwnd; waited_ms = $t0.ElapsedMilliseconds; via = $rl.kind }
      } catch {
        if ($argLine) { Start-Process -FilePath $exe -ArgumentList $argLine -ErrorAction Stop } else { Start-Process -FilePath $exe -ErrorAction Stop }
        Start-Sleep -Milliseconds 200
        return @{ ok = $true; action = 'launch'; app = $app; resolved = $exe; waited_ms = $t0.ElapsedMilliseconds; via = $rl.kind }
      }
    }
    'tree' {
      Ensure-UIA
      $root = [System.Windows.Automation.AutomationElement]::RootElement
      $out = New-Object System.Collections.ArrayList
      $script:LastElements = @{}
      $targetHwnd = Find-WindowHwnd $pmatch $phwnd
      if ($targetHwnd -eq [IntPtr]::Zero -and $pscope -eq 'window') { $targetHwnd = [CuNative]::GetForegroundWindow() }
      if (($pmatch -or $phwnd -gt 0) -and $targetHwnd -eq [IntPtr]::Zero) {
        throw "找不到标题包含「$pmatch」的窗口（hwnd=$phwnd）"
      }
      if ($targetHwnd -ne [IntPtr]::Zero) {
        $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NativeWindowHandleProperty, [int]$targetHwnd.ToInt64())
        $winEl = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
        if ($null -eq $winEl) { throw "UIA 找不到窗口句柄 $targetHwnd" }
        $script:LastHwnd = $targetHwnd.ToInt64()
        $tid = ''
        if ($null -ne $script:UiaPool) {
          $iso = Invoke-WindowTreeIsolated $targetHwnd.ToInt64() $prole ([int](PV $p 'uia_timeout_ms' 2500))
          if ($iso.uia_slow) {
            return @{ ok = $true; action = 'tree'; mode = 'window'; hwnd = $targetHwnd.ToInt64(); window = ''; count = 0; items = @(); uia_slow = $true; all_text = '' }
          }
          if (-not $iso.ok) { throw $iso.error }
          $script:TableSeq++
          $tid = "t$($script:TableSeq)"
          $metaDict = @{}
          foreach ($it in $iso.items) {
            $metaDict[$it.id.ToLower()] = [pscustomobject]@{
              id = $it.id; name = $it.name; type = $it.type; aid = $it.aid
              x = $it.x; y = $it.y; w = $it.w; h = $it.h; cx = $it.cx; cy = $it.cy
              enabled = $it.enabled; offscreen = $it.offscreen; patterns = @($it.patterns)
              table_id = $tid; scope_hwnd = [long]$targetHwnd.ToInt64()
            }
          }
          $script:LastElementMeta = $metaDict
          $script:TableMetaByHwnd[[string]$targetHwnd.ToInt64()] = @{ items = $metaDict; table_id = $tid }
          if ($script:TableMetaByHwnd.Count -gt 32) {
            $oldK = @($script:TableMetaByHwnd.Keys)[0]
            $script:TableMetaByHwnd.Remove($oldK)
          }
          return @{ ok = $true; action = 'tree'; mode = 'window'; hwnd = $targetHwnd.ToInt64(); window = $iso.window; count = $iso.count; items = $iso.items; all_text = [string]$iso.all_text; table_id = $tid; uia_ms = [int]$iso.uia_ms }
        }
        $txtBuf = ''
        $all = Get-CachedDescendants $winEl 300 1500 ([ref]$txtBuf)
        foreach ($el in $all) {
          $b = Read-CachedBasic $el
          if ($b.offscreen -and $b.type -notin @('MenuItem', 'TabItem')) { continue }
          if ($prole -and $b.type -notlike "*$prole*") { continue }
          $rank = Get-ControlTypeRank $b.type
          [void]$out.Add([pscustomobject]@{ name=$b.name; type=$b.type; aid=$b.aid; x=$b.x; y=$b.y; w=$b.w; h=$b.h; cx=$b.cx; cy=$b.cy; enabled=$b.enabled; offscreen=$b.offscreen; rank=$rank; el=$el })
        }
        $sorted = @($out | Sort-Object rank, y, x | Select-Object -First 60)
        $pub = @($sorted | ForEach-Object { $idx = [array]::IndexOf($sorted, $_) + 1; [pscustomobject]@{ id="e$idx"; name=$_.name; type=$_.type; aid=$_.aid; x=$_.x; y=$_.y; w=$_.w; h=$_.h; cx=$_.cx; cy=$_.cy; enabled=$_.enabled; offscreen=$_.offscreen; patterns=@() } })
        return @{ ok = $true; action = 'tree'; mode = 'window'; hwnd = $targetHwnd.ToInt64(); window = $winEl.Current.Name; count = $pub.Count; items = $pub; all_text = [string]$txtBuf; table_id = '' }
      }
      $scope = if ($pscope -eq 'descendants') { [System.Windows.Automation.TreeScope]::Descendants } else { [System.Windows.Automation.TreeScope]::Children }
      $matches = $root.FindAll($scope, [System.Windows.Automation.Condition]::TrueCondition)
      foreach ($w in $matches) {
        $name = $w.Current.Name
        if ([string]::IsNullOrWhiteSpace($name)) { continue }
        if ($pmatch -and $name -notlike "*$pmatch*") { continue }
        $r = $w.Current.BoundingRectangle
        [void]$out.Add([pscustomobject]@{
          name = $name
          type = $w.Current.ControlType.ProgrammaticName
          aid  = $w.Current.AutomationId
          x = (ToI32 $r.X); y = (ToI32 $r.Y); w = (ToI32 $r.Width); h = (ToI32 $r.Height)
        })
        if ($out.Count -ge 80) { break }
      }
      return @{ ok = $true; action = 'tree'; mode = 'desktop'; count = $out.Count; items = @($out) }
    }
    'uia' {
      if (-not $pop) { throw 'uia 需要 op（invoke/set_value/toggle/expand/collapse/select/focus）' }
      $info = Resolve-Element $ptarget '' $phwnd ([string](PV $p 'table_id' ''))
      if ($null -eq $info) { throw "找不到控件 target=$ptarget，请先调 tree(match=窗口名) 获取编号" }
      $did = Invoke-UIAOp $info $pop.ToLower() $ptext
      if ($null -eq $did -and $script:LastUiaMetaOut -and $script:LastUiaMetaOut.not_found) {
        throw "stale_target: 控件「$($info.name)」已不在窗口中，请重新 tree 获取最新编号"
      }
      if ($null -eq $did -and $pop.ToLower() -eq 'focus') {
        if ($info.hwnd -gt 0) { [void](Assert-WindowFocus ([long]$info.hwnd)) }
        Invoke-PhysicalClick $info.cx $info.cy 0 1
        $did = 'focus'
      }
      if ($null -eq $did) { throw "控件「$($info.name)」不支持 $pop" }
      return @{ ok = $true; action = 'uia'; op = $did; target = $info.id; name = $info.name; type = $info.type }
    }
    'batch' {
      $raw = PV $p 'steps' @()
      if ($raw -is [string] -and $raw -ne '') { $raw = $raw | ConvertFrom-Json }
      $steps = @($raw)
      if ($steps.Count -eq 0) { throw 'batch 需要 steps 数组' }
      if ($steps.Count -gt 30) { throw 'batch 最多 30 步' }
      $results = @()
      $takeoverKind = ''
      $stepObserve = [bool](PV $p 'observe' $false)
      for ($i = 0; $i -lt $steps.Count; $i++) {
        $tk = Test-Takeover
        if ($tk) {
          $takeoverKind = $tk
          $results += [pscustomobject]@{ step = $i + 1; action = 'interrupted'; ok = $false; error = "用户接管（$tk）" }
          break
        }
        $st = $steps[$i]
        $sa = [string](PV $st 'action' '')
        if ($sa.ToLower() -eq 'batch') { throw 'batch 不允许嵌套 batch' }
        try {
          # batch 内层步骤一律不单独跑观察（统一由外层 batch 结束观察一次）：既省每步 settle 时间，
          # 也避免「内层动作已执行、内层观察抛异常把该步误报成失败并中断后续」
          if ($st -is [System.Collections.IDictionary]) { $st['observe'] = $false }
          else { $st | Add-Member -NotePropertyName observe -NotePropertyValue $false -Force }
          if ($phwnd -gt 0 -and -not [int](PV $st 'hwnd' 0)) {
            if ($st -is [System.Collections.IDictionary]) { $st['hwnd'] = $phwnd }
            else { $st | Add-Member -NotePropertyName hwnd -NotePropertyValue $phwnd -Force }
          }
          $r = Invoke-CUAction $sa $st
          $slim = $r
          if ($r -is [System.Collections.IDictionary]) {
            $slim = [ordered]@{}
            foreach ($k in $r.Keys) {
              if ($k -notin @('fpdata', 'observe_fpdata', 'model_b64', 'observe_b64')) { $slim.Add([string]$k, (ConvertTo-JsonSafe $r[$k] 1)) }
            }
          }
          $results += [pscustomobject]@{ step = $i + 1; action = $sa; ok = ($r.ok -ne $false); error = $(if ($r.ok -eq $false) { [string](PV $r 'error' '') } else { $null }); detail = $slim }
          # 注意：上面 $slim 用 .Add 而非 $slim[$k]= 赋值——PS5.1 OrderedDictionary 括号赋值会误绑 set_Item(Int32) 抛 index 越界
          if ($r.interrupted -eq 'human_takeover') { $takeoverKind = $r.takeover_kind; break }
          if ($r.ok -eq $false) { break }
        } catch {
          $results += [pscustomobject]@{ step = $i + 1; action = $sa; ok = $false; error = $_.Exception.Message }
          break
        }
      }
      if ($takeoverKind) {
        $tr = New-TakeoverResult 'batch' $takeoverKind $results.Count
        $tr['results'] = $results; $tr['total'] = $steps.Count
        return $tr
      }
      $failed = @($results | Where-Object { $_.ok -eq $false })
      $errMsg = if ($failed.Count -gt 0) { $last = $failed[-1]; $lastDetailErr = PV $last.detail 'error' ''; "第 $($last.step) 步 ($($last.action)) 失败：$($last.error)$lastDetailErr" } else { $null }
      $ret = @{ ok = ($failed.Count -eq 0); action = 'batch'; total = $steps.Count; done = $results.Count; results = $results }
      if ($errMsg) { $ret['error'] = $errMsg }
      return $ret
    }
    'find_image' {
      if (-not $pimage -or -not (Test-Path $pimage)) { throw "找不到模板图片：$pimage" }
      Ensure-Drawing
      $sw = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width
      $sh = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Height
      $capX = $px; $capY = $py
      $capW = if ($pw -gt 0) { $pw } else { $sw }; $capH = if ($ph -gt 0) { $ph } else { $sh }
      $src = New-Object System.Drawing.Bitmap($capW, $capH)
      $g = [System.Drawing.Graphics]::FromImage($src)
      $g.CopyFromScreen((New-Object System.Drawing.Point($capX, $capY)), [System.Drawing.Point]::Empty, $src.Size)
      $g.Dispose()
      $tpl = New-Object System.Drawing.Bitmap($pimage)
      $t0 = [System.Diagnostics.Stopwatch]::StartNew()
      $hits = [CuImg]::Find($src, $tpl, $ptol, 8)
      $t0.Stop()
      $tw = $tpl.Width; $th = $tpl.Height
      $tpl.Dispose(); $src.Dispose()
      $matches = @($hits | ForEach-Object { [pscustomobject]@{ x = ($capX + $_[0]); y = ($capY + $_[1]); cx = ($capX + $_[0] + [int]($tw / 2)); cy = ($capY + $_[1] + [int]($th / 2)); w = $tw; h = $th } })
      return @{ ok = $true; action = 'find_image'; count = $matches.Count; ms = $t0.ElapsedMilliseconds; matches = $matches }
    }
    'read_text' {
      Ensure-UIA
      $el = $null
      if ($ptarget) {
        $info = Resolve-Element $ptarget '' $phwnd ([string](PV $p 'table_id' ''))
        if ($info) {
          $el = $info.el
          if ($null -eq $el) {
            $rt = Invoke-UIAReadTextIsolated ([long]$info.hwnd) ([string]$info.aid) ([string]$info.name) $false ([double]$info.cx) ([double]$info.cy)
            if ($null -ne $rt -and $rt.ok) { return @{ ok = $true; action = 'read_text'; name = $rt.name; length = $rt.text.Length; text = $rt.text } }
            return @{ ok = $false; action = 'read_text'; error = "未能读取控件「$($info.name)」内容（控件可能已变化或窗口正忙），请重新 tree 确认编号" }
          }
        }
      } else {
        $wh = Find-WindowHwnd $pmatch $phwnd
        if ($wh -eq [IntPtr]::Zero) { $wh = [CuNative]::GetForegroundWindow() }
        if ($wh -ne [IntPtr]::Zero -and $null -ne $script:UiaPool) {
          $rt = Invoke-UIAReadTextIsolated ([long]$wh.ToInt64()) '' '' $true
          if ($null -ne $rt -and $rt.ok) { return @{ ok = $true; action = 'read_text'; name = $rt.name; length = $rt.text.Length; text = $rt.text } }
          return @{ ok = $false; action = 'read_text'; self_drawn = $true; error = '该窗口未读到标准文本控件（自绘渲染或窗口繁忙），请改用 screenshot + vision_click 视觉感知' }
        }
        if ($wh -ne [IntPtr]::Zero) {
          $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NativeWindowHandleProperty, [int]$wh.ToInt64())
          $winEl = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
          if ($winEl) {
            $edCond = New-Object System.Windows.Automation.OrCondition(
              (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)),
              (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document))
            )
            $el = $winEl.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $edCond)
          }
        }
      }
      if ($null -eq $el) { return @{ ok = $false; action = 'read_text'; self_drawn = $true; error = '未找到可读文本控件，请改用 screenshot + vision_click' } }
      $txt = ''
      $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
      if ($null -ne $vp) { $txt = $vp.Current.Value }
      else {
        $tp = $el.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern)
        if ($null -ne $tp) { $txt = $tp.DocumentRange.GetText(50000) } else { $txt = $el.Current.Name }
      }
      return @{ ok = $true; action = 'read_text'; name = $el.Current.Name; length = $txt.Length; text = $txt }
    }
    'preview' {
      $fgh = [CuNative]::GetForegroundWindow()
      if ($fgh -ne [IntPtr]::Zero) {
        $pr = Get-VisibleWindowRect ([long]$fgh)
        if (($pr.R - $pr.L) -ge 200 -and ($pr.B - $pr.T) -ge 150) {
          return (Save-JpegFrame 'live' 1280 72 $pr.L $pr.T ($pr.R - $pr.L) ($pr.B - $pr.T))
        }
      }
      return (Save-JpegFrame 'live' 1280 72)
    }
    'apps' {
      # 本机应用动态清单：开始菜单快捷方式 + 注册表安装信息 + 运行中进程（跨机器自适应，无需硬编码别名）
      $found = @{}
      $w = New-Object -ComObject WScript.Shell
      $menuDirs = @((Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'), (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs'))
      foreach ($md in $menuDirs) {
        if (-not (Test-Path $md)) { continue }
        foreach ($lnk in @(Get-ChildItem $md -Filter *.lnk -Recurse -ErrorAction SilentlyContinue)) {
          try {
            $sc = $w.CreateShortcut($lnk.FullName)
            if (-not $sc.TargetPath -or $sc.TargetPath -match 'unins|uninstall|setup') { continue }
            $name = $lnk.BaseName
            $found[$name.ToLower()] = [pscustomobject]@{ name = $name; target = $lnk.FullName; exe = $sc.TargetPath; source = 'shortcut' }
          } catch {}
        }
      }
      $uninst = @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*')
      foreach ($u in @(Get-ItemProperty $uninst -ErrorAction SilentlyContinue)) {
        if (-not $u.DisplayName -or $u.SystemComponent -eq 1) { continue }
        $icon = [string]$u.DisplayIcon
        $exe = if ($icon -match '^"?([^",]+\.exe)"?') { $Matches[1] } else { '' }
        $name = [string]$u.DisplayName
        if (-not $found.ContainsKey($name.ToLower())) {
          $found[$name.ToLower()] = [pscustomobject]@{ name = $name; target = $(if ($exe) { $exe } else { [string]$u.InstallLocation }); exe = $exe; source = 'registry' }
        } elseif ($exe -and -not $found[$name.ToLower()].exe) {
          $found[$name.ToLower()].exe = $exe
        }
      }
      foreach ($p in @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 })) {
        $pname = $p.ProcessName
        if (-not $found.ContainsKey($pname.ToLower())) {
          $found[$pname.ToLower()] = [pscustomobject]@{ name = $pname; target = $p.Path; exe = $p.Path; source = 'process' }
        }
      }
      return @{ ok = $true; action = 'apps'; count = $found.Count; apps = @($found.Values) }
    }
    'focus_app' {
      # 通用一步聚焦：查找/启动/激活应用 → 等主窗口就绪 → 直接返回控件树（任何应用通用，替代 3~5 轮探索）
      $appName = if ($ptarget) { $ptarget } else { $pmatch }
      if (-not $appName) { throw 'focus_app 需要 target（应用名/路径）' }
      $tk = Test-Takeover
      if ($tk) { return (New-TakeoverResult 'focus_app' $tk) }
      $lr = Invoke-CUActionCore 'launch' @{ target = $appName; observe = $false }
      if ($lr.ok -eq $false) { return $lr }
      $wh = [IntPtr]0
      if ($lr.hwnd -gt 0) { $wh = [IntPtr][long]$lr.hwnd }
      if ($wh -eq [IntPtr]::Zero) {
        $tw = 0
        while ($tw -lt 4500) {
          $cand = Get-AppMainWindow $(if ($pmatch) { $pmatch } else { $appName }) $(if ($lr.pid) { [int]$lr.pid } else { 0 })
          if ($cand -ne [IntPtr]::Zero) { $wh = $cand; break }
          Start-Sleep -Milliseconds 150; $tw += 150
        }
      }
      # 登录成功后旧登录窗句柄可能已销毁（QQ/微信等重建主窗口）：句柄失效或聚焦失败时按进程重新定位当前主窗口再试一次
      if ($wh -ne [IntPtr]::Zero -and -not [CuNative]::IsWindow($wh)) { $wh = [IntPtr]::Zero }
      if ($wh -ne [IntPtr]::Zero -and -not (Assert-WindowFocus ([long]$wh))) { $wh = [IntPtr]::Zero }
      if ($wh -eq [IntPtr]::Zero) {
        $wh = Get-AppMainWindow $(if ($pmatch) { $pmatch } else { $appName }) $(if ($lr.pid) { [int]$lr.pid } else { 0 })
        if ($wh -ne [IntPtr]::Zero) { [void](Assert-WindowFocus ([long]$wh)) }
      }
      if ($wh -eq [IntPtr]::Zero) { return @{ ok = $false; action = 'focus_app'; error = "已尝试启动「$appName」，但未检测到可见主窗口（可能仍在加载或最小化在托盘）" } }
      if (-not (Assert-WindowFocus ([long]$wh))) { return @{ ok = $false; action = 'focus_app'; error = "窗口「$appName」未能获得前台焦点" } }
      $tr = $null
      if ([bool](PV $p 'skip_tree' $false)) {
        $tr = @{ count = 0; items = @(); uia_slow = $false; window = ''; table_id = $null }
      } else {
        try { $tr = Invoke-CUActionCore 'tree' @{ hwnd = [long]$wh; role = $prole } } catch { $tr = @{ count = 0; items = @(); uia_slow = $true; window = ''; table_id = $null } }
      }
      if ($null -eq $tr) { $tr = @{ count = 0; items = @(); uia_slow = $true; window = ''; table_id = $null } }
      $winTitle = ''
      try {
        $w0 = @(Get-TopWindows '' | Where-Object { $_.hwnd -eq [long]$wh } | Select-Object -First 1)
        if ($w0.Count -gt 0) { $winTitle = [string]$w0[0].title }
      } catch {}
      return @{
        ok = $true; action = 'focus_app'; app = $appName; hwnd = [long]$wh; pid = $lr.pid
        launched = -not [bool]$lr.already_running; waited_ms = $lr.waited_ms; table_id = $tr.table_id
        tree_skipped = [bool](PV $p 'skip_tree' $false)
        uia_slow = [bool]$tr.uia_slow; window = $tr.window; window_title = $winTitle; count = $tr.count; items = $tr.items
        proc_name = $(try { (Get-Process -Id (Get-WindowThreadProcessIdSafe $wh)).ProcessName } catch { '' })
      }
    }
    'wechat_send' {
      if (-not $pmatch -or -not $ptext) { throw 'wechat_send 需要 match（联系人/群名，如 文件传输助手）和 text（消息内容）' }
      $tk = Test-Takeover
      if ($tk) { return (New-TakeoverResult 'wechat_send' $tk) }
      # 1. 优先选面积 ≥600×450 的主聊天窗口（避免误选 320×460 的「进入微信」确认小窗）
      $wxWins = @(Get-TopWindows '' | Where-Object { $_.process -match '^(Weixin|WeChat)$' } | Sort-Object { -($_.w * $_.h) })
      $mainWin = @($wxWins | Where-Object { $_.w -ge 600 -and $_.h -ge 450 } | Select-Object -First 1)
      $wh = if ($mainWin.Count -gt 0) { [IntPtr][long]$mainWin[0].hwnd } else { [IntPtr]::Zero }
      $wxProcs = @(Get-Process -Name 'Weixin', 'WeChat' -ErrorAction SilentlyContinue)
      if ($wh -eq [IntPtr]::Zero -and $wxWins.Count -gt 0) {
        # 已有小确认窗（如「进入微信」）：直接 UIA 点击「进入微信」推进，禁止再次 Start-Process
        $dlgHwnd = [IntPtr][long]$wxWins[0].hwnd
        [void](Set-ForegroundWindowRobust $dlgHwnd)
        $dlgTree = Invoke-WindowTreeIsolated ([long]$dlgHwnd) '' 1000
        $enterBtn = if ($dlgTree.ok) { @($dlgTree.items | Where-Object { $_.name -match '^进入微信$|^登录$' -and $_.type -eq 'Button' } | Select-Object -First 1) } else { @() }
        if ($enterBtn.Count -gt 0) {
          [void](Invoke-UIAOpIsolated ([long]$dlgHwnd) ([string]$enterBtn[0].aid) ([string]$enterBtn[0].name) 'invoke' '')
          $tw = 0
          while ($tw -lt 4000) {
            Start-Sleep -Milliseconds 150; $tw += 150
            $mw = @(Get-TopWindows '' | Where-Object { $_.process -match '^(Weixin|WeChat)$' -and $_.w -ge 600 -and $_.h -ge 450 } | Select-Object -First 1)
            if ($mw.Count -gt 0) { $wh = [IntPtr][long]$mw[0].hwnd; break }
          }
        }
      } elseif ($wh -eq [IntPtr]::Zero -and $wxProcs.Count -gt 0) {
        # 进程已在运行但收在托盘：用微信默认全局热键 Ctrl+Alt+W 唤起主窗口，绝不重新 Start-Process
        Ensure-Forms
        [CuNative]::InjectKey(0x11, $false); [CuNative]::InjectKey(0x12, $false); [CuNative]::InjectKey(0x57, $false)
        [CuNative]::InjectKey(0x57, $true); [CuNative]::InjectKey(0x12, $true); [CuNative]::InjectKey(0x11, $true)
        $tw = 0
        while ($tw -lt 3000) {
          Start-Sleep -Milliseconds 150; $tw += 150
          $mw = @(Get-TopWindows '' | Where-Object { $_.process -match '^(Weixin|WeChat)$' -and $_.w -ge 600 -and $_.h -ge 450 } | Select-Object -First 1)
          if ($mw.Count -gt 0) { $wh = [IntPtr][long]$mw[0].hwnd; break }
        }
      } elseif ($wh -eq [IntPtr]::Zero -and $wxProcs.Count -eq 0) {
        # 仅当微信完全未运行时才启动（走开始菜单快捷方式）
        $rl = Resolve-AppLaunch '微信'
        try { Start-Process -FilePath $rl.target -ErrorAction Stop } catch { Start-Process -FilePath 'Weixin.exe' | Out-Null }
        $tw = 0
        while ($tw -lt 5000) {
          Start-Sleep -Milliseconds 200; $tw += 200
          $mw = @(Get-TopWindows '' | Where-Object { $_.process -match '^(Weixin|WeChat)$' -and $_.w -ge 600 -and $_.h -ge 450 } | Select-Object -First 1)
          if ($mw.Count -gt 0) { $wh = [IntPtr][long]$mw[0].hwnd; break }
        }
      }
      if ($wh -eq [IntPtr]::Zero) { return @{ ok = $false; action = 'wechat_send'; error = '未能唤起微信主窗口（若停留在扫码/手机确认页请手动完成），请手动打开微信后重试' } }
      if (-not (Assert-WindowFocus ([long]$wh))) { return @{ ok = $false; action = 'wechat_send'; error = '微信窗口未能获得前台焦点，已取消发送' } }
      [uint32]$fgPid = 0; [void][CuNative]::GetWindowThreadProcessId([CuNative]::GetForegroundWindow(), [ref]$fgPid)
      $fgProc = Get-Process -Id $fgPid -ErrorAction SilentlyContinue
      if ($null -ne $fgProc -and $fgProc.ProcessName -notmatch '^(Weixin|WeChat)$') {
        return @{ ok = $false; action = 'wechat_send'; error = "前台窗口不是个人微信（当前为 $($fgProc.ProcessName)），已中止发送以防发错应用" }
      }
      Ensure-Forms
      $wr = New-Object CuNative+RECT
      [void][CuNative]::GetWindowRect($wh, [ref]$wr)
      $wx = $wr.L; $wy = $wr.T; $ww = $wr.R - $wr.L; $wh2 = $wr.B - $wr.T
      $compactTarget = ($pmatch -replace '\s+', '')
      # Freefall 两层架构：UIA 能读到搜索框则后台直控；自绘界面（微信 4.x Qt）不跑 OCR，
      # 截取当前窗口模型帧并返回 need_vision=true，由 Node 视觉层定位搜索框/聊天入口并核验结果。
      $script:LastHwnd = [long]$wh
      # 自绘界面缓存：同一窗口最近确认过无 UIA 搜索框（微信 4.x Qt）就直接走视觉，省掉每次约 0.8s 的 UIA 探测
      $skipUia = $false
      if ($script:WxNoUiaHwnd -eq [long]$wh -and $script:WxNoUiaAt -is [datetime]) {
        $skipUia = (((Get-Date) - $script:WxNoUiaAt).TotalMinutes -lt 10)
      }
      $wTree = if ($skipUia) { $null } else { Invoke-WindowTreeIsolated ([long]$wh) '' 800 }
      $uiaSearch = if ($wTree -and $wTree.ok -and $wTree.count -gt 0) { @($wTree.items | Where-Object { $_.name -match '搜索|Search' -and $_.type -in @('Edit', 'Button', 'ComboBox') } | Select-Object -First 1) } else { @() }
      if ($uiaSearch.Count -eq 0) {
        if (-not $skipUia) { $script:WxNoUiaHwnd = [long]$wh; $script:WxNoUiaAt = Get-Date }
        return @{
          ok = $false; action = 'wechat_send'; need_vision = $true; hwnd = [long]$wh
          origin_x = $wx; origin_y = $wy; width = $ww; height = $wh2
          error = '微信主窗口为自绘界面（无标准 UIA 搜索框），需视觉模型定位'
        }
      }
      $targetEl = $uiaSearch[0]
      if ($targetEl.type -eq 'Edit') {
        [void](Invoke-UIAOpIsolated ([long]$wh) ([string]$targetEl.aid) ([string]$targetEl.name) 'set_value' $pmatch ([double]$targetEl.cx) ([double]$targetEl.cy))
      } else {
        [void](Invoke-UIAOpIsolated ([long]$wh) ([string]$targetEl.aid) ([string]$targetEl.name) 'invoke' '' ([double]$targetEl.cx) ([double]$targetEl.cy))
        Start-Sleep -Milliseconds 100
        [void](Invoke-UIAOpIsolated ([long]$wh) ([string]$targetEl.aid) ([string]$targetEl.name) 'focus' '' ([double]$targetEl.cx) ([double]$targetEl.cy))
      }
      [void](Wait-ScreenSettled 0 0 0 0 700 100 140)
      [CuNative]::SendCombo([uint32[]]@(), [uint32[]]@([uint32]0x0D))
      Start-Sleep -Milliseconds 220
      $tk = Test-Takeover
      if ($tk) { return (New-TakeoverResult 'wechat_send' $tk) }
      # 发送前本地核验已进入目标会话（防止搜索回车进错结果后发错人）；未确认则交视觉核验链路处理
      $sTree = Invoke-WindowTreeIsolated ([long]$wh) '' 900
      $sText = if ($sTree.ok) { ([string]$sTree.all_text + ' ' + (($sTree.items | ForEach-Object { [string]$_.name }) -join ' ') -replace '\s+', '') } else { '' }
      if (-not $sText -or ($compactTarget -and $sText -notlike "*$compactTarget*")) {
        return @{ ok = $false; action = 'wechat_send'; need_vision = $true; hwnd = [long]$wh; origin_x = $wx; origin_y = $wy; width = $ww; height = $wh2; error = "搜索后未能确认已进入「$pmatch」会话，已中止直接输入并转视觉核验流程" }
      }
      $pmsgs = PV $p 'messages' $null
      $sendList = New-Object System.Collections.ArrayList
      if ($null -ne $pmsgs) { foreach ($mx in @($pmsgs)) { $ms = [string]$mx; if ($ms) { [void]$sendList.Add($ms) } } }
      if ($sendList.Count -eq 0) { [void]$sendList.Add($ptext) }
      Invoke-PhysicalClick ($wx + [int]($ww * 0.68)) ($wy + $wh2 - 110) 0 1
      Start-Sleep -Milliseconds 80
      for ($mi = 0; $mi -lt $sendList.Count; $mi++) {
        $msg = [string]$sendList[$mi]
        [CuNative]::SendCombo([uint32[]]@([uint32]0x11), [uint32[]]@([uint32]0x41))
        Start-Sleep -Milliseconds 40
        [void][CuNative]::SendUnicodeText($msg, $false)
        Start-Sleep -Milliseconds 60
        [CuNative]::SendCombo([uint32[]]@(), [uint32[]]@([uint32]0x0D))
        Start-Sleep -Milliseconds 180
        if ($mi -lt ($sendList.Count - 1)) { Invoke-PhysicalClick ($wx + [int]($ww * 0.68)) ($wy + $wh2 - 110) 0 1; Start-Sleep -Milliseconds 80 }
      }
      $w = Wait-ScreenSettled 0 0 0 0 800 120 180
      if ($w.interrupted -eq 'human_takeover') { $w['action'] = 'wechat_send'; return $w }
      $verifiedLocal = $false
      $lastTxt = ([string]$sendList[$sendList.Count - 1] -replace '\s+', '')
      if ($lastTxt.Length -ge 2) {
        $vTree = Invoke-WindowTreeIsolated ([long]$wh) '' 900
        if ($vTree.ok) {
          $vText = ([string]$vTree.all_text + ' ' + (($vTree.items | ForEach-Object { [string]$_.name }) -join ' ') -replace '\s+', '')
          $probe = $lastTxt.Substring(0, [Math]::Min(20, $lastTxt.Length))
          $verifiedLocal = ($vText -like "*$probe*")
        }
      }
      return @{
        ok = $true; action = 'wechat_send'; match = $pmatch; text = $ptext; hwnd = [long]$wh
        messages = @($sendList); submitted = $true; verified = $verifiedLocal
        path = $w.path; model_path = $w.model_path; changed = $w.changed
      }
    }
    'watch_control' {
      $op = if ($pop) { $pop.ToLower() } else { 'status' }
      if ($op -eq 'arm') {
        # 桌面版宿主（Electron）的 renderer/GPU 子进程与主进程共用同一 exe 路径：按 host_exe 展开进程族一并放行，
        # 避免用户在 SCODE/AIVoice 自身聊天框打字被误判为人工接管；仅在 arm 时枚举一次，钩子回调内零额外开销。
        $armPids = @($ptext -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ -match '^\d+$' } | ForEach-Object { [int]$_ })
        $hostExe = [string](PV $p 'host_exe' '')
        if ($hostExe) {
          try {
            # 按 exe 名先过滤再比 Path：Electron 的 renderer/GPU 子进程与主进程同名同路径；
            # 此前枚举全部进程逐个取 .Path 会卡 2~4 秒（阻塞 daemon 主线程，首个动作明显变慢）。
            $hostLeaf = [System.IO.Path]::GetFileNameWithoutExtension($hostExe)
            if ($hostLeaf) {
              $hostProcs = @(Get-Process -Name $hostLeaf -ErrorAction SilentlyContinue | Where-Object { try { $_.Path -eq $hostExe } catch { $false } })
              $armPids += @($hostProcs | ForEach-Object { $_.Id })
            }
          } catch {}
        }
        [CuWatch]::SetHostPids(($armPids | Sort-Object -Unique) -join ',')
        [CuWatch]::Arm()
      }
      elseif ($op -eq 'disarm') { [CuWatch]::Disarm() }
      elseif ($op -eq 'reset') { [CuWatch]::Consume() }
      elseif ($op -eq 'debug_fire') {
        $fk = switch ($ptext) { 'keyboard' { 1 } 'mouse_button' { 2 } 'mouse_wheel' { 3 } default { 4 } }
        [CuWatch]::DebugFire($fk)
      }
      return @{ ok = $true; action = 'watch_control'; op = $op; armed = [CuWatch]::IsArmed(); pending = [CuWatch]::Peek(); pending_kind = [CuWatch]::KindName([CuWatch]::Peek()); last_at = [CuWatch]::LastAt() }
    }
    'watch' {
      $wSt = [int](PV $p 'stable_ms' 0); if ($wSt -le 0) { $wSt = [int](PV $p 'observe_stable_ms' 0) }; if ($wSt -le 0) { $wSt = 180 }
      $wQ = [int](PV $p 'quiet_ms' 0); if ($wQ -le 0) { $wQ = [int](PV $p 'observe_quiet_ms' 0) }; if ($wQ -le 0) { $wQ = 350 }
      return (Wait-ScreenSettled $px $py $pw $ph $ptimeout $wSt $wQ ([int](PV $p 'modelw' 1280)) ([int](PV $p 'modelq' 72)) ([bool](PV $p 'always_frame' $false)))
    }
    'wait_change' {
      Ensure-Drawing
      $ww = if ($pw -gt 0) { $pw } else { [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width }
      $wh2 = if ($ph -gt 0) { $ph } else { [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Height }
      $first = Get-ThumbRatio $px $py $ww $wh2 $null
      $prev = $first.data
      $t0 = [System.Diagnostics.Stopwatch]::StartNew()
      $changed = $false; $maxRatio = 0.0
      while ($t0.ElapsedMilliseconds -lt $ptimeout) {
        $tk = Test-Takeover
        if ($tk) { return (New-TakeoverResult 'wait_change' $tk) }
        Start-Sleep -Milliseconds 120
        $s = Get-ThumbRatio $px $py $ww $wh2 $prev
        $prev = $s.data
        if ($s.ratio -gt $maxRatio) { $maxRatio = $s.ratio }
        if ($s.ratio -ge 0.008) { $changed = $true; break }
      }
      $t0.Stop()
      return @{ ok = $true; action = 'wait_change'; changed = $changed; waited_ms = $t0.ElapsedMilliseconds; change_ratio = [Math]::Round($maxRatio, 4) }
    }
    'snap' {
      Ensure-Drawing
      $wh = Find-WindowHwnd $pmatch $phwnd
      if ($wh -eq [IntPtr]::Zero) { throw "找不到窗口「$pmatch」" }
      $side = if ($pside) { $pside.ToLower() } elseif ($pop) { $pop.ToLower() } else { 'left' }
      if ($side -eq 'max') { [void][CuNative]::ShowWindow($wh, 3) }
      elseif ($side -eq 'min') { [void][CuNative]::ShowWindow($wh, 6) }
      else {
        [void][CuNative]::ShowWindow($wh, 9)
        $wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
        $x = $wa.X; $y = $wa.Y; $w = $wa.Width; $h = $wa.Height
        switch ($side) {
          'left'   { $w = [int]($wa.Width / 2) }
          'right'  { $x = $wa.X + [int]($wa.Width / 2); $w = $wa.Width - [int]($wa.Width / 2) }
          'top'    { $h = [int]($wa.Height / 2) }
          'bottom' { $y = $wa.Y + [int]($wa.Height / 2); $h = $wa.Height - [int]($wa.Height / 2) }
          'center' { $w = [int]($wa.Width * 0.8); $h = [int]($wa.Height * 0.8); $x = $wa.X + [int](($wa.Width - $w) / 2); $y = $wa.Y + [int](($wa.Height - $h) / 2) }
          default  { throw "未知 side: $side（支持 left/right/top/bottom/center/max/min）" }
        }
        [void][CuNative]::SetWindowPos($wh, [IntPtr]::Zero, $x, $y, $w, $h, 0x0040)
      }
      return @{ ok = $true; action = 'snap'; hwnd = $wh.ToInt64(); side = $side }
    }
    'tile' {
      Ensure-Drawing
      $lh = Find-WindowHwnd $pleft 0; $rh = Find-WindowHwnd $pright 0
      if ($lh -eq [IntPtr]::Zero -or $rh -eq [IntPtr]::Zero) { throw "平铺需要左右两个窗口标题（left='$pleft' right='$pright'）" }
      $wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
      $half = [int]($wa.Width / 2)
      foreach ($pair in @(@($lh, $wa.X, $half), @($rh, ($wa.X + $half), ($wa.Width - $half)))) {
        [void][CuNative]::ShowWindow($pair[0], 9)
        [void][CuNative]::SetWindowPos($pair[0], [IntPtr]::Zero, $pair[1], $wa.Y, $pair[2], $wa.Height, 0x0040)
      }
      return @{ ok = $true; action = 'tile'; left_hwnd = $lh.ToInt64(); right_hwnd = $rh.ToInt64() }
    }
    'hold_key' {
      Ensure-Forms
      $kName = if ($pkeys) { $pkeys } else { $ptext }
      if (-not $kName) { throw 'hold_key 需要 keys（如 w / shift / space）' }
      $alias = @{ 'shift' = 'ShiftKey'; 'ctrl' = 'ControlKey'; 'control' = 'ControlKey'; 'alt' = 'Menu'; 'win' = 'LWin' }
      if ($alias.ContainsKey($kName.ToLower())) { $kName = $alias[$kName.ToLower()] }
      $kEnum = [System.Enum]::Parse([System.Windows.Forms.Keys], $kName, $true)
      $vk = [byte]([int]$kEnum -band 0xFF)
      $dur = if ($pduration -gt 0) { $pduration } elseif ($pdelay -gt 0) { $pdelay } else { 500 }
      [CuNative]::InjectKey($vk, $false)
      Start-Sleep -Milliseconds $dur
      [CuNative]::InjectKey($vk, $true)
      return @{ ok = $true; action = 'hold_key'; key = $kName.ToUpper(); duration_ms = $dur }
    }
    'glide' {
      $dur = if ($pduration -gt 0) { $pduration } else { 400 }
      $cp = Get-CursorPos
      $sx = $cp[0]; $sy = $cp[1]
      $dx = $px - $sx; $dy = $py - $sy
      $dist = [Math]::Max(1, [Math]::Sqrt($dx * $dx + $dy * $dy))
      $nx = -$dy / $dist; $ny = $dx / $dist
      $bend = [Math]::Min(120, $dist * 0.18)
      $c1x = $sx + $dx * 0.3 + $nx * $bend; $c1y = $sy + $dy * 0.3 + $ny * $bend
      $c2x = $sx + $dx * 0.7 - $nx * $bend; $c2y = $sy + $dy * 0.7 - $ny * $bend
      $steps = [Math]::Max(12, [Math]::Min(80, [int]($dur / 12)))
      $sw = [System.Diagnostics.Stopwatch]::StartNew()
      for ($i = 1; $i -le $steps; $i++) {
        $t = $i / $steps
        $mt = 1 - $t
        $bx = [int]($mt*$mt*$mt*$sx + 3*$mt*$mt*$t*$c1x + 3*$mt*$t*$t*$c2x + $t*$t*$t*$px)
        $by = [int]($mt*$mt*$mt*$sy + 3*$mt*$mt*$t*$c1y + 3*$mt*$t*$t*$c2y + $t*$t*$t*$py)
        Set-AiCursor $bx $by
        $targetMs = [int]($dur * $i / $steps)
        $remain = $targetMs - $sw.ElapsedMilliseconds
        if ($remain -gt 0) { Start-Sleep -Milliseconds $remain }
      }
      Set-AiCursor $px $py
      return @{ ok = $true; action = 'glide'; x = $px; y = $py; duration_ms = $dur }
    }
    'human_type' {
      $tk = Test-Takeover
      if ($tk) { return (New-TakeoverResult 'human_type' $tk) }
      if ($phwnd -gt 0 -and -not (Assert-WindowFocus $phwnd)) {
        return @{ ok = $false; action = 'human_type'; error = "目标窗口 ($phwnd) 未能获得前台焦点，已取消逐字输入" }
      }
      $gap = if ($pdelay -gt 0) { $pdelay } else { 15 }
      $count = 0
      foreach ($ch in $ptext.ToCharArray()) {
        if (($count % 8) -eq 0) {
          $tk = Test-Takeover
          if ($tk) { $r = New-TakeoverResult 'human_type' $tk; $r['length'] = $count; return $r }
        }
        if ($ch -eq "`n" -or $ch -eq "`r") {
          [CuNative]::InjectKey(0x0D, $false)
          [CuNative]::InjectKey(0x0D, $true)
        } else {
          # SendInput KEYEVENTF_UNICODE：wScan 为 16 位 UTF-16 码元，不再经 bScan 截成 8 位（旧实现中文全乱码）
          [CuNative]::SendUnicodeChar([uint16]$ch)
        }
        $count++
        if ($gap -gt 0) { Start-Sleep -Milliseconds $gap }
      }
      return @{ ok = $true; action = 'human_type'; length = $count }
    }
    'clipboard_image' {
      Ensure-Forms; Ensure-Drawing
      $mode = if ($pop) { $pop.ToLower() } else { 'save' }
      if ($mode -eq 'set') {
        if (-not $ppath -or -not (Test-Path $ppath)) { throw "找不到图片文件：$ppath" }
        $img = [System.Drawing.Image]::FromFile($ppath)
        $okSet = $false
        for ($try = 0; $try -lt 5; $try++) {
          try { [System.Windows.Forms.Clipboard]::SetImage($img); $okSet = $true; break } catch { Start-Sleep -Milliseconds 40 }
        }
        $w = $img.Width; $h = $img.Height
        $img.Dispose()
        if (-not $okSet) { throw '剪贴板被其它程序占用，写入图片失败' }
        return @{ ok = $true; action = 'clipboard_image'; mode = 'set'; width = $w; height = $h }
      }
      $cimg = $null
      for ($try = 0; $try -lt 5; $try++) {
        try { if ([System.Windows.Forms.Clipboard]::ContainsImage()) { $cimg = [System.Windows.Forms.Clipboard]::GetImage() }; if ($null -ne $cimg) { break } } catch {}
        Start-Sleep -Milliseconds 40
      }
      if ($null -eq $cimg) { return @{ ok = $false; error = '剪贴板里没有图片' } }
      $out = if ($ppath) { $ppath } else { Join-Path $env:TEMP 'aivoice-cu\clipboard_image.png' }
      $dir = [System.IO.Path]::GetDirectoryName($out)
      if ($dir -and -not [System.IO.Directory]::Exists($dir)) { [void][System.IO.Directory]::CreateDirectory($dir) }
      $cimg.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
      $w = $cimg.Width; $h = $cimg.Height
      $cimg.Dispose()
      return @{ ok = $true; action = 'clipboard_image'; mode = 'save'; path = $out; width = $w; height = $h }
    }
    'pick_color' {
      Ensure-Drawing
      $bmp = New-Object System.Drawing.Bitmap(1, 1)
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($px, $py, 0, 0, (New-Object System.Drawing.Size(1, 1)))
      $g.Dispose()
      $c = $bmp.GetPixel(0, 0)
      $bmp.Dispose()
      $hex = '#{0:X2}{1:X2}{2:X2}' -f $c.R, $c.G, $c.B
      return @{ ok = $true; action = 'pick_color'; x = $px; y = $py; r = $c.R; g = $c.G; b = $c.B; hex = $hex }
    }
    'window_health' {
      $list = @(Get-TopWindows $pmatch)
      $out = @($list | ForEach-Object {
        $hung = $false
        try { $hung = [CuNative]::IsHungAppWindow([IntPtr][long]$_.hwnd) } catch {}
        $mem = 0
        try { $mem = [int]([System.Diagnostics.Process]::GetProcessById($_.pid).WorkingSet64 / 1MB) } catch {}
        [pscustomobject]@{ hwnd = $_.hwnd; title = $_.title; process = $_.process; pid = $_.pid; hung = $hung; mem_mb = $mem }
      })
      $hungCount = @($out | Where-Object { $_.hung }).Count
      return @{ ok = $true; action = 'window_health'; count = $out.Count; hung_count = $hungCount; windows = $out }
    }
    default {
      return @{ ok = $false; error = "未知动作: $a" }
    }
  }
}

# —— 入口 ——
if ($Daemon) {
  # 常驻模式：预热常用程序集（一次编译，常驻复用），然后逐行处理 stdin 的 JSON 指令
  Ensure-Forms; Ensure-Drawing; Ensure-UIA
  $script:UiaPool = [runspacefactory]::CreateRunspacePool(1, 4)
  $script:UiaPool.Open()
  try { [CuWinEvents]::Arm() } catch { /* 窗口事件钩子不可用时回退定时探测 */ }
  try { [CuWatch]::Arm() } catch { /* 钩子不可用时静默降级为无接管检测 */ }
  # 全局急停热键 Ctrl+Alt+Esc（独立线程跑 Win32 消息循环；与 Electron 主进程热键双保险）
  $hotkeyRs = [runspacefactory]::CreateRunspace()
  $hotkeyRs.Open()
  $hotkeyPs = [powershell]::Create()
  $hotkeyPs.Runspace = $hotkeyRs
  [void]$hotkeyPs.AddScript({
    [CuHotkey]::Run({ [Console]::Out.WriteLine('{"event":"hotkey_abort"}') })
  })
  $hotkeyAsync = $hotkeyPs.BeginInvoke()
  while (($line = [Console]::In.ReadLine()) -ne $null) {
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    $reqId = $null
    try {
      $req = $line | ConvertFrom-Json
      $reqId = PV $req 'id' $null
      $reqAction = [string](PV $req 'action' '')
      $res = Invoke-CUAction $reqAction $req
      if ($null -ne $reqId) { $res['req_id'] = $reqId }
      Emit $res
    } catch {
      $errObj = @{ ok = $false; error = $_.Exception.Message }
      if ($null -ne $reqId) { $errObj['req_id'] = $reqId }
      Emit $errObj
    }
  }
  try { $hotkeyPs.Stop(); $hotkeyPs.Dispose(); $hotkeyRs.Close(); $hotkeyRs.Dispose() } catch {}
  exit 0
} else {
  if (-not $Action) { Emit @{ ok = $false; error = '缺少 Action' }; exit 2 }
  try {
    $p = @{
      x=$X; y=$Y; w=$W; h=$H; to_x=$ToX; to_y=$ToY; delta=$Delta; monitor=$Monitor
      text=$Text; keys=$Keys; path=$Path; match=$Match; scope=$Scope; role=$Role
      target=$Target; op=$Op; method=$Method; hwnd=$Hwnd; steps=$Steps
      button=$Button; clicks=$Clicks; delay=$Delay; annotate=[bool]$Annotate
      ctrl=[bool]$Ctrl; alt=[bool]$Alt; shift=[bool]$Shift; win=[bool]$Win
      image=$Image; side=$Side; left=$Left; right=$Right
      timeout_ms=$TimeoutMs; duration_ms=$DurationMs; tolerance=$Tolerance; allow_dangerous=[bool]$AllowDangerous
      observe=[bool]$Observe
    }
    $res = Invoke-CUAction $Action $p
    Emit $res
    if ($res.ok -eq $false) { exit 1 }
  } catch {
    Emit @{ ok = $false; error = $_.Exception.Message }
    exit 1
  }
}
