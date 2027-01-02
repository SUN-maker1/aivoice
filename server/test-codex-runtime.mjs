// Codex 运行时按需下载安装器、二进制路径解析与运行时管理接口离线测试。
// CI 全量可跑（不访问外网）：用本地 HTTP mock 源 + 系统 tar.exe 打微型官方目录布局 tar.gz 包验证全流程；
// 绝不触发真实 130MB 官方包下载（所有 master install 接口测试仅在主机已存在二进制走 alreadyAvailable 分支时调用）。

import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { startServer } from './src/index.ts'
import { findCodexBinary } from './src/coreCodex/appServerClient.ts'
import {
  CODEX_WIN32_X64_SHA512_INTEGRITY,
  CODEX_RUNTIME_VERSION,
  assertSafeTarEntries,
  checkDiskFreeSpace,
  ensureCodexRuntimeInstalled,
  getCodexRuntimeState,
  installedRuntimeBinary,
  runtimeBinaryPathIn,
  sha512IntegrityOfBuffer,
} from './src/coreCodex/runtimeInstaller.ts'

let passed = 0
let failed = 0
const failures = []
function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  [PASS] ${name}`)
  } else {
    failed++
    failures.push(name)
    console.error(`  [FAIL] ${name}${detail ? ' :: ' + String(detail).slice(0, 500) : ''}`)
  }
}

const triple = process.platform === 'win32'
  ? (process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc')
  : process.platform === 'darwin'
    ? (process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin')
    : (process.arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl')
const exeName = process.platform === 'win32' ? 'codex.exe' : 'codex'
const sysTar = process.platform === 'win32'
  ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
  : 'tar'
const hasTar = process.platform !== 'win32' || existsSync(sysTar)

// 清理可能干扰路径优先级的环境变量，测试后恢复
const savedEnv = { AIVOICE_CODEX_BIN: process.env.AIVOICE_CODEX_BIN, AIVOICE_CODEX_RUNTIME_DIR: process.env.AIVOICE_CODEX_RUNTIME_DIR, AIVOICE_DATA: process.env.AIVOICE_DATA }
delete process.env.AIVOICE_CODEX_BIN
delete process.env.AIVOICE_CODEX_RUNTIME_DIR
delete process.env.AIVOICE_DATA

const dirs = []
function tmpDir(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

try {
  console.log('== A. 路径解析、tar 安全校验、磁盘与哈希纯单元测试 ==')
  {
    const d = tmpDir('cx-rt-unit-')
    const fakeBin = join(d, 'codex_runtime', 'vendor', triple, 'bin', exeName)
    mkdirSync(join(d, 'codex_runtime', 'vendor', triple, 'bin'), { recursive: true })
    writeFileSync(fakeBin, Buffer.alloc(1_100_000, 65))
    check('findCodexBinary 优先命中 dataDir/codex_runtime 下已安装二进制（不依赖 import.meta.url 的 require.resolve）',
      findCodexBinary('', { dataDir: d }) === fakeBin && installedRuntimeBinary(d) === fakeBin, `${findCodexBinary('', { dataDir: d })} vs ${fakeBin}`)
    check('显式 explicit 参数优先级高于 dataDir', findCodexBinary(fakeBin, { dataDir: tmpDir('cx-empty-') }) === fakeBin)
    const customBin = join(d, 'codex_runtime_custom', 'vendor', triple, 'bin', exeName)
    mkdirSync(join(d, 'codex_runtime_custom', 'vendor', triple, 'bin'), { recursive: true })
    writeFileSync(customBin, Buffer.alloc(1_100_000, 66))
    check('自编译定制内核目录 codex_runtime_custom 优先级高于官方 codex_runtime，低于 explicit',
      findCodexBinary('', { dataDir: d }) === customBin && findCodexBinary(fakeBin, { dataDir: d }) === fakeBin, findCodexBinary('', { dataDir: d }))
    check('getCodexRuntimeState 对空 dataDir 下无安装记录时返回 idle 初始态',
      getCodexRuntimeState(tmpDir('cx-fresh-state-')).phase === 'idle')

    let okValid = true
    try { assertSafeTarEntries(['package/', 'package/package.json', 'package/vendor/x/bin/codex.exe']) } catch { okValid = false }
    check('assertSafeTarEntries 接受标准 package/ 目录布局', okValid)

    let blocked = 0
    for (const bad of [['../evil'], ['/abs/evil'], ['C:/evil.exe'], ['package/../../outside'], ['other_root/file.txt']]) {
      try { assertSafeTarEntries(bad) } catch { blocked++ }
    }
    check('assertSafeTarEntries 拦截 ../ 穿越、绝对路径、Windows 盘符与非 package/ 根目录（5/5）', blocked === 5, `blocked=${blocked}`)

    check('官方 0.180.0-win32-x64 硬编码 SHA512 integrity 格式合法且版本号锁定', /^sha512-[A-Za-z0-9+/]{86}==$/.test(CODEX_WIN32_X64_SHA512_INTEGRITY) && CODEX_RUNTIME_VERSION === '0.180.0')
    check('sha512IntegrityOfBuffer 计算正确', sha512IntegrityOfBuffer(Buffer.from('abc')) === 'sha512-' + createHash('sha512').update('abc').digest('base64'))

    const dsOk = checkDiskFreeSpace(d, 1024)
    const dsTooBig = checkDiskFreeSpace(d, Number.MAX_SAFE_INTEGER - 1024)
    check('checkDiskFreeSpace 正常空间放行、超大需求拒绝并给出可读中文提示', dsOk.ok === true && dsTooBig.ok === false && dsTooBig.message.includes('磁盘剩余空间不足'), dsTooBig.message)
  }

  console.log('== B. Mock tarball HTTP 源全流程：下载→SHA512→安全解压→原子替换/回滚/single-flight ==')
  if (!hasTar) {
    console.log('  [SKIP] 系统 tar 不可用，跳过 tar 集成子项')
  } else {
    // 构造两份不同内容的合法微型运行时包（模拟官方 tar.gz 目录结构）
    function makeTarball(marker) {
      const root = tmpDir('cx-tgz-src-')
      const vdir = join(root, 'package', 'vendor', triple)
      mkdirSync(join(vdir, 'bin'), { recursive: true })
      writeFileSync(join(root, 'package', 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.180.0-win32-x64' }))
      writeFileSync(join(vdir, 'codex-package.json'), JSON.stringify({ version: '0.180.0', layout: 1 }))
      writeFileSync(join(vdir, 'bin', exeName), marker)
      const outTgz = join(tmpDir('cx-tgz-out-'), 'pkg.tgz')
      execFileSync(sysTar, ['-czf', outTgz, '-C', root, 'package'], { stdio: 'pipe' })
      return readFileSync(outTgz)
    }

    const bufV1 = makeTarball('FAKE_OFFICIAL_CODEX_V1_PAYLOAD_'.repeat(20))
    const bufV2 = makeTarball('FAKE_OFFICIAL_CODEX_V2_PAYLOAD_'.repeat(20))
    let downloadCount = 0
    const mock = createServer((req, res) => {
      if (req.url === '/v1.tgz') {
        downloadCount++
        res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': bufV1.length })
        res.end(bufV1)
        return
      }
      if (req.url === '/v2.tgz') {
        downloadCount++
        res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': bufV2.length })
        res.end(bufV2)
        return
      }
      res.writeHead(404); res.end()
    })
    await new Promise((r) => mock.listen(0, '127.0.0.1', r))
    const mUrl = `http://127.0.0.1:${mock.address().port}`
    const baseOpts = { minBinaryBytes: 10, smokeTest: false }

    try {
      const dir1 = tmpDir('cx-rt-install-')
      const r1 = await ensureCodexRuntimeInstalled({
        dataDir: dir1, urls: [`${mUrl}/v1.tgz`], expectedIntegrity: sha512IntegrityOfBuffer(bufV1), forceDownload: true, ...baseOpts,
      })
      const installedBin = runtimeBinaryPathIn(dir1)
      check('从本地 mock 源下载并安装后返回 ready/percent=100，且二进制内容精确落盘',
        r1.ok === true && r1.alreadyInstalled === false && r1.runtime.phase === 'ready' && r1.runtime.percent === 100 &&
        existsSync(installedBin) && readFileSync(installedBin, 'utf8').includes('FAKE_OFFICIAL_CODEX_V1_PAYLOAD'), JSON.stringify(r1.runtime))

      check('安装落盘后 install-info.json 存在、临时 .codex_runtime_work 工作目录已自动清理干净',
        existsSync(join(dir1, 'codex_runtime', 'install-info.json')) && !existsSync(join(dir1, '.codex_runtime_work')))
      check('安装完成后 findCodexBinary 在 dataDir 下直接找到新装运行时', findCodexBinary('', { dataDir: dir1 }) === installedBin)

      const countBefore = downloadCount
      const rAgain = await ensureCodexRuntimeInstalled({ dataDir: dir1, urls: [`${mUrl}/v1.tgz`], expectedIntegrity: sha512IntegrityOfBuffer(bufV1), ...baseOpts })
      check('未 forceDownload 时已有运行时的重复请求直接幂等命中 alreadyInstalled，不再发起网络下载',
        rAgain.alreadyInstalled === true && downloadCount === countBefore)

      // single-flight：3 个并发 forceDownload 请求只触发 1 次 HTTP 下载
      downloadCount = 0
      const conc = await Promise.all([1, 2, 3].map(() => ensureCodexRuntimeInstalled({
        dataDir: dir1, urls: [`${mUrl}/v2.tgz`], expectedIntegrity: sha512IntegrityOfBuffer(bufV2), forceDownload: true, ...baseOpts,
      })))
      check('single-flight 并发去重：3 个并发 forceDownload 共享同一 Promise，仅发起 1 次下载并原子替换为新版本内容',
        conc.every((x) => x.ok === true) && downloadCount === 1 && readFileSync(installedBin, 'utf8').includes('FAKE_OFFICIAL_CODEX_V2_PAYLOAD'),
        `downloadCount=${downloadCount}`)

      // 恶意/损坏包 SHA512 不匹配：拒绝安装，且原有可用 v2 二进制完好无损（回滚/未触碰保证）
      const countBeforeBad = downloadCount
      let badErr = ''
      try {
        await ensureCodexRuntimeInstalled({
          dataDir: dir1, urls: [`${mUrl}/v1.tgz`], expectedIntegrity: sha512IntegrityOfBuffer(Buffer.from('CORRUPTED_OR_ATTACKER_TARBALL')),
          forceDownload: true, ...baseOpts,
        })
      } catch (e) { badErr = String(e?.message || e) }
      check('SHA512 校验不一致的下载包被拒绝安装（报错含完整性校验失败）',
        badErr.includes('完整性校验失败') && downloadCount === countBeforeBad + 1, badErr)
      check('篡改包失败回滚/保护：磁盘上原有已安装 v2 二进制内容未被破坏，状态如实记录 error',
        readFileSync(installedBin, 'utf8').includes('FAKE_OFFICIAL_CODEX_V2_PAYLOAD') && getCodexRuntimeState(dir1).phase === 'error')

      // 磁盘空间不足：在发起任何下载请求之前就拦截
      const countBeforeDisk = downloadCount
      let diskErr = ''
      try {
        await ensureCodexRuntimeInstalled({
          dataDir: dir1, urls: [`${mUrl}/v1.tgz`], expectedIntegrity: sha512IntegrityOfBuffer(bufV1), forceDownload: true,
          minFreeBytes: Number.MAX_SAFE_INTEGER - 1024, ...baseOpts,
        })
      } catch (e) { diskErr = String(e?.message || e) }
      check('磁盘剩余空间不足时在下载前直接拒绝（0 额外网络请求）',
        diskErr.includes('磁盘剩余空间不足') && downloadCount === countBeforeDisk, `downloadCount=${downloadCount}`)
    } finally {
      await new Promise((r) => mock.close(r))
    }
  }

  console.log('== C. /api/codex/status 与 /api/codex/runtime/install HTTP 权限与零泄露测试 ==')
  {
    const dir = tmpDir('cx-rt-srv-')
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      access_token: 'rt-master-tok',
      pair_devices: [{ token_sha: createHash('sha256').update('paired-phone-dev-tok').digest('hex'), name: 'phone' }],
      model: 'm1',
      providers: [{ id: 'p1', name: 'p1', base_url: 'http://127.0.0.1:9/v1', api_key: 'k', models: ['m1'] }],
      skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
    }))
    const srv = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir })
    const base = `http://127.0.0.1:${srv.port}`
    const mH = { 'Content-Type': 'application/json', 'X-Access-Token': 'rt-master-tok' }
    try {
      const s1 = await fetch(`${base}/api/codex/status`, { headers: mH }).then((r) => r.json())
      const raw1 = JSON.stringify(s1)
      check('/api/codex/status 返回 engine=legacy 默认、canSwitch、binaryAvailable、runtimeVersion、autoDownloadSupported 字段',
        s1.ok === true && s1.engine === 'legacy' && typeof s1.canSwitch === 'boolean' && typeof s1.binaryAvailable === 'boolean' && s1.runtimeVersion === CODEX_RUNTIME_VERSION && typeof s1.autoDownloadSupported === 'boolean', raw1.slice(0, 300))
      check('/api/codex/status 返回 runtimeKind（custom/official/none）标识当前二进制为自编译还是官方原版',
        ['custom', 'official', 'none'].includes(s1.runtimeKind), String(s1.runtimeKind))
      check('/api/codex/status 绝不泄露模型网关内部 token 或 MCP 内部 token（含 tokenDigest 仅为摘要）',
        !raw1.includes(srv.getCodexGatewayInfo().token) && !raw1.includes(srv.getCodexMcpInfo().token))

      // 显式伪造 X-Access-Token（→401）、跨站 CSRF 不带 token（→401）、真实已配对设备令牌（→403 非主身份）三层越权测试
      const badAuth = await fetch(`${base}/api/codex/runtime/install`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Access-Token': 'forged-wrong-token' }, body: '{}' })
      const csrfAuth = await fetch(`${base}/api/codex/runtime/install`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com', 'Sec-Fetch-Site': 'cross-site' }, body: '{}' })
      check('POST /api/codex/runtime/install 伪造 X-Access-Token 返回 401，跨站 CSRF 回环请求返回 401（不被本机白名单放行）',
        badAuth.status === 401 && csrfAuth.status === 401, `badAuth=${badAuth.status} csrf=${csrfAuth.status}`)

      const devH = { 'Content-Type': 'application/json', 'X-Access-Token': 'paired-phone-dev-tok' }
      const devInst = await fetch(`${base}/api/codex/runtime/install`, { method: 'POST', headers: devH, body: '{}' })
      const devStatus = await fetch(`${base}/api/codex/status`, { headers: devH }).then((r) => r.json())
      check('已配对非主设备令牌：GET status 正常可读但 canSwitch=false，POST install 被 isMasterRequest 拒绝（403）',
        devStatus.ok === true && devStatus.canSwitch === false && devInst.status === 403, `statusCanSwitch=${devStatus.canSwitch} inst=${devInst.status}`)

      // 本机已存在官方二进制时 master 调用走 alreadyAvailable 幂等分支（绝不下载 130MB）；CI 无二进制时跳过此分支
      const hostBin = findCodexBinary('', { dataDir: dir })
      if (hostBin) {
        const mInst = await fetch(`${base}/api/codex/runtime/install`, { method: 'POST', headers: mH, body: '{}' }).then((r) => r.json())
        check('本机已有官方 Codex 二进制时 master 调安装接口走 alreadyAvailable 幂等返回（不重复下载）',
          mInst.ok === true && mInst.alreadyAvailable === true && !JSON.stringify(mInst).includes(srv.getCodexMcpInfo().token), JSON.stringify(mInst).slice(0, 200))
      }

      // 切换开关接口与 status 联动，最后恢复 legacy 默认
      await fetch(`${base}/api/config`, { method: 'POST', headers: mH, body: JSON.stringify({ agent_engine: 'codex-rs' }) })
      const sOn = await fetch(`${base}/api/codex/status`, { headers: mH }).then((r) => r.json())
      await fetch(`${base}/api/config`, { method: 'POST', headers: mH, body: JSON.stringify({ agent_engine: 'legacy' }) })
      const sOff = await fetch(`${base}/api/codex/status`, { headers: mH }).then((r) => r.json())
      check('/api/config 切 agent_engine 后 /api/codex/status 的 engine 实时同步（codex-rs ↔ legacy），无需重启进程',
        sOn.engine === 'codex-rs' && sOff.engine === 'legacy', `on=${sOn.engine} off=${sOff.engine}`)
    } finally {
      await srv.close().catch(() => {})
      try { srv.sessions.close() } catch { /* ignore */ }
    }
  }
} finally {
  if (savedEnv.AIVOICE_CODEX_BIN !== undefined) process.env.AIVOICE_CODEX_BIN = savedEnv.AIVOICE_CODEX_BIN
  if (savedEnv.AIVOICE_CODEX_RUNTIME_DIR !== undefined) process.env.AIVOICE_CODEX_RUNTIME_DIR = savedEnv.AIVOICE_CODEX_RUNTIME_DIR
  if (savedEnv.AIVOICE_DATA !== undefined) process.env.AIVOICE_DATA = savedEnv.AIVOICE_DATA
  for (const d of dirs) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }) } catch { /* ignore */ }
  }
}

console.log(`\n=== Codex 运行时下载安装与管理接口测试：${passed} 通过 / ${failed} 失败 ===`)
if (failed) {
  console.error('失败项：', failures.join(' | '))
  process.exit(1)
}
setTimeout(() => process.exit(0), 1500).unref()
