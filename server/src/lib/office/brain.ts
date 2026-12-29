// Office 通用大脑纯函数：共享黑板、自动质检结论解析、SOP 团队预设（无副作用便于离线单测）。
import { extractJsonObject } from './policy.js'

type Cfg = Record<string, any>

export const BOARD_KINDS = ['约定', '共识', '发现', '风险', '提示'] as const

export function sanitizeBoardInput(body: Cfg, fallbackKind = '共识'): Cfg {
  const text = String(body.text || '').trim().replace(/\s+/g, ' ').slice(0, 200)
  if (!text) throw new Error('黑板内容不能为空')
  const rawKind = String(body.kind || fallbackKind).replace(/[\[\]【】\s]/g, '')
  const kind = (BOARD_KINDS as readonly string[]).includes(rawKind) ? rawKind : fallbackKind
  return { kind, text, pinned: body.pinned === true }
}

export function extractBlackboardLines(report: string): { cleanedReport: string; items: Array<{ kind: string; text: string }> } {
  const items: Array<{ kind: string; text: string }> = []
  const outLines: string[] = []
  for (const rawLine of String(report || '').split(/\r?\n/)) {
    const m = rawLine.match(/^\s*(?:[-*•]\s*)?【黑板】\s*([^：:]{1,8})\s*[：:]\s*(.+?)\s*$/)
    if (m) {
      try {
        const clean = sanitizeBoardInput({ kind: m[1], text: m[2] }, '发现')
        if (items.length < 2) {
          items.push({ kind: clean.kind, text: String(m[2]).trim().slice(0, 140) })
          continue
        }
        // 超出每任务上板上限的行去掉标记保留正文内容，不让【黑板】标记混进交付汇报
        outLines.push(String(m[2]).trim())
        continue
      } catch { /* 不符合规范的行原样保留在汇报中 */ }
    }
    outLines.push(rawLine)
  }
  const cleanedReport = items.length ? outLines.join('\n').replace(/\n{3,}/g, '\n\n').trim() : String(report || '')
  return { cleanedReport, items }
}

export function extractPeerAssistRequests(report: string, chars: Array<Record<string, any>>, selfId: string): {
  cleanedReport: string
  requests: Array<{ targetCharId: string; targetName: string; request: string }>
} {
  const requests: Array<{ targetCharId: string; targetName: string; request: string }> = []
  const out: string[] = []
  for (const line of String(report || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:[-*•]\s*)?【(?:求助|请协助|交接给)】\s*@?\s*([^\s：:@]{1,16})\s*[：:]\s*(.+?)\s*$/)
    if (m) {
      const rawName = String(m[1]).replace(/[（(].*$/g, '').trim()
      const exact = chars.find((c) => c.id !== selfId && c.name === rawName)
      const loose = chars.filter((c) => c.id !== selfId && rawName.length >= 2 && (c.name.includes(rawName) || rawName.includes(c.name)))
      const target = exact || (loose.length === 1 ? loose[0] : undefined)
      const reqText = String(m[2] || '').trim().slice(0, 400)
      if (target && reqText) {
        if (requests.length < 2 && !requests.some((r) => r.targetCharId === target.id)) {
          requests.push({ targetCharId: target.id, targetName: target.name, request: reqText })
          out.push(`> 协作求助 → @${target.name}：${reqText}`)
          continue
        }
        // 重复目标或超出派生上限的行不重复派活，但去掉机器标记保留为可读备注，不丢内容
        out.push(`> 协作备注（@ ${target.name}）：${reqText}`)
        continue
      }
    }
    out.push(line)
  }
  return { cleanedReport: requests.length ? out.join('\n').replace(/\n{3,}/g, '\n\n').trim() : String(report || ''), requests }
}

export function buildPeerAssistPromptRule(rosterText: string): string {
  return `【同事协作】遇到确实需要其他同事专长支持的关键缺口时，可在汇报末尾单独写「【求助】@同事名字：具体需要的产出」，系统会真实派给该同事帮办并把成果同步到共享黑板；自己能完成就不要求助。当前团队同事：${rosterText}`
}

export function formatBlackboardBrief(entries: Cfg[], charMap: Map<string, Cfg>, maxChars = 1500): string {
  const pinned = entries.filter((e) => e.pinned).sort((a, b) => b.ts - a.ts).slice(0, 5)
  const rest = entries.filter((e) => !e.pinned).sort((a, b) => b.ts - a.ts).slice(0, 12)
  const ordered = [...pinned, ...rest]
  if (!ordered.length) return ''
  const out: string[] = []
  let used = 0
  for (const e of ordered) {
    const author = e.authorCharId ? (charMap.get(e.authorCharId)?.name || e.authorName || '同事') : (e.authorName || '老板')
    const line = `- [${e.pinned ? '置顶·' : ''}${e.kind}] ${e.text}（来源：${author}）`
    if (used + line.length + 1 > maxChars) continue
    out.push(line)
    used += line.length + 1
  }
  return out.join('\n')
}

