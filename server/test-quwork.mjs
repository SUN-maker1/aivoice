// QuWork 本地接入离线测试：凭据读取（sqlite + 字节扫描降级）、过期判定、
// 聊天模型过滤、runtime cache 能力检测、默认模型读取。
// 不联网：网关探测函数不在本测试覆盖（见冒烟验证）。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import {
  isQuworkProvider,
  isQuworkChatModel,
  readQuworkSession,
  loadQuworkRuntimeMeta,
  loadQuworkPreferredModel,
  quworkInstalled,
} from './src/lib/llm/quworkLocal.ts'

let pass = 0
let fail = 0
function ok(cond, name, extra = '') {
  if (cond) {
    pass++
    console.log('  ✓', name)
  } else {
    fail++
    console.log('  ✗', name, extra)
  }
}

function makeDataDir() {
  return mkdtempSync(join(tmpdir(), 'quwork-test-'))
}

function writeSessionDb(dir, sessionJson, opts = {}) {
  mkdirSync(dir, { recursive: true })
  const db = new Database(join(dir, 'qurwork-desktop.sqlite'))
  db.exec('CREATE TABLE auth_session (id INTEGER PRIMARY KEY, schema_version INTEGER, session_json TEXT, updated_at TEXT)')
  db.prepare('INSERT INTO auth_session (schema_version, session_json, updated_at) VALUES (1, ?, ?)').run(
    JSON.stringify(sessionJson), new Date().toISOString(),
  )
  db.close()
  if (opts.runtimeCache) {
    writeFileSync(join(dir, 'qurwork-model-runtime-cache.json'), JSON.stringify(opts.runtimeCache))
  }
}

const FUTURE = Date.now() + 30 * 24 * 3600 * 1000
const TOKEN = 'sk-test1234567890abcdef12345678'

// ---- 1. sqlite 正常读取 ----
{
  const dir = makeDataDir()
  process.env.QUWORK_DATA_DIR = dir
  writeSessionDb(dir, { accessToken: 'jwt.x.y', expiresAt: FUTURE, llmToken: TOKEN, user: { username: '13800000000' } })
  ok(quworkInstalled(), 'installed 探测：数据目录存在时为 true')
  const s = readQuworkSession()
  ok(!!s, 'sqlite 读到 session')
  ok(s?.llmToken === TOKEN, 'llmToken 正确读出', String(s?.llmToken))
  ok(s?.expiresAt === FUTURE, 'expiresAt 正确读出')
  rmSync(dir, { recursive: true, force: true })
}

// ---- 2. 过期 token 视为未登录 ----
{
  const dir = makeDataDir()
  process.env.QUWORK_DATA_DIR = dir
  writeSessionDb(dir, { accessToken: 'jwt.x.y', expiresAt: Date.now() - 1000, llmToken: TOKEN, user: {} })
  const s = readQuworkSession()
  ok(s === null, '过期 token 返回 null')
  rmSync(dir, { recursive: true, force: true })
}

// ---- 3. sqlite 打不开时降级为原始字节扫描 ----
{
  const dir = makeDataDir()
  process.env.QUWORK_DATA_DIR = dir
  mkdirSync(dir, { recursive: true })
  // 伪造一个非 sqlite 文件（内部塞 token JSON），驱动 sqlite 打开失败走降级路径
  const junk = Buffer.from('\x00\x01binary junk\r\n{"accessToken":"a","expiresAt":' + (Date.now() + 86400000) + ',"llmToken":"' + TOKEN + '","user":{}}\r\nmore junk', 'utf8')
  writeFileSync(join(dir, 'qurwork-desktop.sqlite'), junk)
  const s = readQuworkSession()
  ok(!!s, '字节扫描降级读到 token', JSON.stringify(s))
  ok(s?.llmToken === TOKEN, '降级路径 llmToken 正确', String(s?.llmToken))
  rmSync(dir, { recursive: true, force: true })
}

