// Windows 用户态沙箱 + MXC 内核沙箱（对齐 Codex Windows 方案）+ 交互式终端会话（ws_write_stdin / ws_task_kill / stderr 捕获）测试。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { scrubEnv, checkCommandSandbox, checkHeavyBrowserInstall } from './src/lib/tools/cmdSandbox.ts'
import {
  buildMxcConfig, buildMxcCommandLine, buildMxcEnvList, collectMxcPaths,
  parseProbeOutput, shouldRunUnderMxc, resolveMxcExecPath, spawnUnderMxc, MXC_DEFAULT_TIMEOUT_MS,
} from './src/lib/tools/mxcSandbox.ts'
import { runTool } from './src/tools.ts'
import { SessionStore } from './src/store.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

async function main() {
  console.log('\n== 沙箱：环境密钥擦除 ==')
  const env = scrubEnv({ PATH: 'C:\\Windows', NODE_ENV: 'production', OPENAI_API_KEY: 'sk-1', MY_SECRET: 'x', AWS_SECRET_ACCESS_KEY: 'y', GH_TOKEN: 'z' })
  check('保留 PATH / NODE_ENV', env.PATH === 'C:\\Windows' && env.NODE_ENV === 'production')
  check('擦除各类 Key/Token/Secret', !('OPENAI_API_KEY' in env) && !('MY_SECRET' in env) && !('AWS_SECRET_ACCESS_KEY' in env) && !('GH_TOKEN' in env))

  console.log('\n== 沙箱：工作区边界与系统路径 ==')
  const ws = 'D:\\work\\proj'
  check('工作区内重定向放行', checkCommandSandbox('echo hi > src/out.txt', 'cmd', ws).ok)
  check('普通构建命令放行', checkCommandSandbox('npm test && node test.js', 'cmd', ws).ok)
  check('拦截写入 C:/Windows', !checkCommandSandbox('echo bad > C:/Windows/temp.txt', 'cmd', ws).ok)
  check('拦截正斜杠系统目录', !checkCommandSandbox('type C:\\Windows\\win.ini', 'cmd', ws).ok)
  check('拦截 .. 越界删除', !checkCommandSandbox('del /s /q ..\\other\\a.txt', 'cmd', ws).ok)
  check('拦截 Remove-Item 出工作区', !checkCommandSandbox('Remove-Item -Recurse -Force D:\\outside', 'powershell', ws).ok)
  check('拦截注册表与进程名强杀', !checkCommandSandbox('reg delete HKCU\\Software\\X /f', 'cmd', ws).ok && !checkCommandSandbox('taskkill /F /IM node.exe', 'cmd', ws).ok)
  check('拦截读取 ~/.ssh', !checkCommandSandbox('type ~/.ssh/id_rsa', 'cmd', ws).ok)
  check('放行直接调用 Program Files 里的工具（只读执行）', checkCommandSandbox('"C:\\Program Files\\LLVM\\bin\\llvm-objdump.exe" -d app.exe', 'cmd', ws).ok)
  check('放行带重定向到工作区的工具输出', checkCommandSandbox('"C:\\Program Files\\LLVM\\bin\\llvm-objdump.exe" -d app.exe > disasm.txt', 'cmd', ws).ok)
  check('放行系统目录工具 + 工作区内重定向', checkCommandSandbox('"C:\\Windows\\System32\\certutil.exe" -hashfile app.bin SHA256 > hash.txt', 'cmd', ws).ok)
  check('拦截系统目录工具重定向到系统目录', !checkCommandSandbox('"C:\\Program Files\\LLVM\\bin\\llvm-objdump.exe" -d app.exe > C:\\Windows\\out.txt', 'cmd', ws).ok)
  check('拦截把系统路径藏在参数里（powershell 写系统目录）', !checkCommandSandbox('powershell iwr http://x -OutFile C:\\Windows\\x.dll', 'powershell', ws).ok)
  check('拦截系统目录工具读取系统目录参数', !checkCommandSandbox('"C:\\Program Files\\X\\tool.exe" -i C:\\Windows\\win.ini', 'cmd', ws).ok)
  check('拦截套 shell 调用系统目录工具', !checkCommandSandbox('powershell -c "& \'C:\\Program Files\\X\\tool.exe\' -d a.bin"', 'powershell', ws).ok)
  check('拦截不透明编码脚本载荷（-EncodedCommand / FromBase64String）',
    !checkCommandSandbox('powershell -EncodedCommand SQBFAFgA', 'cmd', ws).ok
      && !checkCommandSandbox('powershell -c "[Convert]::FromBase64String(\'QQ==\') | iex"', 'powershell', ws).ok
      && checkCommandSandbox('node -e "console.log(1)"', 'cmd', ws).ok)

  console.log('\n== 浏览器包大流量下载拦截 ==')
  check('拦截裸 puppeteer 安装（含子目录 npm --prefix 安装）',
    checkHeavyBrowserInstall('npm install puppeteer --no-fund').blocked
      && checkHeavyBrowserInstall('npm init -y && npm install puppeteer').blocked
      && checkHeavyBrowserInstall('npx playwright install chromium').blocked)
  check('放行 puppeteer-core、显式跳过下载与 --ignore-scripts',
    !checkHeavyBrowserInstall('npm install puppeteer-core').blocked
      && !checkHeavyBrowserInstall('$env:PUPPETEER_SKIP_DOWNLOAD=1; npm install puppeteer').blocked
      && !checkHeavyBrowserInstall('npm install puppeteer --ignore-scripts').blocked)
  check('拦截命令的提示明确禁止反复重装并给零安装 CDP 方案',
    (checkHeavyBrowserInstall('npm install puppeteer').reason || '').includes('不要换目录重试安装'))

  console.log('\n== 交互式终端会话与后台治理 ==')
  const root = mkdtempSync(join(tmpdir(), 'aivoice-sb-'))
  const store = new SessionStore(root)
  store.open().prepare('INSERT INTO workspaces(id, path, name, ts) VALUES(?,?,?,?)').run('w1', root, 'sb-ws', Date.now() / 1000)
  const ctx = (body = {}) => ({ store, body: { ws_id: 'w1', ...body }, readState: {} })
  process.env.MY_TEST_API_KEY = 'sk-live-secret'

  try {
    let r = await runTool('ws_run_command', { kind: 'cmd', command: 'node -e "console.log(process.env.MY_TEST_API_KEY || \'SCRUBBED\')"' }, ctx())
    check('命令子进程默认读不到环境密钥', r.ok && r.output.includes('SCRUBBED') && !r.output.includes('sk-live-secret'), JSON.stringify(r))

    r = await runTool('ws_run_command', { kind: 'cmd', command: 'node -e "console.log(process.env.MY_TEST_API_KEY)"', sandbox: 'full' }, ctx({ cfg: { perm_mode: 'bypass' } }))
    // permMode 从 configure() 的 loader 读，未 configure 时默认 default，因此 full 降级为 workspace
    check('非完全访问权限下 sandbox=full 自动降级', r.ok && !r.output.includes('sk-live-secret') && r.for_model.includes('已按工作区沙箱执行'), JSON.stringify(r))

    r = await runTool('ws_run_command', { kind: 'cmd', command: 'node -e "console.error(\'STDERR_WORKS\');process.exit(2)"' }, ctx())
    check('stderr 被捕获且非零退出 ok=false', r.ok === false && r.exit === 2 && r.output.includes('STDERR_WORKS'), JSON.stringify(r))

    const replCmd = 'node -e "let b=\'\';process.stdin.on(\'data\',d=>{b+=d;let i;while((i=b.indexOf(\'\\n\'))>=0){const l=b.slice(0,i).trim();b=b.slice(i+1);if(l===\'quit\')process.exit(0);console.log(\'GOT:\'+l)}})"'
    r = await runTool('ws_run_command', { kind: 'cmd', command: replCmd, interactive: true, yield_ms: 500 }, ctx())
    const sid = r.session_id
    check('交互式会话返回 session_id 且保持运行', !!sid && r.running === true, JSON.stringify(r))
    if (sid) {
      r = await runTool('ws_write_stdin', { id: sid, input: 'hello-codex' }, ctx())
      check('ws_write_stdin 收到回显', r.ok && r.output.includes('GOT:hello-codex'), JSON.stringify(r))
      r = await runTool('ws_write_stdin', { id: sid, input: 'quit' }, ctx())
      check('发送 quit 后会话正常退出', r.running === false && r.exit === 0, JSON.stringify(r))
    }

    r = await runTool('ws_run_command', { kind: 'cmd', command: 'node -e "setTimeout(()=>{},60000)"', background: true }, ctx())
    const bid = r.session_id || ''
    const m = /任务 ID：([0-9a-f]+)/.exec(r.for_model || '')
    const bgId = bid || m?.[1] || ''
    check('后台任务启动', !!bgId, JSON.stringify(r))
    if (bgId) {
      r = await runTool('ws_task_kill', { id: bgId }, ctx())
      check('ws_task_kill 终止后台任务', r.ok && /已终止/.test(r.summary || ''), JSON.stringify(r))
    }
  } finally {
    delete process.env.MY_TEST_API_KEY
    store.close()
    setTimeout(() => { try { rmSync(root, { recursive: true, force: true }) } catch {} }, 100)
  }

  console.log('\n== MXC 内核沙箱：schema 1.0.0 配置生成 ==')
  const mxcTmp = mkdtempSync(join(tmpdir(), 'aivoice-mxc-test-'))
  const mxcWs = mkdtempSync(join(tmpdir(), 'aivoice-mxc-ws-'))
  mkdirSync(join(mxcWs, '.git'), { recursive: true })
  writeFileSync(join(mxcWs, '.env'), 'SECRET=1')
  const mxcData = mkdtempSync(join(tmpdir(), 'aivoice-mxc-data-'))
  writeFileSync(join(mxcData, 'config.json'), '{}')
  writeFileSync(join(mxcData, 'sessions.db'), '')
  const shellCmd = ['cmd', '/d', '/s', '/c', '"node -e \"console.log(1)\""']
  const mxcPaths = collectMxcPaths({ workspace: mxcWs, tmpDir: mxcTmp, dataDir: mxcData, exists: (p) => existsSync(p) })
  check('readwrite=工作区+一次性临时目录', mxcPaths.readwritePaths.includes(mxcWs) && mxcPaths.readwritePaths.includes(mxcTmp), JSON.stringify(mxcPaths))
  check('.git 进只读覆盖（Codex :workspace 同款）', mxcPaths.readonlyPaths.some((p) => p.endsWith('.git')), JSON.stringify(mxcPaths.readonlyPaths))
  check('盘根只读宽读授权', mxcPaths.readonlyPaths.some((p) => /^[A-Z]:\\$/i.test(p)), JSON.stringify(mxcPaths.readonlyPaths))
  check('deniedPaths 拦 dataDir 敏感文件', mxcPaths.deniedPaths.includes(join(mxcData, 'config.json')) && mxcPaths.deniedPaths.includes(join(mxcData, 'sessions.db')), JSON.stringify(mxcPaths.deniedPaths))
  check('deniedPaths 拦工作区 .env', mxcPaths.deniedPaths.includes(join(mxcWs, '.env')), JSON.stringify(mxcPaths.deniedPaths))
  const mxcCfg = buildMxcConfig({ shellCmd, workspace: mxcWs, env: { PATH: 'X', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe' }, tmpDir: mxcTmp, paths: mxcPaths, timeoutMs: 60_000 })
  check('schema 版本 1.0.0 + containment process', mxcCfg.version === '1.0.0' && mxcCfg.containment === 'process')
  check('解释器补绝对路径进 commandLine', String(mxcCfg.process.commandLine).startsWith('C:\\Windows\\System32\\cmd.exe'), mxcCfg.process.commandLine)
  check('cwd=工作区 / timeout 映射', mxcCfg.process.cwd === mxcWs && mxcCfg.process.timeout === 60_000)
  const mxcEnv = Object.fromEntries(mxcCfg.process.env.map((s) => [s.slice(0, s.indexOf('=')), s.slice(s.indexOf('=') + 1)]))
  check('env 显式含 SystemRoot 与 LOCALAPPDATA（MXC 缺失拒启）', mxcEnv.SystemRoot === 'C:\\Windows' && mxcEnv.LOCALAPPDATA === mxcTmp, JSON.stringify(mxcCfg.process.env))
  check('TEMP/TMP 重定向到一次性临时目录', mxcEnv.TEMP === mxcTmp && mxcEnv.TMP === mxcTmp)
  check('egress/ingress 默认 deny（真断网）', mxcCfg.network.egress.default === 'deny' && mxcCfg.network.ingress.default === 'deny' && mxcCfg.network.ingress.hostLoopback === 'deny')
  check('UI 全禁（剪贴板/注入/窗口）', mxcCfg.ui.disable === true && mxcCfg.ui.clipboard === 'none' && mxcCfg.ui.injection === false)
  check('默认超时兜底 15 分钟', buildMxcConfig({ shellCmd, workspace: mxcWs, env: {}, tmpDir: mxcTmp, paths: mxcPaths }).process.timeout === MXC_DEFAULT_TIMEOUT_MS)

  console.log('\n== MXC：probe 输出解析（fail-safe）==')
  const ok = parseProbeOutput('{"isSupported":true,"availableMethods":["ProcessContainer"],"warnings":["Run wxc-host-prep.exe"]}')
  check('JSON 支持且识别 host-prep 提示', ok.supported && ok.reliable && ok.needsHostPrep, JSON.stringify(ok))
  const noPc = parseProbeOutput('{"isSupported":true,"availableMethods":["WindowsSandbox"]}')
  check('JSON 支持但无 ProcessContainer → 不启用', !noPc.supported, JSON.stringify(noPc))
  const noFlag = parseProbeOutput('{"IsSupported":false}')
  check('显式不支持 → supported=false', !noFlag.supported && noFlag.reliable, JSON.stringify(noFlag))
  const junk = parseProbeOutput('wxc-exec: some random crash text')
  check('乱文本解析不出 → fail-safe 不启用', !junk.supported && !junk.reliable, JSON.stringify(junk))

  console.log('\n== MXC：决策层闸门（决策层与强制层分离）==')
  check('默认 off 不启用', !shouldRunUnderMxc({ mode: 'off', risk: 'normal' }).use)
  check('auto + 普通命令 → 启用', shouldRunUnderMxc({ mode: 'auto', risk: 'normal', platform: 'win32' }).use)
  check('交互式会话不进 MXC', !shouldRunUnderMxc({ mode: 'on', interactive: true, risk: 'normal', platform: 'win32' }).use)
  check('完全访问模式不进 MXC', !shouldRunUnderMxc({ mode: 'on', bypass: true, risk: 'normal', platform: 'win32' }).use && !shouldRunUnderMxc({ mode: 'on', fullSandbox: true, risk: 'normal', platform: 'win32' }).use)
  check('联网命令保留审批链路（MXC 断网会掐死）', !shouldRunUnderMxc({ mode: 'on', risk: 'network', platform: 'win32' }).use)
  check('非 Windows 不启用', !shouldRunUnderMxc({ mode: 'on', risk: 'normal', platform: 'linux' }).use)

  console.log('\n== MXC：spawn 降级与执行器定位 ==')
  check('显式配置路径不存在 → 定位失败返回 null', resolveMxcExecPath({ sandbox_mxc_exec_path: 'Z:\\not-exist\\wxc-exec.exe' }) === null)
  const spawnMiss = spawnUnderMxc({ shellCmd, workspace: mxcWs, env: {}, execPath: 'Z:\\not-exist\\wxc-exec.exe' })
  check('找不到执行器 → 返回 error 走回落，绝不抛异常', !('proc' in spawnMiss) && /wxc-exec/.test(spawnMiss.error), JSON.stringify(spawnMiss))
  rmSync(mxcTmp, { recursive: true, force: true })

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  setTimeout(() => process.exit(fail ? 1 : 0), 250)
}
main().catch((e) => { console.error(e); process.exit(2) })