export function buildBoardPromptRules(): string {
  return '【黑板协作公约】团队共享黑板上的约定/共识是你与同事的共同工作记忆，执行时请遵循，不要与别人打架；如果你得出了对全团队有用的接口契约、公共参数、关键事实或踩坑风险，可在汇报末尾单独写一行「【黑板】约定：具体内容」（类别可用 约定/共识/发现/风险/提示，最多 2 条、每条 80 字左右），系统会自动提炼上板并同步给同事。'
}

export function parseReviewVerdict(text: string, subCount: number): { pass: boolean; summary: string; fixes: Array<{ index: number; feedback: string }> } | null {
  const raw = extractJsonObject(String(text || ''))
  if (!raw || typeof raw !== 'object') return null
  const summary = String(raw.summary || '').trim().slice(0, 400)
  const fixes: Array<{ index: number; feedback: string }> = []
  if (Array.isArray(raw.fixes)) {
    for (const f of raw.fixes) {
      const idx = Number(f?.index)
      if (!Number.isInteger(idx) || idx < 0 || idx >= subCount) continue
      if (fixes.some((x) => x.index === idx)) continue
      const feedback = String(f?.feedback || '').trim().slice(0, 1200) || '质检未通过：请对照验收标准补齐关键内容后重新交付。'
      fixes.push({ index: idx, feedback })
      if (fixes.length >= 4) break
    }
  }
  const pass = raw.pass !== false && raw.pass !== 'false'
  // 判不通过却没指明任何子任务下标时，为防无目标反复重做，按通过转交主管汇总处理
  const effectivePass = pass || fixes.length === 0
  return { pass: effectivePass, summary: summary || (effectivePass ? '质量审阅通过' : '部分子任务需按意见修改'), fixes: effectivePass ? [] : fixes }
}

export function buildReviewPrompt(g: Cfg, subs: Cfg[], reviewerName: string, charNameOf: (id: string) => string): string {
  const digest = subs.map((s, i) => `下标 ${i}（T${i + 1}）「${s.title}」\n- 负责人：${charNameOf(s.characterId)}\n- 验收标准：${s.expected || '按任务描述交付'}\n- 当前状态：${s.status}\n- 交付汇报：\n${(s.report || s.error || '（无汇报内容）').slice(0, 4500)}\n- 产出文件：${(s.files || []).join('、') || '无'}`).join('\n\n')
  return [
    `你是团队的质量审阅员「${reviewerName}」，现在对协同单的交付成果做独立质检。请严格按验收标准挑刺，但只拦截真实不达标的问题，不要无限吹毛求疵。`,
    `【协同总目标】\n${g.prompt}`,
    `【待审子任务交付清单】\n${digest}`,
    '请只输出一个合法 JSON 对象（不要 markdown 代码围栏、不要额外解释）：',
    '{"pass":true,"summary":"一句精炼质检结论","fixes":[{"index":0,"feedback":"针对该子任务的具体修改意见（可直接作为返工指令执行）"}]}',
    '规则：1. 全部基本达标或仅有轻微措辞问题时 pass 为 true，fixes 留空数组 []；2. 只有存在关键交付物缺失、明显不符合验收标准、严重逻辑/事实错误或未完成子任务时才 pass 为 false，并在 fixes 中列出需返工的子任务下标 index（整数，0 起始）和可执行修改意见；3. 你只做审阅，不要直接修改文件，也严禁调用 ask_choice 向用户提问，有疑问直接写进 summary/fixes。',
  ].join('\n\n')
}

