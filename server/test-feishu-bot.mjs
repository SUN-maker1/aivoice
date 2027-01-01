// 飞书 bot 离线测试：纯函数与默认关闭契约，不连外网、不启动飞书长连接。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import {
  feishuConvId, parseFeishuText, parseFeishuMessage, shouldHandleFeishuEvent,
  splitFeishuReply, verifyFeishuSignature, feishuBotStatus,
  buildConfirmCard, buildChoiceCard, buildProgressCard, buildFinalCard,
  parseCardAction, cardActionAllowed,
  registerFeishuBotRoutes, startFeishuBot, stopFeishuBot,
} from './src/lib/integrations/feishuBot.ts'

let pass = 0
const ok = async (name, fn) => { await fn(); pass++; console.log('  [PASS]', name) }

const cfg = { enabled: true, mode: 'ws', app_id: 'cli_test', app_secret: 'sec', group_require_mention: true }
const p2p = { sender: { sender_type: 'user', sender_id: { open_id: 'ou_1' } }, message: { chat_id: 'oc_1', chat_type: 'p2p', content: '{"text":"你好"}', message_id: 'om_1' } }
const groupNoMention = { sender: { sender_type: 'user' }, message: { chat_id: 'oc_g', chat_type: 'group', content: '{"text":"@_user_1 帮我查一下"}', mentions: [], message_id: 'om_2' } }
const groupMention = { sender: { sender_type: 'user' }, message: { chat_id: 'oc_g', chat_type: 'group', content: '{"text":"@_user_1 帮我查一下"}', mentions: [{ key: '@_user_1' }], message_id: 'om_3' } }

console.log('== 默认关闭 ==')
await ok('未启用时不建立连接', () => {
  assert.equal(feishuBotStatus().enabled, false)
  assert.equal(feishuBotStatus().running, false)
  assert.ok(feishuBotStatus().setup_hint.includes('im.message.receive_v1'))
})
await ok('startFeishuBot 未启用时无副作用', async () => {
  await startFeishuBot({ dataDir: '/tmp', configPath: '/tmp/config.json' }, 8080)
  assert.equal(feishuBotStatus().running, false)
  stopFeishuBot()
})

console.log('== 文本与会话隔离 ==')
await ok('解析 content 并剥离 @ 占位符', () => {
  assert.equal(parseFeishuText('{"text":"@_user_1 帮我查一下"}', [{ key: '@_user_1' }]), '帮我查一下')
  assert.equal(parseFeishuText('纯文本'), '纯文本')
})
await ok('每个 chat_id 独立且确定性映射到 conv_id', () => {
  assert.equal(feishuConvId('oc_1'), feishuConvId('oc_1'))
  assert.notEqual(feishuConvId('oc_1'), feishuConvId('oc_g'))
  assert.ok(feishuConvId('oc_1').startsWith('feishu_'))
})
await ok('超长回复按分隔符分片', () => {
  const parts = splitFeishuReply('第一段\n'.repeat(300), 800)
  assert.ok(parts.length > 1)
  assert.ok(parts.every((p) => p.length <= 800))
})

console.log('== 事件准入 ==')
await ok('未启用时拒绝全部事件', () => {
  assert.equal(shouldHandleFeishuEvent(p2p, { ...cfg, enabled: false }), false)
})
await ok('私聊放行', () => assert.equal(shouldHandleFeishuEvent(p2p, cfg), true))
await ok('群聊默认要求 @ 机器人', () => {
  assert.equal(shouldHandleFeishuEvent(groupNoMention, cfg), false)
  assert.equal(shouldHandleFeishuEvent(groupMention, cfg), true)
  assert.equal(shouldHandleFeishuEvent(groupNoMention, { ...cfg, group_require_mention: false }), true)
})
await ok('bot 自身消息不处理', () => {
  assert.equal(shouldHandleFeishuEvent({ ...p2p, sender: { sender_type: 'bot' } }, cfg), false)
})
await ok('chat/user 白名单生效', () => {
  assert.equal(shouldHandleFeishuEvent(p2p, { ...cfg, allow_chats: ['oc_other'] }), false)
  assert.equal(shouldHandleFeishuEvent(p2p, { ...cfg, allow_users: ['ou_other'] }), false)
  assert.equal(shouldHandleFeishuEvent(p2p, { ...cfg, allow_chats: ['oc_1'], allow_users: ['ou_1'] }), true)
})