// ---- 4. 聊天模型过滤 ----
{
  ok(isQuworkChatModel('deepseek-flash', ['text']), 'text 标签 → 聊天模型')
  ok(isQuworkChatModel('Doubao-Seed-2.0-pro', []), '已知 chat 族（Doubao-Seed-2.0）→ 聊天模型')
  ok(isQuworkChatModel('qwen4-max', []), '已知 chat 族（qwen4）→ 聊天模型')
  ok(isQuworkChatModel('glm-5.4', ['text']), 'glm-5.4 → 聊天模型')
  ok(!isQuworkChatModel('Doubao-Seedream-5.0', ['image']), 'image 标签 → 剔除')
  ok(!isQuworkChatModel('wan3.0-video', ['video', 'audio']), 'video 标签 → 剔除')
  ok(!isQuworkChatModel('mimo-v2.5-tts', []), 'tts 命名 → 剔除')
  ok(!isQuworkChatModel('text-embedding-v4', []), 'embedding → 剔除')
  ok(!isQuworkChatModel('gpt-image-2.5', ['image']), '生图 → 剔除')
  ok(!isQuworkChatModel('doubao-seedance-2-0-260128', ['audio', 'video']), '视频生成 → 剔除')
  ok(!isQuworkChatModel('MiniMax-H3', ['video']), '视频模型 → 剔除')
  ok(!isQuworkChatModel('coze-2-2-turbo-261215', []), 'coze 代理 → 剔除')
  ok(!isQuworkChatModel('qwen-image-2.0', []), 'qwen-image → 剔除')
}

// ---- 5. runtime cache 能力检测（上下文档位 / 视觉 / 思考档位）----
{
  const dir = makeDataDir()
  process.env.QUWORK_DATA_DIR = dir
  writeSessionDb(dir, { accessToken: 'a', expiresAt: FUTURE, llmToken: TOKEN }, {
    runtimeCache: {
      schema: 1,
      model: {
        defaultModel: { providerId: 'qurwork', modelId: 'deepseek-flash' },
        providers: [
          {
            id: 'qurwork',
            baseURL: 'https://llm.quwork.cn/v1',
            models: [
              { id: 'deepseek-flash', contextWindow: 1000000, maxTokens: 384000, supportsImage: true, reasoningEfforts: { off: 'off', low: 'low', high: 'high', max: 'max' }, defaultEffort: 'high', name: 'DeepSeek-V4.1-Flash' },
              { id: 'glm-5.4', contextWindow: 1000000, maxTokens: 128000, supportsImage: true, name: 'GLM-5.4' },
              { id: 'other-provider-model', contextWindow: 1, providers: [] },
            ],
          },
          { id: 'third-party', baseURL: 'https://elsewhere.example/v1', models: [{ id: 'foreign', contextWindow: 9, supportsImage: false }] },
        ],
      },
    },
  })
  const meta = loadQuworkRuntimeMeta()
  ok(meta.get('deepseek-flash')?.ctx === 1000000, '上下文档位检测：deepseek-flash = 1M', JSON.stringify(meta.get('deepseek-flash')))
  ok(meta.get('deepseek-flash')?.vision === true, '视觉能力检测：deepseek-flash supportsImage')
  ok(JSON.stringify(meta.get('deepseek-flash')?.efforts) === '["off","low","high","max"]', '思考档位检测：off/low/high/max')
  ok(meta.get('glm-5.4')?.ctx === 1000000, 'glm-5.4 上下文 = 1M')
  ok(!meta.has('foreign'), '第三方 provider 的模型不混入')
  ok(loadQuworkPreferredModel() === 'deepseek-flash', '默认模型读取：deepseek-flash')
  rmSync(dir, { recursive: true, force: true })
}

// ---- 6. provider 标记 ----
{
  ok(isQuworkProvider({ id: 'quwork', quwork: 'local' }), '标记识别：quwork=local')
  ok(isQuworkProvider({ id: 'quwork' }), '标记识别：id=quwork')
  ok(!isQuworkProvider({ id: 'zcode-plan', zcode: 'plan' }), '不误伤其它运营商')
  delete process.env.QUWORK_DATA_DIR
}

console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
