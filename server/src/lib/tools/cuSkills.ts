// CU 目标级技能：把高频多步流程收敛为一次工具调用 + 本地自校验状态机（零逐步模型往返）。
// 泛化原则：不写死软件像素坐标；优先结构化 items / hwnd 定位（不解析 for_model 文本、不依赖窗口标题等于应用名），
// 选中会话后在发送前 assert_text 核对，发送后单独复核：复核不到不判硬失败防重发（表情/图片/延迟属正常）。

import type { ConfigStore } from '../../config.js'

export interface CuSkillDeps {
  run: (args: Record<string, any>) => Promise<any>
  /** 通用视觉聊天发送状态机（由 computerUse 注入）：UIA 不可用的自绘/Chromium 聊天软件走这条 */
  visualSend?: (o: { appName: string; hwnd: number; match: string; messages: string[] }) => Promise<Record<string, any>>
  convId?: string
  dataDir?: string
  cfgStore?: ConfigStore
}

export async function executeSendMessageSkill(
  args: Record<string, any>,
  deps: CuSkillDeps,
): Promise<Record<string, any>> {
  const app = String(args.app || args.target || '').trim()
  const contact = String(args.match || args.contact || '').trim()
  const msgs: string[] = []
  if (Array.isArray(args.messages)) for (const x of args.messages) { const s = String(x ?? '').trim(); if (s) msgs.push(s) }
  if (!msgs.length) { const one = String(args.text || '').trim(); if (one) msgs.push(one) }
  const text = msgs[msgs.length - 1] || ''
  if (!app || !contact || !msgs.length) {
    return { ok: false, summary: '缺少参数', for_model: 'send_message 需要 app（应用名，如 QQ/微信/钉钉）、match（联系人/群名）、text（消息内容）或 messages（多条消息数组）。' }
  }

  if (/^(微信|wechat|weixin)$/i.test(app)) {
    return deps.run({ action: 'wechat_send', match: contact, text: msgs[0], ...(msgs.length > 1 ? { messages: msgs } : {}) })
  }

  const res = await deps.run({ action: 'focus_app', target: app, observe: false })
  if (res?.interrupted === 'human_takeover') return res
  if (res?.ok === false) return res

  if (/【登录\/验证界面|网络连接中|账密登录|扫码登录/.test(String(res?.for_model || ''))) {
    const untilRes = await deps.run({ action: 'until', condition: `进入「${app}」主界面，出现搜索框或聊天列表`, timeout_ms: 60_000, match: app })
    if (untilRes?.interrupted === 'human_takeover') return untilRes
  }

  const hwnd = Number(res?.hwnd || /hwnd=(\d+)/.exec(String(res?.for_model || ''))?.[1] || 0) || 0
  const hwndArg = hwnd > 0 ? { hwnd } : {}
  const uiaUseful = Number(res?.uia_useful ?? 99)
  // QQ NT 等 Qt 自绘窗会暴露 ~10 个无业务文字的空壳控件（uia_useful 常在 9~10、self_drawn=false），
  // 若只看 <3 会误走 UIA 计划路径（搜索/联系人全盲试 + assert_text 反复 1.6s 判定最后失败）。控件稀少且 ≤15 个时按自绘走视觉状态机。
  const sparseUia = Array.isArray(res?.items) && res.items.length > 0 && res.items.length <= 15 && uiaUseful <= 15
  const isSelfDrawn = res?.self_drawn === true || uiaUseful < 3 || sparseUia
  if (isSelfDrawn && deps.visualSend && hwnd > 0) {
    return deps.visualSend({ appName: app, hwnd, match: contact, messages: msgs })
  }

  const items = Array.isArray(res?.items) ? res.items : []
  const focusText = String(res?.for_model || '')
  const editItem = items.find((it: any) => it && it.type === 'Edit' && /搜索|search|查找/i.test(String(it.name || '')))
    || items.find((it: any) => it && it.type === 'Edit')
  const btnItem = items.find((it: any) => it && it.type === 'Button' && /搜索|search/i.test(String(it.name || '')))
  const searchEdit = editItem ? `#${String(editItem.id || '').replace(/^e/i, '')}` : (focusText.match(/#(\d+)\s+Edit\s*"([^"]*搜索[^"]*|[^"]*[Ss]earch[^"]*|[^"]*查找[^"]*)"/)?.[0] ? '#' + (focusText.match(/#(\d+)\s+Edit\s*"([^"]*搜索[^"]*|[^"]*[Ss]earch[^"]*|[^"]*查找[^"]*)"/)![1]) : null)
  const searchBtn = !searchEdit ? (focusText.match(/#(\d+)\s+\S+\s*"([^"]*搜索[^"]*|[^"]*[Ss]earch[^"]*)"/)?.[1] ? '#' + focusText.match(/#(\d+)\s+\S+\s*"([^"]*搜索[^"]*|[^"]*[Ss]earch[^"]*)"/)![1] : null) : null

  const fillContactSteps = searchEdit
    ? [{ action: 'uia', ...hwndArg, target: searchEdit, op: 'set_value', text: contact }]
    : [
        searchBtn
          ? { action: 'click', ...hwndArg, target: searchBtn }
          : { action: 'click', ...hwndArg, target: '搜索', fallback: { action: 'key', ctrl: true, keys: 'f' } },
        { action: 'wait', ...hwndArg, timeout_ms: 120 },
        { action: 'type', ...hwndArg, text: contact },
      ]

  // 通用「计划-校验」运行时：wait_for 失败用只读 ping 兜底继续（不提前回车、不双击联系人），发送前 assert_text 核对会话
  const plan = [
    ...fillContactSteps,
    { action: 'wait_for', ...hwndArg, text: contact, timeout_ms: 1400, fallback: { action: 'ping' } },
    { action: 'click', ...hwndArg, target: contact, fallback: { action: 'key', keys: '{ENTER}' } },
    { action: 'assert_text', ...hwndArg, text: contact, timeout_ms: 1600 },
    ...msgs.flatMap((m, i) => (i === 0
      ? [{ action: 'type', ...hwndArg, text: m }, { action: 'key', ...hwndArg, keys: '{ENTER}' }]
      : [{ action: 'wait', ...hwndArg, timeout_ms: 180 }, { action: 'type', ...hwndArg, text: m }, { action: 'key', ...hwndArg, keys: '{ENTER}' }])),
  ]
  const out = await deps.run({ action: 'batch', steps: plan, ...hwndArg })
  if (out?.interrupted === 'human_takeover') return out
  const failedAssert = !out.ok && /断言失败/.test(String(out.for_model || ''))
  const sentDesc = msgs.length > 1 ? ` ${msgs.length} 条消息（${msgs.map((x) => `「${x.slice(0, 24)}」`).join('、')}）` : `「${text}」`
  if (!out.ok) {
    return {
      ...out,
      verified: false,
      reply: '',
      summary: failedAssert ? `未能确认「${contact}」或发送结果，已中止后续操作` : out.summary,
      for_model: `${out.for_model || ''}（若断言失败系表情/图片或界面延迟所致，请查看附图确认，严禁盲目重发。）`,
    }
  }
  // 发送后单独复核：文本消息本地文字核对；纯表情/图片或核对不到时返回 submitted=true, verified=false，严禁模型自动重发
  const textProbe = /[\u4e00-\u9fa5a-zA-Z0-9]{2,}/.test(text) ? text.slice(0, 20) : ''
  let verified = false
  if (textProbe) {
    const chk = await deps.run({ action: 'assert_text', ...hwndArg, text: textProbe, timeout_ms: 1500 })
    verified = chk?.ok !== false
  }
  return {
    ok: true,
    verified,
    submitted: true,
    messages: msgs,
    reply: verified ? `已在「${app}」的「${contact}」会话中发送${sentDesc}，并通过本地断言核对到目标会话与发送内容。` : '',
    summary: verified ? `已在「${app}」给「${contact}」发送消息` : `已向「${contact}」提交消息（待确认）`,
    for_model: verified
      ? `已在「${app}」的「${contact}」会话中发送${sentDesc}，并通过本地断言核对到目标会话与发送内容。任务已完成，请直接汇报，不要重复发送。`
      : `已在「${app}」「${contact}」会话中提交${sentDesc}并回车发送，但文字复核未确认（表情/图片或界面延迟属正常）。**严禁再次调用重发同一条消息！** 请基于当前画面判断或告知用户已提交待确认。`,
    label: `桌面 › ${app}发消息`,
    images: out.images || [],
    model_images: out.model_images || [],
    elapsed_ms: out.elapsed_ms,
  }
}