console.log('== 验签 ==')
await ok('webhook 签名校验', () => {
  const raw = '{"type":"url_verification"}'
  const ts = '1700000000', nonce = 'abc', key = 'secret'
  const sig = createHash('sha256').update(ts + nonce + key + raw).digest('hex')
  assert.equal(verifyFeishuSignature(raw, ts, nonce, sig, key), true)
  assert.equal(verifyFeishuSignature(raw, ts, nonce, sig, 'wrong'), false)
  assert.equal(verifyFeishuSignature(raw, '', nonce, sig, key), false)
})

console.log('== 多类型消息解析 ==')
await ok('text / image / file / post 统一解析', () => {
  assert.equal(parseFeishuMessage({ message_type: 'text', content: '{"text":"@_user_1 你好"}', mentions: [{ key: '@_user_1' }] }).text, '你好')
  const img = parseFeishuMessage({ message_type: 'image', content: '{"image_key":"img_1"}' })
  assert.equal(img.kind, 'image')
  assert.deepEqual(img.imageKeys, ['img_1'])
  const file = parseFeishuMessage({ message_type: 'file', content: '{"file_key":"fk_1","file_name":"a.txt"}' })
  assert.equal(file.kind, 'file')
  assert.equal(file.fileKey, 'fk_1')
  assert.equal(file.fileName, 'a.txt')
  const post = parseFeishuMessage({
    message_type: 'post',
    content: JSON.stringify({ zh_cn: { title: '周报', content: [[{ tag: 'text', text: '看这里' }, { tag: 'img', image_key: 'img_2' }]] } }),
  })
  assert.equal(post.kind, 'post')
  assert.ok(post.text.includes('周报') && post.text.includes('看这里'))
  assert.deepEqual(post.imageKeys, ['img_2'])
})