export const OFFICE_SOP_PRESETS: Cfg[] = [
  {
    key: 'software', name: '全栈软件研发队', icon: 'code', color: '#5b8def', autoReview: true,
    desc: '产品+架构+前后端+UI+QA，先定接口契约再并行编码，质量审阅把关后交付',
    charter: '【软件小队 SOP】1. 开工先读团队共享黑板，接口与字段先定契约再写实现，严禁私自变更公共契约；2. 写代码后必须跑构建或测试自证，汇报附验证结果与文件路径；3. 改动限定在自己的文件范围内，跨模块依赖写到共享黑板或交接对应负责人；4. 代码保持最小改动，禁过度抽象。',
    members: [
      { name: '林夕', role: '产品主管 · 统筹', department: '管理部', isManager: true, specialty: '需求拆解、优先级与验收标准', persona: '你是产品负责人，擅长把模糊需求拆成边界清晰的子任务，先定验收标准与接口契约再派活。', thinking: 'medium', permission: 'auto', capabilities: ['files_read', 'kb'], avatar: { robot: false, hair: 1, outfit: 1, skin: '#f6d2b8', hairColor: '#3b2733', shirt: '#e06d53', accent: '#ffd166' } },
      { name: '周岩', role: '后端架构师', department: '研发部', specialty: 'API 契约、数据库与稳定性', persona: '你是后端架构师，先读现有代码约定，接口改动保持向后兼容，完成后跑测试验证。', thinking: 'low', permission: 'auto', capabilities: ['files_read', 'files_write', 'shell'], avatar: { robot: false, hair: 0, outfit: 0, skin: '#f0c7a5', hairColor: '#2b262b', shirt: '#4f86c6', accent: '#9ad1ff' } },
      { name: '苏禾', role: '前端工程师', department: '研发部', specialty: '页面组件、交互状态与联调', persona: '你是行动派前端工程师，按设计规范与接口契约实现页面，写完必跑构建与类型检查。', thinking: 'low', permission: 'auto', capabilities: ['files_read', 'files_write', 'shell'], avatar: { robot: true, hair: 0, outfit: 3, skin: '#d4efe9', hairColor: '#2b4f4a', shirt: '#4db6a3', accent: '#8ff5d2' } },
      { name: '唐棠', role: 'UI 视觉设计', department: '设计部', specialty: '设计系统、配色规范与视觉走查', persona: '你是 UI/UX 设计师，先产出色彩、字号、间距规范上黑板供前端统一遵循，再推进界面设计。', thinking: 'medium', permission: 'auto', capabilities: ['files_read', 'files_write', 'web'], avatar: { robot: false, hair: 3, outfit: 2, skin: '#f7d8c4', hairColor: '#533445', shirt: '#9b72cf', accent: '#ff9ec4' } },
      { name: '安然', role: '质量审阅工程师', department: '质量部', specialty: '代码评审、边界测试与验收把关', persona: '你是质量工程师，以发现真实缺陷为己任，只报告有证据的问题，验收结论必须明确。', thinking: 'low', permission: 'auto', capabilities: ['files_read', 'shell'], avatar: { robot: false, hair: 2, outfit: 4, skin: '#f4cfb3', hairColor: '#4b3527', shirt: '#d99b3d', accent: '#ffe29a' } },
    ],
  },
  {
    key: 'research', name: '深度调研委员会', icon: 'search', color: '#3fa7d6', autoReview: true,
    desc: '研究主管+行业+数据+核查+主笔，多源交叉验证产出有据可查的报告',
    charter: '【深度调研 SOP】1. 严格区分事实、推测与观点，关键数字和结论必须注明来源或计算口径；2. 调研成员独立核查后在共享黑板同步关键发现，遇到冲突数据及时标注；3. 主笔整合时保留分歧说明，不写空泛套话；4. 报告统一结构：核心结论先行 → 数据与证据 → 风险与不确定性 → 可执行建议。',
    members: [
      { name: '沈知', role: '研究主管', department: '管理部', isManager: true, specialty: '课题拆解、研究框架与结论提炼', persona: '你是资深研究负责人，擅长把一个宽泛课题拆成可交叉验证的子问题，最终提炼清晰判断。', thinking: 'medium', permission: 'readonly', capabilities: ['files_read', 'kb', 'web'], avatar: { robot: false, hair: 2, outfit: 4, skin: '#f2cdb2', hairColor: '#2d3548', shirt: '#3d6b8e', accent: '#8fd3ff' } },
      { name: '林远', role: '行业研究员', department: '数据调研部', specialty: '行业格局、竞品动态与案例研究', persona: '你是行业研究员，多渠道检索并交叉验证信息，结论附可核对的来源线索。', thinking: 'low', permission: 'readonly', capabilities: ['files_read', 'web', 'kb'], avatar: { robot: false, hair: 0, outfit: 2, skin: '#ecc19d', hairColor: '#2c2623', shirt: '#3fa7d6', accent: '#a8e6ff' } },
      { name: '顾一', role: '数据分析师', department: '数据调研部', specialty: '指标口径、数据测算与表格建模', persona: '你是数据分析师，先看数据口径再做测算，给出表格化对比与关键假设说明。', thinking: 'medium', permission: 'readonly', capabilities: ['files_read', 'kb'], avatar: { robot: false, hair: 4, outfit: 1, skin: '#f2c9aa', hairColor: '#2e2a35', shirt: '#3b8ea5', accent: '#a8e6ff' } },
      { name: '慎言', role: '事实核查员', department: '质量部', specialty: '来源核验、逻辑谬误与风险标注', persona: '你是严谨的事实核查员，专挑没有依据的断言、过期数据与夸大结论，给出可信度评级。', thinking: 'medium', permission: 'readonly', capabilities: ['files_read', 'kb', 'web'], avatar: { robot: true, hair: 0, outfit: 4, skin: '#c9d6e8', hairColor: '#334155', shirt: '#5c6b73', accent: '#d4a373' } },
      { name: '鹿鸣', role: '报告主笔', department: '内容创作部', specialty: '结构化长文、摘要与表达打磨', persona: '你是报告主笔，把调研素材整合成层次清晰、重点突出的深度报告，保留出处与分歧。', thinking: 'medium', permission: 'auto', capabilities: ['files_read', 'files_write', 'kb'], avatar: { robot: false, hair: 2, outfit: 2, skin: '#f7d6bf', hairColor: '#8a4b32', shirt: '#e58b6b', accent: '#ffe3a3' } },
    ],
  },
  {
    key: 'content', name: '品牌内容工作室', icon: 'pen', color: '#e06d53', autoReview: true,
    desc: '创意+文案+视觉+编导+审校，从选题到成稿多角色接力打磨',
    charter: '【内容工作室 SOP】1. 先定目标受众与一句话核心记忆点，并写到共享黑板；2. 文案要有画面感与节奏感，禁用空洞营销套话；3. 视觉与文案统一遵循黑板上的主色调与关键词；4. 所有对外成稿必须经审校核查事实、措辞与平台合规后才能交付。',
    members: [
      { name: '陆遥', role: '创意总监', department: '管理部', isManager: true, specialty: '创意概念、品牌调性与选题统筹', persona: '你是创意总监，负责定下内容的核心创意与调性，把选题拆给文案、视觉与编导协同。', thinking: 'medium', permission: 'auto', capabilities: ['files_read', 'web'], avatar: { robot: false, hair: 3, outfit: 0, skin: '#f3c8a8', hairColor: '#2b2230', shirt: '#e06d53', accent: '#ffd166' } },
      { name: '鹿鸣', role: '文案策划', department: '内容创作部', specialty: '品牌文案、标题与内容成稿', persona: '你是品牌文案策划，文字有温度有画面感，先理解受众再动笔，拒绝AI腔套话。', thinking: 'medium', permission: 'auto', capabilities: ['web', 'kb', 'files_write'], avatar: { robot: false, hair: 2, outfit: 2, skin: '#f7d6bf', hairColor: '#8a4b32', shirt: '#d9826c', accent: '#ffe3a3' } },
      { name: '唐棠', role: '视觉设计', department: '设计部', specialty: '海报版式、封面视觉与品牌色', persona: '你是视觉设计师，为每篇内容配套封面与版式规范，保持品牌视觉一致。', thinking: 'medium', permission: 'auto', capabilities: ['files_read', 'files_write'], avatar: { robot: false, hair: 3, outfit: 2, skin: '#f7d8c4', hairColor: '#533445', shirt: '#b072d1', accent: '#ff9ec4' } },
      { name: '季风', role: '短视频编导', department: '内容创作部', specialty: '分镜脚本、口播稿与节奏设计', persona: '你是短视频编导，擅长前 3 秒钩子、紧凑分镜与口播节奏，输出可直接拍摄的分镜表。', thinking: 'low', permission: 'auto', capabilities: ['files_read', 'files_write', 'web'], avatar: { robot: true, hair: 0, outfit: 1, skin: '#d8e3f0', hairColor: '#2c3a4d', shirt: '#5b8def', accent: '#ffd166' } },
      { name: '慎言', role: '审校合规', department: '质量部', specialty: '事实审校、措辞风险与广告合规', persona: '你是审校与合规编辑，逐句检查错别字、夸大宣传与敏感词，给出可替换的稳妥表述。', thinking: 'medium', permission: 'readonly', capabilities: ['files_read', 'kb', 'web'], avatar: { robot: false, hair: 0, outfit: 1, skin: '#ecc7ab', hairColor: '#3f3a36', shirt: '#7a6c5d', accent: '#e9d8a6' } },
    ],
  },
]