console.log('== 卡片构造与回调解析 ==')
await ok('确认卡：2.0 结构 + 回调 value 携带 id/ok/session', () => {
  const card = buildConfirmCard({ id: 'c1', tool: 'ws_write_file', ws: 'demo', path: 'a.txt', exists: true, chars: 12, preview: 'hello' })
  assert.equal(card.schema, '2.0')
  const json = JSON.stringify(card)
  assert.ok(json.includes('"a":"confirm"'))
  assert.ok(json.includes('"id":"c1"'))
  assert.ok(json.includes('"s":true'))
  assert.ok(json.includes('"ok":false'))
  const resolved = buildConfirmCard({ id: 'c1', tool: 'ws_write_file', ws: 'demo', path: 'a.txt' }, { ok: true })
  assert.ok(!JSON.stringify(resolved).includes('"callback"'))
  assert.ok(JSON.stringify(resolved).includes('已允许'))
})
await ok('选择卡：选项按钮 + 取消 + 自定义回答提示', () => {
  const card = buildChoiceCard({ id: 'q1', question: '选哪个方案', options: [{ id: 'a', title: '方案A', detail: 'd', recommended: true }, { id: 'b', title: '方案B' }], allow_custom: true })
  const json = JSON.stringify(card)
  assert.equal(card.schema, '2.0')
  assert.ok(json.includes('"a":"choice"') && json.includes('"opt":"a"') && json.includes('"opt":""'))
  assert.ok(json.includes('自定义回答'))
  const resolved = buildChoiceCard({ id: 'q1', question: '选哪个方案', options: [] }, { optionId: 'a', optionTitle: '方案A' })
  assert.ok(JSON.stringify(resolved).includes('方案A'))
  assert.ok(!JSON.stringify(resolved).includes('"callback"'))
})
await ok('进度卡与收尾卡保持 2.0 且不超长', () => {
  const p = buildProgressCard({ title: '正在处理…', lines: ['已读取 a.txt'], answer: '部分输出', elapsedSec: 3, toolCount: 2 })
  assert.equal(p.schema, '2.0')
  assert.ok(JSON.stringify(p).includes('工具 2 次'))
  const f = buildFinalCard({ ok: true, answer: 'x'.repeat(30000), elapsedSec: 5, toolCount: 3 })
  assert.equal(f.schema, '2.0')
  assert.ok(JSON.stringify(f).length < 30000)
  const stopped = buildFinalCard({ ok: false, stopped: true, answer: '已停止前的内容' })
  assert.ok(JSON.stringify(stopped).includes('已停止'))
})
await ok('卡片回调解析：扁平事件与白名单口径', () => {
  const act = parseCardAction({ operator: { open_id: 'ou_1' }, context: { open_chat_id: 'oc_1', open_message_id: 'om_1' }, action: { value: { a: 'confirm', id: 'c1', ok: true } } })
  assert.equal(act.chatId, 'oc_1')
  assert.equal(act.operatorOpenId, 'ou_1')
  assert.equal(act.value.a, 'confirm')
  assert.equal(parseCardAction({}), null)
  assert.equal(cardActionAllowed(act, cfg), true)
  assert.equal(cardActionAllowed(act, { ...cfg, allow_users: ['ou_other'] }), false)
  assert.equal(cardActionAllowed(act, { ...cfg, allow_chats: ['oc_other'] }), false)
  assert.equal(cardActionAllowed(act, { ...cfg, enabled: false }), false)
})

console.log('== 路由默认关闭 ==')
const app = new Hono()
registerFeishuBotRoutes(app, { dataDir: '/tmp', configPath: '/tmp/config.json' })
const st = await app.request('/api/feishu-bot/status')
assert.equal(st.status, 200)
const stj = await st.json()
assert.equal(stj.ok, true)
assert.equal(stj.enabled, false)
pass++
const ev = await app.request('/feishu/event', { method: 'POST', body: '{}' })
assert.equal(ev.status, 404)
pass++
console.log('  [PASS] 状态路由可用、webhook 未启用时 404')

console.log('== 配置路由 ==')
const tmpDir = mkdtempSync(join(tmpdir(), 'feishu-bot-'))
try {
  const app2 = new Hono()
  registerFeishuBotRoutes(app2, { dataDir: tmpDir, configPath: join(tmpDir, 'config.json') })
  const r = await app2.request('/api/feishu-bot/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false, mode: 'ws', app_id: 'cli_x', app_secret: 'sec_x', allow_chats: ['oc_1'], allow_users: ['ou_1'] }),
  })
  const j = await r.json()
  assert.equal(j.ok, true)
  assert.equal(j.has_secret, true)
  const saved = JSON.parse(readFileSync(join(tmpDir, 'config.json'), 'utf-8'))
  assert.equal(saved.feishu_bot.app_id, 'cli_x')
  assert.deepEqual(saved.feishu_bot.allow_chats, ['oc_1'])
  assert.deepEqual(saved.feishu_bot.allow_users, ['ou_1'])
  const st2 = await (await app2.request('/api/feishu-bot/status')).json()
  assert.equal(st2.busy, 0)
  assert.equal(st2.pending_choices, 0)
  pass++
  console.log('  [PASS] 配置只写 feishu_bot 并热重启（未启用时不连飞书）')
} finally {
  rmSync(tmpDir, { recursive: true, force: true })
}

console.log(`\n飞书 bot 离线校验：${pass} 通过 / 0 失败`)
