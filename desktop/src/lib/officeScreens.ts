// 工位电脑屏幕内容：按岗位职责（role/department/specialty）与当前阶段绘制不同的软件界面；副屏按工位独立渲染。
import type { OfficeCharacter, OfficePhase } from './officeTypes'

type Ctx = CanvasRenderingContext2D

export type WorkProfileKind = 'code' | 'design' | 'writing' | 'research' | 'data' | 'product' | 'ops' | 'video'

export function hashStr(s: string): number {
  let h = 2166136261 >>> 0
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0 }
  return h >>> 0
}

function scoreKeywords(text: string, words: string[]): number {
  let s = 0
  for (const w of words) if (text.includes(w)) s += w.length >= 3 ? 2 : 1
  return s
}

/** 根据职务/部门/专长识别岗位屏幕类型；普通「团队成员」按名字确定性分散到不同岗位，避免清一色代码屏。 */
export function workProfileFor(c: Partial<OfficeCharacter> | undefined): WorkProfileKind {
  if (!c) return 'ops'
  const role = String(c.role || '')
  const dept = String(c.department || '')
  const spec = String(c.specialty || '')
  const textAll = `${role} ${dept} ${spec}`
  const has = (arr: string[], r = 0, d = 0, s = 0) => scoreKeywords(role, arr) * r + scoreKeywords(dept, arr) * d + scoreKeywords(spec, arr) * s

  const scores: Record<WorkProfileKind, number> = {
    code: has(['工程师', '开发', '架构', '后端', '前端', '全栈', '算法', '程序员', '客户端', '代码'], 3, 2, 2) + scoreKeywords(dept, ['研发', '技术部', '工程']) * 3 + scoreKeywords(textAll, ['代码评审', '编译', '编程', 'API']) * 1,
    design: has(['设计', '视觉', 'UI', 'UX', '美术', '插画', '交互', '创意'], 3, 2, 2) + scoreKeywords(dept, ['设计部']) * 3,
    writing: has(['文案', '主笔', '编辑', '审校', '撰稿', '写作', '内容', '编剧', '作家'], 3, 2, 2) + scoreKeywords(dept, ['内容创作', '编辑部', '品牌']) * 3,
    video: has(['编导', '视频', '剪辑', '导演', '短视频', '摄影', '拍摄'], 3, 2, 2),
    data: has(['数据分析', '数据分析师', '数据工程', 'BI', '统计', '财务', '量化', '报表'], 3, 2, 2) + scoreKeywords(dept, ['数据']) * 2,
    research: has(['研究', '调研', '研究员', '行业分析', '情报', '事实核查'], 3, 2, 2) + scoreKeywords(dept, ['调研', '研究部']) * 3,
    product: has(['产品', '经理', '主管', '总监', '负责人', '统筹'], 3, 1, 1) + (c.isManager ? 2 : 0),
    ops: has(['运营', '行政', '人力', '人事', '客服', '助理', '协调', '法务'], 3, 2, 2),
  }
  // 职务里的明确工种优先于部门泛称（如「内容创作部 · 短视频编导」归视频而非文案）
  if (scoreKeywords(role, ['编导', '视频', '剪辑', '导演', '短视频', '摄影']) > 0) scores.video += 10
  else if (scoreKeywords(role, ['文案', '主笔', '撰稿', '审校', '编辑']) > 0) scores.writing += 10
  else if (scoreKeywords(role, ['设计', '视觉', 'UI', 'UX', '美术', '插画']) > 0) scores.design += 10
  else if (scoreKeywords(role, ['数据分析', '数据工程', 'BI']) > 0) scores.data += 10
  else if (scoreKeywords(role, ['研究', '调研', '事实核查']) > 0) scores.research += 10
  else if (scoreKeywords(role, ['工程师', '开发', '架构', '后端', '前端', '程序员']) > 0) scores.code += 10
  // 部门强信号优先纠偏（如「内容创作部 · 主管」归写作、「设计部 · 总监」归设计、「数据调研部」数据类看专长）
  if (scoreKeywords(dept, ['设计']) > 0) scores.design += 4
  if (scoreKeywords(dept, ['内容创作', '文案', '编辑']) > 0) scores.writing += 4
  if (scoreKeywords(dept, ['研发', '工程']) > 0) scores.code += 4

  let best: WorkProfileKind = 'ops'
  let bestScore = 0
  for (const k of Object.keys(scores) as WorkProfileKind[]) {
    if (scores[k] > bestScore) { bestScore = scores[k]; best = k }
  }
  if (bestScore < 3) {
    const pool: WorkProfileKind[] = ['writing', 'design', 'research', 'data', 'ops', 'product', 'video', 'code']
    return pool[hashStr(String(c.id || c.name || 'x')) % pool.length]!
  }
  return best
}

interface ProfileTheme { label: string; accent: string; bg0: string; bg1: string; app: string; deliverable: string; idleLabel: string }

const THEMES: Record<WorkProfileKind, ProfileTheme> = {
  code: { label: '研发', accent: '#4f8df7', bg0: '#254b85', bg1: '#132846', app: '开发工作台', deliverable: '代码与构建产物已提交', idleLabel: 'IDE 已就绪' },
  design: { label: '设计', accent: '#b072d1', bg0: '#7d56a0', bg1: '#3f2b5c', app: '视觉设计画布', deliverable: '设计稿与切图已入库', idleLabel: '画板待创作' },
  writing: { label: '文案', accent: '#d4874f', bg0: '#9c6844', bg1: '#4f3424', app: '文稿编辑器', deliverable: '文稿已完成并归档', idleLabel: '文档草稿中' },
  research: { label: '调研', accent: '#2eb3a3', bg0: '#2a817d', bg1: '#143f3e', app: '资料检索中心', deliverable: '调研报告与引用已整理', idleLabel: '资料库已连接' },
  data: { label: '数据', accent: '#35b67f', bg0: '#267c5e', bg1: '#123c2e', app: '数据指标看板', deliverable: '数据报表已生成', idleLabel: '看板同步中' },
  product: { label: '产品', accent: '#e09a3e', bg0: '#9c6c2c', bg1: '#4b3316', app: '项目协同看板', deliverable: '方案与排期已同步', idleLabel: '排期待推进' },
  ops: { label: '运营', accent: '#5fa8d3', bg0: '#447896', bg1: '#1e3b4e', app: '运营工作台', deliverable: '流程单据已处理', idleLabel: '流程待处理' },
  video: { label: '视频', accent: '#e06d85', bg0: '#8c3b59', bg1: '#3e1a2d', app: '视频剪辑工作站', deliverable: '成片与素材已导出', idleLabel: '素材已加载' },
}

function rr(ctx: Ctx, x: number, y: number, w: number, h: number, r: number, fill?: string, stroke?: string, lw = 1) {
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, Math.min(r, w / 2, h / 2))
  if (fill) { ctx.fillStyle = fill; ctx.fill() }
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke() }
}

function text(ctx: Ctx, s: string, x: number, y: number, color = '#e8eef8', font = '500 12px "PingFang SC", "Microsoft YaHei", sans-serif') {
  ctx.font = font
  ctx.fillStyle = color
  ctx.fillText(s, x, y)
}

function clipText(ctx: Ctx, s: string, x: number, y: number, maxW: number) {
  ctx.save()
  ctx.beginPath(); ctx.rect(x, y - 16, maxW, 22); ctx.clip()
  ctx.fillText(s, x, y)
  ctx.restore()
}

function pill(ctx: Ctx, label: string, color: string, x = 498, y = 18) {
  ctx.font = '600 11px "PingFang SC", sans-serif'
  const w = ctx.measureText(label).width + 18
  rr(ctx, x - w, y - 11, w, 22, 11, color)
  text(ctx, label, x - w + 9, y + 4, '#ffffff', '600 11px "PingFang SC", sans-serif')
}

function chrome(ctx: Ctx, title: string, bg = '#1c2636', w = 512, h = 320, barH = 34) {
  ctx.fillStyle = bg
  ctx.fillRect(0, 0, w, h)
  ctx.fillStyle = 'rgba(255,255,255,0.07)'
  ctx.fillRect(0, 0, w, barH)
  for (const [i, col] of ['#ff6b6b', '#fbbf24', '#34d399'].entries()) {
    ctx.fillStyle = col
    ctx.beginPath(); ctx.arc(16 + i * 17, barH / 2, 4.5, 0, Math.PI * 2); ctx.fill()
  }
  text(ctx, title, 70, barH / 2 + 5, '#d5deee', '600 13px "PingFang SC", "Microsoft YaHei", sans-serif')
}

function phaseZh(phase: OfficePhase): string {
  switch (phase) {
    case 'thinking': return '思考推理中'
    case 'research': return '检索调研中'
    case 'writing': return '撰写产出中'
    case 'command': case 'executing': return '执行中'
    case 'waiting': return '等你确认'
    case 'error': return '遇到报错'
    case 'celebrate': return '任务完成'
    case 'meeting': return '会议中'
    default: return '在线待命'
  }
}

function drawDockIcon(ctx: Ctx, x: number, y: number, col: string, kind: number) {
  rr(ctx, x, y, 28, 28, 7, col)
  ctx.fillStyle = 'rgba(255,255,255,0.88)'
  if (kind % 5 === 0) { text(ctx, '</>', x + 4, y + 18, '#fff', '700 10px monospace') }
  else if (kind % 5 === 1) { ctx.beginPath(); ctx.arc(x + 14, y + 14, 7, 0, Math.PI * 2); ctx.fillStyle = 'rgba(255,255,255,0.75)'; ctx.fill(); ctx.beginPath(); ctx.arc(x + 10, y + 11, 2, 0, Math.PI * 2); ctx.fillStyle = col; ctx.fill() }
  else if (kind % 5 === 2) { ctx.fillRect(x + 7, y + 8, 14, 2); ctx.fillRect(x + 7, y + 13, 14, 2); ctx.fillRect(x + 7, y + 18, 9, 2) }
  else if (kind % 5 === 3) { ctx.fillRect(x + 7, y + 15, 3, 7); ctx.fillRect(x + 12, y + 10, 3, 12); ctx.fillRect(x + 17, y + 7, 3, 15) }
  else { ctx.beginPath(); ctx.moveTo(x + 10, y + 8); ctx.lineTo(x + 21, y + 14); ctx.lineTo(x + 10, y + 20); ctx.closePath(); ctx.fill() }
}

function drawWallpaperMotif(ctx: Ctx, profile: WorkProfileKind, accent: string, t: number) {
  ctx.save()
  ctx.globalAlpha = 0.12
  ctx.fillStyle = accent
  if (profile === 'design') {
    ctx.beginPath(); ctx.arc(420, 100, 90, 0, Math.PI * 2); ctx.fill()
    ctx.beginPath(); ctx.arc(470, 210, 65, 0, Math.PI * 2); ctx.fill()
  } else if (profile === 'data') {
    for (let i = 0; i < 10; i++) { ctx.fillRect(i * 54, 0, 1, 320); ctx.fillRect(0, i * 32, 512, 1) }
  } else if (profile === 'video') {
    for (let i = 0; i < 12; i++) { ctx.fillRect(i * 46, 46, 32, 12); ctx.fillRect(i * 46, 298, 32, 12) }
  } else {
    const ox = Math.sin(t * 0.3) * 8
    ctx.beginPath(); ctx.arc(440 + ox, 120, 110, 0, Math.PI * 2); ctx.fill()
  }
  ctx.restore()
}

function drawIdleDesktop(ctx: Ctx, c: OfficeCharacter, profile: WorkProfileKind, t: number, deskIndex: number) {
  const th = THEMES[profile]
  const shift = (hashStr(c.id || c.name) % 20) - 10
  const g = ctx.createLinearGradient(0, 0, 512, 320)
  g.addColorStop(0, th.bg0)
  g.addColorStop(1, th.bg1)
  ctx.fillStyle = g
  ctx.fillRect(0, 0, 512, 320)
  drawWallpaperMotif(ctx, profile, th.accent, t)

  // 顶部菜单栏
  ctx.fillStyle = 'rgba(10,16,26,0.35)'
  ctx.fillRect(0, 0, 512, 24)
  text(ctx, `  ●  ${th.app}     文件   编辑   视图   帮助`, 12, 16, '#e6eefb', '600 11px sans-serif')
  text(ctx, 'Wi-Fi  100%  09:4' + (Math.floor(t / 10) % 10), 365, 16, '#d6e2f5', '11px sans-serif')

  // 桌面小窗口：按岗位画各自应用迷你界面
  const wx = 34, wy = 46, ww = 312, wh = 206
  rr(ctx, wx, wy, ww, wh, 10, 'rgba(248,250,254,0.95)')
  rr(ctx, wx, wy, ww, 28, 10, '#e7ecf5')
  ctx.fillStyle = '#e7ecf5'; ctx.fillRect(wx, wy + 18, ww, 10)
  text(ctx, `${c.name} · ${th.app}`, wx + 14, wy + 19, '#3c4a62', '600 12px sans-serif')

  if (profile === 'code') {
    ctx.fillStyle = '#172235'; ctx.fillRect(wx + 2, wy + 28, ww - 4, wh - 30)
    const cols = ['#7ee2a8', '#9ec5ff', '#ffd166', '#c4a7ff', '#ff9eb5']
    for (let i = 0; i < 6; i++) {
      ctx.fillStyle = cols[i % 5]!
      ctx.fillRect(wx + 20 + (i % 2) * 12, wy + 44 + i * 24, 80 + ((i * 41 + deskIndex * 17) % 120), 7)
    }
  } else if (profile === 'design') {
    rr(ctx, wx + 14, wy + 42, 180, 140, 8, '#ffffff', '#d7deeb')
    rr(ctx, wx + 28, wy + 56, 152, 48, 6, th.accent + '44')
    rr(ctx, wx + 28, wy + 114, 70, 48, 6, th.accent)
    rr(ctx, wx + 106, wy + 114, 74, 48, 6, c.avatar?.shirt || '#4f8df7')
    const cols = ['#e06d53', '#4f8df7', '#4db6a3', '#f4d35e', '#b072d1']
    cols.forEach((cc, i) => { ctx.fillStyle = cc; ctx.beginPath(); ctx.arc(wx + 226 + (i % 2) * 34, wy + 60 + Math.floor(i / 2) * 36, 13, 0, Math.PI * 2); ctx.fill() })
  } else if (profile === 'writing') {
    rr(ctx, wx + 2, wy + 28, 68, wh - 30, 0, '#eef2f8')
    for (let i = 0; i < 5; i++) rr(ctx, wx + 12, wy + 44 + i * 26, 48 - (i % 2) * 12, 6, 3, '#b6c3d6')
    text(ctx, '工作草稿.md', wx + 86, wy + 52, '#263248', '700 13px sans-serif')
    for (let i = 0; i < 5; i++) rr(ctx, wx + 86, wy + 68 + i * 24, 180 - ((i * 29 + Math.floor(t)) % 50), 6, 3, i === 0 ? '#c7a28b' : '#d5dce8')
  } else if (profile === 'data') {
    for (let k = 0; k < 3; k++) rr(ctx, wx + 14 + k * 94, wy + 42, 84, 44, 6, ['#e8f7ef', '#eef4ff', '#fff5e8'][k]!)
    for (let i = 0; i < 7; i++) {
      const bh = 30 + Math.abs(Math.sin(t * 0.8 + i)) * 60
      rr(ctx, wx + 26 + i * 38, wy + 190 - bh, 20, bh, 3, th.accent)
    }
  } else {
    // 通用：日程卡片 / 邮件列表 / 素材宫格
    for (let i = 0; i < 4; i++) {
      rr(ctx, wx + 14, wy + 42 + i * 36, ww - 28, 30, 6, i === 0 ? th.accent + '22' : '#f1f4fa')
      ctx.fillStyle = th.accent; ctx.beginPath(); ctx.arc(wx + 30, wy + 57 + i * 36, 6, 0, Math.PI * 2); ctx.fill()
      rr(ctx, wx + 46, wy + 53 + i * 36, 150 + ((i * 23) % 60), 7, 3, '#8fa0b8')
    }
  }

  // 右侧时钟卡片
  rr(ctx, 366, 58, 118, 92, 14, 'rgba(255,255,255,0.14)')
  const sec = Math.floor(t) % 60
  const min = (42 + Math.floor(t / 60)) % 60
  text(ctx, `${String(9 + Math.floor(min / 60)).padStart(2, '0')}:${String(min).padStart(2, '0')}`, 382, 110, '#ffffff', '700 27px Inter, sans-serif')
  text(ctx, c.name, 382, 136, 'rgba(255,255,255,0.85)', '600 12px sans-serif')
  void shift; void sec

  // 底部 Dock 栏
  rr(ctx, 140, 272, 232, 38, 12, 'rgba(15,24,40,0.45)')
  const dockCols = ['#4f8df7', th.accent, '#e06d53', '#4db6a3', '#f4d35e']
  dockCols.forEach((dc, i) => drawDockIcon(ctx, 152 + i * 42, 277, dc, (i + deskIndex) % 5))
  pill(ctx, th.idleLabel, 'rgba(255,255,255,0.24)')
}

function drawThinking(ctx: Ctx, c: OfficeCharacter, profile: WorkProfileKind, t: number, act: string) {
  const th = THEMES[profile]
  chrome(ctx, `AI 思考 · ${th.app} — ${c.name}`, '#20243a')
  const g = ctx.createLinearGradient(0, 34, 512, 320)
  g.addColorStop(0, th.bg1); g.addColorStop(1, '#1b2238')
  ctx.fillStyle = g; ctx.fillRect(0, 34, 512, 286)
  rr(ctx, 20, 50, 472, 48, 10, 'rgba(255,255,255,0.08)')
  text(ctx, '当前任务', 32, 68, th.accent, '700 11px sans-serif')
  ctx.font = '600 13px "PingFang SC", sans-serif'; ctx.fillStyle = '#f0f4ff'
  clipText(ctx, act || `${c.name} 正在拆解目标与步骤…`, 32, 87, 446)

  if (profile === 'code' || profile === 'product' || profile === 'ops') {
    // 节点关系图：思维分支节点连线
    const nodes = [[76, 150], [210, 138], [350, 160], [132, 232], [300, 236], [436, 214]]
    ctx.strokeStyle = 'rgba(140,170,255,0.3)'; ctx.lineWidth = 2
    for (let i = 0; i < nodes.length - 1; i++) {
      ctx.beginPath(); ctx.moveTo(nodes[i]![0]!, nodes[i]![1]!); ctx.lineTo(nodes[i + 1]![0]!, nodes[i + 1]![1]!); ctx.stroke()
    }
    nodes.forEach(([nx, ny], i) => {
      const pulse = 0.6 + 0.4 * Math.sin(t * 3 + i)
      rr(ctx, nx! - 38, ny! - 16, 76, 32, 8, `rgba(79,141,247,${0.2 + pulse * 0.35})`, th.accent)
      text(ctx, ['目标', '拆解', '约束', '方案A', '验证', '执行'][i]!, nx! - 14, ny! + 4, '#e8eeff', '600 11px sans-serif')
    })
  } else if (profile === 'design') {
    const cols = [th.accent, c.avatar?.shirt || '#e06d53', '#4db6a3', '#ffd166', '#f55a7d']
    cols.forEach((cc, i) => { rr(ctx, 40 + i * 88, 126, 72, 96, 10, cc); })
    text(ctx, '配色方案推敲 · 风格版式预演', 40, 252, '#dfe8ff', '600 13px sans-serif')
    rr(ctx, 40, 264, 300, 6, 3, 'rgba(255,255,255,0.15)')
    rr(ctx, 40, 264, ((t * 40) % 300), 6, 3, th.accent)
  } else if (profile === 'data') {
    for (let i = 0; i < 8; i++) {
      const bh = 20 + Math.abs(Math.sin(t * 2 + i * 0.7)) * 92
      rr(ctx, 48 + i * 54, 260 - bh, 30, bh, 4, th.accent + (i % 2 ? 'aa' : '66'))
    }
  } else {
    // 文案/调研/视频：提纲分支气泡
    for (let i = 0; i < 3; i++) {
      const w = 300 + Math.sin(t + i) * 24
      rr(ctx, 48 + i * 22, 122 + i * 50, w, 34, 8, 'rgba(255,255,255,0.1)')
      rr(ctx, 62 + i * 22, 134 + i * 50, w * 0.6, 9, 4, th.accent + 'aa')
    }
  }
  pill(ctx, phaseZh('thinking'), th.accent)
}

function drawResearch(ctx: Ctx, c: OfficeCharacter, profile: WorkProfileKind, t: number, act: string) {
  const th = THEMES[profile]
  chrome(ctx, `${th.app} — 浏览器检索`, '#223046')
  ctx.fillStyle = '#f4f7fc'; ctx.fillRect(0, 34, 512, 286)
  rr(ctx, 20, 46, 472, 30, 15, '#dfe8f5')
  ctx.font = '600 12px sans-serif'; ctx.fillStyle = '#3c5a85'
  clipText(ctx, `https://search.local/?q=${encodeURIComponent((act || c.role || '资料').slice(0, 18))}`, 36, 65, 440)

  if (profile === 'design' || profile === 'video') {
    // 图库/视频缩略图瀑布卡片（丰富彩色缩略图）
    const palette = ['#e06d53', '#5b8def', '#4db6a3', '#f2b84b', '#b072d1', '#e05d8f']
    for (let i = 0; i < 6; i++) {
      const col = i % 3, row = Math.floor(i / 3)
      const x = 20 + col * 160, y = 88 + row * 102
      rr(ctx, x, y, 148, 92, 8, '#ffffff', '#e2e8f2')
      const gg = ctx.createLinearGradient(x, y, x + 148, y + 64)
      gg.addColorStop(0, palette[(i + deskSeed(c)) % 6]!); gg.addColorStop(1, palette[(i + 2 + deskSeed(c)) % 6]!)
      rr(ctx, x + 4, y + 4, 140, 60, 5, undefined)
      ctx.save(); ctx.beginPath(); ctx.roundRect(x + 4, y + 4, 140, 60, 5); ctx.fillStyle = gg; ctx.fill(); ctx.restore()
      if (profile === 'video') {
        ctx.fillStyle = 'rgba(0,0,0,0.45)'; ctx.beginPath(); ctx.arc(x + 74, y + 34, 13, 0, Math.PI * 2); ctx.fill()
        ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.moveTo(x + 70, y + 27); ctx.lineTo(x + 81, y + 34); ctx.lineTo(x + 70, y + 41); ctx.fill()
      }
      rr(ctx, x + 10, y + 72, 96 + ((i * 19) % 30), 7, 3, '#8fa0b8')
    }
  } else if (profile === 'data') {
    // 数据集表格预览
    for (let r = 0; r < 6; r++) {
      rr(ctx, 20, 86 + r * 34, 472, 30, r === 0 ? 5 : 0, r === 0 ? '#dfe9fb' : r % 2 ? '#f8faff' : '#eef3fb')
      for (let col = 0; col < 4; col++) rr(ctx, 32 + col * 115, 97 + r * 34, 72 + ((r * 13 + col * 7) % 20), 8, 2, r === 0 ? '#4f76a8' : '#aab8ce')
    }
  } else {
    for (let i = 0; i < 4; i++) {
      const y = 88 + i * 54
      rr(ctx, 20, y, 472, 46, 8, '#ffffff', '#e4eaf4')
      ctx.fillStyle = [th.accent, '#3b82f6', '#10b981', '#f59e0b'][i]!
      ctx.beginPath(); ctx.arc(42, y + 22, 10, 0, Math.PI * 2); ctx.fill()
      rr(ctx, 62, y + 10, 190 + ((i * 37) % 90), 8, 4, '#263854')
      rr(ctx, 62, y + 27, 330 - ((i * 29 + Math.floor(t * 10)) % 40), 6, 3, '#9aa8bd')
    }
  }
  pill(ctx, phaseZh('research'), th.accent)
}

function deskSeed(c: OfficeCharacter): number {
  return hashStr(c.id || c.name || 'a') % 7
}

function drawCodeIDE(ctx: Ctx, c: OfficeCharacter, t: number, act: string) {
  chrome(ctx, `Code — ${c.name}.workspace`, '#161f2e')
  ctx.fillStyle = '#0f1724'; ctx.fillRect(0, 34, 512, 286)
  ctx.fillStyle = '#182338'; ctx.fillRect(0, 34, 52, 262)
  const extCols = ['#4fc1ff', '#c586c0', '#4ec9b0', '#dcdcaa']
  for (let i = 0; i < 8; i++) rr(ctx, 8, 48 + i * 28, 36 - (i % 3) * 8, 6, 3, i === 2 ? extCols[0]! : '#3d4d68')
  rr(ctx, 52, 34, 200, 26, 0, '#0f1724')
  text(ctx, 'src/' + ['view.vue', 'service.ts', 'index.ts', 'store.ts'][deskSeed(c) % 4], 62, 51, '#9ec5ff', '600 11px monospace')
  const kw = ['#c586c0', '#569cd6', '#9cdcfe', '#4ec9b0', '#dcdcaa', '#ce9178']
  const scroll = (t * 2.2) % 22
  for (let i = 0; i < 12; i++) {
    const yy = 78 + i * 21 - scroll
    text(ctx, String(10 + i), 62, yy, '#4f5d75', '11px monospace')
    let xx = 90 + (i % 3) * 14
    for (let seg = 0; seg < 4; seg++) {
      const w = 24 + ((i * 19 + seg * 37 + deskSeed(c) * 11) % 54)
      ctx.fillStyle = kw[(i + seg + deskSeed(c)) % kw.length]!
      ctx.fillRect(xx, yy - 8, w, 7)
      xx += w + 10
      if (xx > 410) break
    }
  }
  // 小地图
  for (let i = 0; i < 24; i++) { ctx.fillStyle = kw[i % 4]! + '55'; ctx.fillRect(474, 44 + i * 9, 26 - (i % 5) * 3, 4) }
  ctx.fillStyle = '#1e2c44'; ctx.fillRect(0, 296, 512, 24)
  text(ctx, `main*  ✓ 0 errors  ${act.slice(0, 14)}`, 12, 312, '#9ad1ff', '11px monospace')
  pill(ctx, phaseZh('writing'), '#3b6fb6')
}

function drawDesignCanvas(ctx: Ctx, c: OfficeCharacter, t: number, act: string) {
  chrome(ctx, `${c.name} — ${(act || '界面视觉稿').slice(0, 12)}`, '#252338')
  ctx.fillStyle = '#3a3d4d'; ctx.fillRect(0, 34, 512, 286)
  // 左图层面板
  ctx.fillStyle = '#252836'; ctx.fillRect(0, 34, 108, 286)
  text(ctx, '图层 Layers', 12, 56, '#cfd6e6', '600 11px sans-serif')
  const layers = ['背景底色', '主视觉 Banner', '标题文字', '按钮组件', '卡片列表']
  layers.forEach((l, i) => {
    rr(ctx, 8, 66 + i * 34, 92, 26, 5, i === 1 ? THEMES.design.accent + '44' : 'rgba(255,255,255,0.04)')
    text(ctx, l, 16, 83 + i * 34, '#cfd6e6', '10px sans-serif')
  })
  // 画布中央稿纸
  rr(ctx, 136, 54, 246, 236, 6, '#ffffff')
  const main = c.avatar?.shirt || THEMES.design.accent
  const acc = c.avatar?.accent || '#ffd166'
  rr(ctx, 150, 68, 218, 72, 8, main)
  text(ctx, 'Hero Banner', 164, 108, '#ffffff', '700 14px sans-serif')
  for (let i = 0; i < 3; i++) rr(ctx, 150 + i * 74, 152, 66, 74, 6, ['#f0f3f9', acc + '66', main + '33'][i]!)
  rr(ctx, 150, 238, 90 + ((Math.floor(t * 2)) % 2) * 12, 24, 12, main)
  // 右侧色板
  ctx.fillStyle = '#252836'; ctx.fillRect(402, 34, 110, 286)
  text(ctx, '色板 Fill', 414, 56, '#cfd6e6', '600 11px sans-serif')
  const swatches = [main, acc, '#f5efe6', '#3a3d4d', THEMES.design.accent, '#4db6a3']
  swatches.forEach((cc, i) => {
    rr(ctx, 414 + (i % 3) * 30, 68 + Math.floor(i / 3) * 34, 24, 24, 6, cc, 'rgba(255,255,255,0.2)')
  })
  text(ctx, '字号规范', 414, 162, '#cfd6e6', '600 11px sans-serif')
  text(ctx, 'Aa 28', 414, 194, '#ffffff', '700 22px sans-serif')
  text(ctx, 'Aa 16  正文', 414, 224, '#c5cddd', '600 14px sans-serif')
  pill(ctx, '设计中', THEMES.design.accent)
}

function drawWritingDoc(ctx: Ctx, c: OfficeCharacter, t: number, act: string, isReport: boolean) {
  chrome(ctx, `${c.name} — ${(act || (isReport ? '调研报告.md' : '方案草稿.md')).slice(0, 14)}`, '#2b3344')
  ctx.fillStyle = '#fbfcfe'; ctx.fillRect(0, 34, 512, 286)
  ctx.fillStyle = '#eef2f7'; ctx.fillRect(0, 34, 112, 262)
  text(ctx, isReport ? '报告大纲' : '目录大纲', 16, 56, '#4f6178', '700 11px sans-serif')
  for (let i = 0; i < 6; i++) rr(ctx, 16, 72 + i * 26, 74 - (i % 2) * 16, 6, 3, i === 0 ? THEMES.writing.accent : '#bcc8d8')
  text(ctx, isReport ? '调研结论摘要' : '稿件正文', 132, 62, '#2b3648', '700 15px "PingFang SC", sans-serif')
  const lineCount = 6 + Math.floor((t * 1.8) % 4)
  for (let i = 0; i < lineCount; i++) {
    ctx.fillStyle = i % 4 === 0 ? '#9a6f50' : '#c3ccd8'
    ctx.fillRect(132, 84 + i * 24, i % 4 === 0 ? 240 : 316 - ((i * 31) % 100), i % 4 === 0 ? 7 : 6)
  }
  const cy = 84 + Math.min(lineCount - 1, 5) * 24
  if (Math.floor(t * 2.5) % 2 === 0) { ctx.fillStyle = THEMES.writing.accent; ctx.fillRect(136 + (lineCount * 37) % 260, cy - 7, 2, 11) }
  ctx.fillStyle = '#eef2f7'; ctx.fillRect(0, 296, 512, 24)
  text(ctx, `字数 ${1200 + Math.floor(t * 6) % 800}  ·  已自动保存`, 16, 312, '#607189', '11px sans-serif')
  pill(ctx, phaseZh('writing'), THEMES.writing.accent)
}

function drawDataBoard(ctx: Ctx, c: OfficeCharacter, t: number) {
  chrome(ctx, `${c.name} — 指标看板`, '#182c28')
  ctx.fillStyle = '#f3f7f8'; ctx.fillRect(0, 34, 512, 286)
  const kpis = [['活跃用户', '12,840'], ['转化率', '8.6%'], ['留存率', '64.2%']]
  kpis.forEach(([k, v], i) => {
    rr(ctx, 18 + i * 162, 46, 150, 58, 8, '#ffffff', '#dde8e8')
    text(ctx, k!, 30 + i * 162, 66, '#64748b', '11px sans-serif')
    text(ctx, v!, 30 + i * 162, 92, THEMES.data.accent, '700 20px sans-serif')
  })
  rr(ctx, 18, 114, 312, 182, 8, '#ffffff', '#dde8e8')
  ctx.strokeStyle = '#dce6e6'; ctx.lineWidth = 1
  for (let i = 0; i < 4; i++) { ctx.beginPath(); ctx.moveTo(32, 146 + i * 36); ctx.lineTo(316, 146 + i * 36); ctx.stroke() }
  ctx.strokeStyle = THEMES.data.accent; ctx.lineWidth = 3
  ctx.beginPath()
  for (let i = 0; i < 12; i++) {
    const x = 34 + i * 25, y = 240 - (Math.sin(i * 0.8 + t * 1.5) * 0.4 + 0.5) * 95
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y)
  }
  ctx.stroke()
  // 右侧表格行
  for (let r = 0; r < 5; r++) {
    rr(ctx, 340, 114 + r * 37, 154, 32, 6, r % 2 ? '#f7fafa' : '#eaf2f0')
    rr(ctx, 350, 126 + r * 37, 48, 7, 3, '#7a928b')
    rr(ctx, 416, 126 + r * 37, 56, 7, 3, THEMES.data.accent)
  }
  pill(ctx, phaseZh('writing'), THEMES.data.accent)
}

function drawProductBoard(ctx: Ctx, c: OfficeCharacter, t: number) {
  chrome(ctx, `${c.name} — 项目协同看板`, '#2b2620')
  ctx.fillStyle = '#f6f5f2'; ctx.fillRect(0, 34, 512, 286)
  const cols = [['待处理', '#94a3b8'], ['进行中', '#3b82f6'], ['已完成', '#10b981']] as const
  cols.forEach(([label, col], ci) => {
    const x = 18 + ci * 162
    rr(ctx, x, 48, 150, 250, 8, '#ebe9e4')
    ctx.fillStyle = col; ctx.beginPath(); ctx.arc(x + 16, 68, 5, 0, Math.PI * 2); ctx.fill()
    text(ctx, label, x + 28, 72, '#3b3a38', '700 12px sans-serif')
    const n = ci === 1 ? 3 : 2
    for (let k = 0; k < n; k++) {
      rr(ctx, x + 10, 86 + k * 62, 130, 52, 6, '#ffffff')
      rr(ctx, x + 18, 96 + k * 62, 34, 10, 4, [THEMES.product.accent, '#4f8df7', '#e05d8f'][ci]!)
      rr(ctx, x + 18, 114 + k * 62, 100 - ((k * 23) % 30), 6, 3, '#b8c0cc')
      rr(ctx, x + 18, 126 + k * 62, 60, 5, 3, '#d5dbe5')
    }
  })
  void t
  pill(ctx, phaseZh('writing'), THEMES.product.accent)
}

function drawVideoTimeline(ctx: Ctx, c: OfficeCharacter, t: number, act: string) {
  chrome(ctx, `${c.name} — ${(act || '成片剪辑').slice(0, 12)}.prproj`, '#231d2a')
  ctx.fillStyle = '#191521'; ctx.fillRect(0, 34, 512, 286)
  // 预览监视器
  rr(ctx, 24, 48, 290, 148, 8, '#0f0c14')
  const g = ctx.createLinearGradient(30, 52, 300, 188)
  g.addColorStop(0, THEMES.video.accent); g.addColorStop(1, '#3d5a9e')
  rr(ctx, 30, 52, 278, 132, 4, undefined)
  ctx.save(); ctx.beginPath(); ctx.roundRect(30, 52, 278, 132, 4); ctx.fillStyle = g; ctx.fill(); ctx.restore()
  ctx.fillStyle = 'rgba(255,255,255,0.85)'; ctx.beginPath(); ctx.moveTo(158, 104); ctx.lineTo(184, 118); ctx.lineTo(158, 132); ctx.fill()
  // 右侧素材箱
  for (let i = 0; i < 6; i++) {
    rr(ctx, 330 + (i % 3) * 52, 50 + Math.floor(i / 3) * 44, 46, 36, 4, ['#e06d53', '#4f8df7', '#4db6a3', '#f4d35e', '#b072d1', '#e05d8f'][i]!)
  }
  text(ctx, '素材箱 12 项', 330, 152, '#c8b9d8', '11px sans-serif')
  // 多轨时间线
  const tracks = ['#4f8df7', '#b072d1', '#4db6a3']
  for (let tr = 0; tr < 3; tr++) {
    ctx.fillStyle = '#2a2335'; ctx.fillRect(24, 208 + tr * 26, 464, 22)
    for (let k = 0; k < 3; k++) {
      const cw = 80 + ((tr * 31 + k * 47 + deskSeed(c) * 13) % 60)
      rr(ctx, 30 + k * 152, 210 + tr * 26, cw, 18, 3, tracks[tr]!)
    }
  }
  const px = 40 + ((t * 36) % 430)
  ctx.strokeStyle = '#ff4d6d'; ctx.lineWidth = 2
  ctx.beginPath(); ctx.moveTo(px, 202); ctx.lineTo(px, 290); ctx.stroke()
  pill(ctx, phaseZh('writing'), THEMES.video.accent)
}

function drawExecuteJob(ctx: Ctx, c: OfficeCharacter, profile: WorkProfileKind, t: number, act: string) {
  const th = THEMES[profile]
  const titles: Record<WorkProfileKind, string> = {
    code: `终端 — ${c.name} @ office`, design: `批量导出 — 资源处理`, writing: `发布流水线 — 排版校验`,
    research: `资料采集器 — 批量抓取`, data: `数据任务 — 脚本运行`, product: `自动化流程 — 执行中`,
    ops: `批处理任务 — 运行中`, video: `渲染队列 — 视频导出`,
  }
  chrome(ctx, titles[profile], profile === 'code' ? '#131b27' : th.bg1)

  if (profile === 'code') {
    ctx.fillStyle = '#0b121c'; ctx.fillRect(0, 34, 512, 262)
    const logs = [
      ['#7ee2a8', '$ pnpm run build'], ['#8ea8ff', '> vue-tsc -b && vite build'],
      ['#c8d3e8', '  transforming modules...'], ['#7ee2a8', '  ✓ modules transformed'],
      ['#8ea8ff', '$ npx vitest run'], ['#7ee2a8', '  ✓ tests passed'],
      ['#ffd166', '  bundling assets...'], ['#9ad1ff', `$ ${act || 'task run'}`.slice(0, 38)],
    ]
    ctx.font = '500 13px monospace'
    const offset = Math.floor(t * 2.8) % logs.length
    for (let i = 0; i < 9; i++) {
      const item = logs[(i + offset) % logs.length]!
      ctx.fillStyle = item[0]!; ctx.fillText(item[1]!, 20, 66 + i * 26)
    }
  } else {
    ctx.fillStyle = th.bg1; ctx.fillRect(0, 34, 512, 262)
    const stepSets: Record<Exclude<WorkProfileKind, 'code'>, string[]> = {
      design: ['解析设计稿图层', '切图导出 banner_v3.png', '压缩 webp 资源', '同步设计标注'],
      writing: ['提取全文要点', '敏感词与错别字校对', '套用排版模板', '生成成稿文档'],
      research: ['并发抓取来源网页', '解析正文与引用', '去重与摘要归纳', '归档调研素材'],
      data: ['连接数据仓库', '执行聚合查询', '校验指标口径', '输出结果表'],
      product: ['读取流程节点', '执行子任务派发', '汇总进度状态', '同步黑板'],
      ops: ['读取待处理清单', '批量校验字段', '写入处理结果', '生成回执'],
      video: ['解码原始素材', `渲染画面帧`, '合成音轨', '导出 MP4 成片'],
    }
    const steps = stepSets[profile]
    for (let i = 0; i < steps.length; i++) {
      const y = 56 + i * 52
      const prog = Math.max(0, Math.min(1, t * 0.6 - i * 0.22))
      rr(ctx, 24, y, 464, 42, 8, 'rgba(255,255,255,0.08)')
      ctx.fillStyle = prog >= 1 ? '#34d399' : th.accent
      ctx.beginPath(); ctx.arc(44, y + 21, 9, 0, Math.PI * 2); ctx.fill()
      text(ctx, prog >= 1 ? '✓' : String(i + 1), 39, y + 25, '#102018', '700 11px sans-serif')
      text(ctx, steps[i]!, 64, y + 26, '#eef4ff', '600 13px sans-serif')
      rr(ctx, 290, y + 17, 180, 8, 4, 'rgba(255,255,255,0.14)')
      rr(ctx, 290, y + 17, 180 * prog, 8, 4, th.accent)
    }
    text(ctx, `当前：${act.slice(0, 22)}`, 28, 282, '#c9d6ee', '11px sans-serif')
  }
  const pct = (t * 0.45) % 1
  ctx.fillStyle = 'rgba(0,0,0,0.35)'; ctx.fillRect(0, 292, 512, 28)
  rr(ctx, 18, 302, 340 * pct, 7, 4, th.accent)
  text(ctx, `${Math.round(pct * 100)}%`, 380, 310, '#ffffff', '700 12px sans-serif')
  pill(ctx, phaseZh('command'), th.accent)
}

export function drawScreenContent(ctx: Ctx, c: OfficeCharacter | undefined, t: number, deskIndex = 0): void {
  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#141b28'
  ctx.fillRect(0, 0, 512, 320)

  if (!c) {
    const g = ctx.createLinearGradient(0, 0, 512, 320)
    const palettes = [['#22385c', '#1d5e5b'], ['#34385c', '#1c2846'], ['#3c3352', '#1f2c46'], ['#254552', '#1d2c44']]
    const pal = palettes[deskIndex % palettes.length]!
    g.addColorStop(0, pal[0]!); g.addColorStop(1, pal[1]!)
    ctx.fillStyle = g; ctx.fillRect(0, 0, 512, 320)
    text(ctx, 'AIVoice Office', 56, 128, '#ffffff', '700 28px sans-serif')
    text(ctx, `工位 ${String(deskIndex + 1).padStart(2, '0')} · 等待新同事入驻`, 56, 168, 'rgba(230,240,255,0.85)', '500 15px sans-serif')
    rr(ctx, 56, 192, 160, 6, 3, `rgba(255,255,255,${0.2 + 0.2 * Math.sin(t * 3)})`)
    ctx.restore()
    return
  }

  const phase: OfficePhase = c.runtime?.phase || 'idle'
  const profile = workProfileFor(c)
  const th = THEMES[profile]
  const act = String(c.runtime?.activityText || '').replace(/\s+/g, ' ').trim()

  if (phase === 'thinking' || phase === 'meeting') {
    if (phase === 'meeting') {
      chrome(ctx, `会议协同 — ${c.name}`, '#232038')
      ctx.fillStyle = '#1d2235'; ctx.fillRect(0, 34, 512, 286)
      const cols = ['#e06d53', '#4f86c6', '#9b72cf', '#4db6a3', '#e05d8f', '#d99b3d']
      const names = ['林夕', '周岩', '鹿鸣', '唐棠', '安然', '季风']
      for (let i = 0; i < 6; i++) {
        const gx = 22 + (i % 3) * 158, gy = 50 + Math.floor(i / 3) * 118
        rr(ctx, gx, gy, 148, 104, 10, '#303a58')
        const cc = i === 1 ? (c.avatar?.shirt || cols[i]!) : cols[(i + deskSeed(c)) % cols.length]!
        ctx.fillStyle = cc
        ctx.beginPath(); ctx.arc(gx + 74, gy + 42, 22, 0, Math.PI * 2); ctx.fill()
        ctx.beginPath(); ctx.ellipse(gx + 74, gy + 86, 34, 24, 0, Math.PI, Math.PI * 2); ctx.fill()
        const who = i === 1 ? `${c.name}（发言）` : names[(i + deskSeed(c)) % names.length]!
        text(ctx, who, gx + 10, gy + 94, '#e4ebff', '11px sans-serif')
      }
      pill(ctx, phaseZh('meeting'), th.accent)
    } else drawThinking(ctx, c, profile, t, act)
  } else if (phase === 'research') {
    drawResearch(ctx, c, profile, t, act)
  } else if (phase === 'writing') {
    if (profile === 'code') drawCodeIDE(ctx, c, t, act)
    else if (profile === 'design') drawDesignCanvas(ctx, c, t, act)
    else if (profile === 'data') drawDataBoard(ctx, c, t)
    else if (profile === 'product' || profile === 'ops') drawProductBoard(ctx, c, t)
    else if (profile === 'video') drawVideoTimeline(ctx, c, t, act)
    else drawWritingDoc(ctx, c, t, act, profile === 'research')
  } else if (phase === 'command' || phase === 'executing') {
    drawExecuteJob(ctx, c, profile, t, act)
  } else if (phase === 'waiting') {
    chrome(ctx, '审批确认 — 等待你的决定', '#2b2520')
    ctx.fillStyle = '#222b3c'; ctx.fillRect(0, 34, 512, 286)
    rr(ctx, 66, 72, 380, 176, 18, '#fff7e8')
    text(ctx, '需要你拍板确认', 96, 118, '#d97706', '700 21px "PingFang SC", sans-serif')
    ctx.font = '500 14px "PingFang SC", sans-serif'
    clipText(ctx, (act || '有一个工具调用或方案待批准'), 96, 154, 330)
    ctx.fillStyle = th.accent
    ctx.save(); ctx.beginPath(); ctx.roundRect(96, 184, 140, 40, 10); ctx.fillStyle = `rgba(217,119,6,${0.75 + 0.25 * Math.sin(t * 5)})`; ctx.fill(); ctx.restore()
    text(ctx, '✓ 同意执行', 128, 210, '#ffffff', '600 14px sans-serif')
    rr(ctx, 254, 184, 110, 40, 0)
    ctx.strokeStyle = '#d6c8b4'; ctx.lineWidth = 2; ctx.strokeRect(254, 184, 110, 40)
    pill(ctx, phaseZh('waiting'), '#d97706')
  } else if (phase === 'error') {
    chrome(ctx, `运行异常 — ${th.app}`, '#321f26')
    ctx.fillStyle = '#21141b'; ctx.fillRect(0, 34, 512, 286)
    ctx.fillStyle = '#ef4444'; ctx.fillRect(0, 34, 512, 5)
    const errTitles: Record<WorkProfileKind, string> = {
      code: '✕ RuntimeError / Build Failed', design: '✕ ExportError · 导出中断', writing: '✕ SyncError · 文稿同步中断',
      research: '✕ FetchError · 抓取受阻', data: '✕ QueryError · 数据任务异常', product: '✕ FlowError · 流程阻塞',
      ops: '✕ TaskError · 批次处理失败', video: '✕ RenderError · 渲染中断',
    }
    text(ctx, errTitles[profile], 26, 86, '#fca5a5', '700 19px monospace')
    text(ctx, `${c.name} 的任务遇到异常：`, 26, 122, '#f3c5c5', '13px sans-serif')
    ctx.font = '13px sans-serif'; ctx.fillStyle = '#f3c5c5'
    clipText(ctx, act || '上游服务暂时中断', 26, 152, 460)
    rr(ctx, 26, 218, 456, 40, 8, '#7f1d1d')
    text(ctx, '已暂停当前步骤 · 等你指示是否重试', 40, 243, '#fecaca', '600 13px sans-serif')
    pill(ctx, phaseZh('error'), '#dc2626')
  } else if (phase === 'celebrate') {
    chrome(ctx, `交付完成 — ${th.app}`, '#153228')
    const g = ctx.createLinearGradient(0, 34, 512, 320)
    g.addColorStop(0, '#134e3a'); g.addColorStop(1, '#0f766e')
    ctx.fillStyle = g; ctx.fillRect(0, 34, 512, 286)
    ctx.fillStyle = '#34d399'; ctx.beginPath(); ctx.arc(110, 166, 46, 0, Math.PI * 2); ctx.fill()
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 9; ctx.lineCap = 'round'; ctx.lineJoin = 'round'
    ctx.beginPath(); ctx.moveTo(88, 166); ctx.lineTo(104, 184); ctx.lineTo(134, 148); ctx.stroke()
    text(ctx, '任务完成！', 178, 150, '#ffffff', '700 27px "PingFang SC", sans-serif')
    text(ctx, th.deliverable, 178, 182, '#ccfbf1', '500 14px "PingFang SC", sans-serif')
    text(ctx, `${c.name} 已提交成果，欢迎验收`, 178, 210, '#a7f3d0', '12px sans-serif')
    pill(ctx, phaseZh('celebrate'), '#10b981')
  } else {
    drawIdleDesktop(ctx, c, profile, t, deskIndex)
  }
  ctx.restore()
}

function drawChatSide(ctx: Ctx, c: OfficeCharacter, t: number, deskIndex: number): void {
  chrome(ctx, `团队消息 — ${c.name} 的工作群`, '#252c3b', 384, 240, 28)
  ctx.fillStyle = '#1c2230'; ctx.fillRect(0, 28, 384, 212)
  const msgs = [
    ['林夕', '这个方案下午能过一下吗？', '#e06d53', true],
    [c.name, '刚改完最后一部分，马上发你～', '#5b8def', false],
    ['唐棠', '配色我更新到共享文档啦', '#b072d1', true],
    ['阿哲', '👍 辛苦！', '#4db6a3', true],
  ]
  const shift = Math.floor(t / 9) % msgs.length
  for (let i = 0; i < 3; i++) {
    const m = msgs[(i + shift + deskIndex) % msgs.length]!
    const y = 38 + i * 54
    ctx.fillStyle = m[3] as string
    ctx.beginPath(); ctx.arc(26, y + 16, 11, 0, Math.PI * 2); ctx.fill()
    text(ctx, String(m[0]), 44, y + 10, '#9fb0c8', '11px sans-serif')
    const isMe = m[0] === c.name
    rr(ctx, 44, y + 16, isMe ? 210 : 180, 28, 8, isMe ? '#3566c4' : '#313c52')
    text(ctx, String(m[1]), 52, y + 35, '#eef3fc', '11px sans-serif')
  }
  rr(ctx, 12, 208, 360, 24, 12, '#2c3648')
  text(ctx, '输入消息…', 26, 224, '#7c8ba4', '11px sans-serif')
}

export function drawSideScreenContent(ctx: Ctx, c: OfficeCharacter | undefined, t: number, deskIndex = 0): void {
  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#152033'
  ctx.fillRect(0, 0, 384, 240)

  if (!c) {
    const g = ctx.createLinearGradient(0, 0, 384, 240)
    g.addColorStop(0, '#1b2b44'); g.addColorStop(1, '#141d30')
    ctx.fillStyle = g; ctx.fillRect(0, 0, 384, 240)
    text(ctx, `工位 ${String(deskIndex + 1).padStart(2, '0')}`, 26, 98, 'rgba(220,232,255,0.85)', '700 24px sans-serif')
    text(ctx, '屏幕待机中', 26, 128, 'rgba(170,190,220,0.6)', '13px sans-serif')
    ctx.restore()
    return
  }

  const profile = workProfileFor(c)
  const th = THEMES[profile]
  // 每 3 个工位有 1 个副屏开聊天软件，打破清一色代码窗
  if ((deskIndex + deskSeed(c)) % 3 === 0) {
    drawChatSide(ctx, c, t, deskIndex)
    ctx.restore()
    return
  }

  if (profile === 'code') {
    chrome(ctx, 'Explorer · 文件与 Git', '#182234', 384, 240, 28)
    ctx.fillStyle = '#111a29'; ctx.fillRect(0, 28, 384, 212)
    const files = ['src/components', 'src/lib', '  OfficePage.vue', '  api.ts', 'package.json', 'README.md']
    files.forEach((f, i) => {
      text(ctx, (f.startsWith('  ') ? '  ' : '▸ ') + f.trim(), 18 + (f.startsWith('  ') ? 14 : 0), 54 + i * 24, i === 2 ? '#8fc5ff' : '#c5d2e8', '12px monospace')
    })
    rr(ctx, 14, 192, 356, 32, 6, '#1e2d46')
    text(ctx, '⎇ feat/office  ✓ clean  3 commits', 24, 213, '#7ee2a8', '11px monospace')
  } else if (profile === 'design') {
    chrome(ctx, 'Color Palette · 色板与字体', '#2b2438', 384, 240, 28)
    ctx.fillStyle = '#f7f4fb'; ctx.fillRect(0, 28, 384, 212)
    const cols = [c.avatar?.shirt || '#b072d1', c.avatar?.accent || '#ffd166', '#e06d53', '#4db6a3', '#3c4257', '#f5efe6']
    cols.forEach((cc, i) => {
      rr(ctx, 18 + (i % 6) * 58, 44, 50, 62, 6, cc, '#d8d2e2')
    })
    text(ctx, 'Aa', 22, 168, '#3b2f4d', '700 42px Georgia, serif')
    text(ctx, '标题 32 / 24   正文 14 / 12', 110, 150, '#6d617e', '600 12px sans-serif')
    text(ctx, '8px 栅格系统 · 圆角 12px', 110, 172, '#8b7f9a', '12px sans-serif')
  } else if (profile === 'writing') {
    ctx.fillStyle = '#d8c2a0'; ctx.fillRect(0, 0, 384, 240)
    text(ctx, '灵感便签墙', 18, 24, '#4a3520', '700 14px sans-serif')
    const notes = [['#fff3a8', '金句：让文字有温度'], ['#ffc9d6', '标题备选 3 个方案'], ['#c4f0df', '引用出处记得核对'], ['#d6dcff', '结尾行动号召'] ]
    notes.forEach(([col, s], i) => {
      ctx.save()
      ctx.translate(22 + (i % 2) * 174, 42 + Math.floor(i / 2) * 92)
      ctx.rotate((i % 2 ? 1 : -1) * 0.03)
      rr(ctx, 0, 0, 156, 78, 4, col!, undefined)
      ctx.fillStyle = '#4b3d2e'; ctx.font = '600 13px "PingFang SC", sans-serif'; ctx.fillText(s!, 12, 32)
      ctx.restore()
    })
  } else if (profile === 'data') {
    chrome(ctx, 'Metrics · 实时指标', '#172c26', 384, 240, 28)
    ctx.fillStyle = '#f2f7f5'; ctx.fillRect(0, 28, 384, 212)
    // 环形图
    const cx = 96, cy = 136, r = 58
    const segs: Array<[number, string]> = [[0.42, '#35b67f'], [0.3, '#4f8df7'], [0.18, '#f4d35e'], [0.1, '#e06d53']]
    let a0 = -Math.PI / 2
    for (const [frac, cc] of segs) {
      const a1 = a0 + frac * Math.PI * 2
      ctx.beginPath(); ctx.arc(cx, cy, r, a0, a1); ctx.arc(cx, cy, r * 0.58, a1, a0, true); ctx.closePath()
      ctx.fillStyle = cc; ctx.fill()
      a0 = a1
    }
    const vals = [['总请求量', '48.2k'], ['成功率', '99.4%'], ['平均耗时', '1.24s']]
    vals.forEach(([k, v], i) => {
      text(ctx, k!, 182, 76 + i * 48, '#5f756d', '12px sans-serif')
      text(ctx, v!, 182, 98 + i * 48, '#1d3b32', '700 20px sans-serif')
    })
  } else if (profile === 'video') {
    chrome(ctx, 'Media Pool · 素材库', '#241d2c', 384, 240, 28)
    ctx.fillStyle = '#1b1622'; ctx.fillRect(0, 28, 384, 212)
    const cols = ['#e06d53', '#5b8def', '#4db6a3', '#f4d35e', '#b072d1', '#e05d8f']
    for (let i = 0; i < 6; i++) {
      const x = 16 + (i % 3) * 120, y = 42 + Math.floor(i / 3) * 92
      rr(ctx, x, y, 108, 64, 5, cols[i]!)
      rr(ctx, x + 66, y + 48, 38, 13, 3, 'rgba(0,0,0,0.6)')
      text(ctx, `00:0${i + 2}:1${i}`, x + 68, y + 58, '#fff', '9px monospace')
    }
  } else {
    // 通用/调研/产品/运营：日程与待办清单
    chrome(ctx, profile === 'research' ? 'Bookmarks · 参考收藏' : '日程与待办 · Today', '#223044', 384, 240, 28)
    ctx.fillStyle = '#f4f7fb'; ctx.fillRect(0, 28, 384, 212)
    const rows = profile === 'research'
      ? ['行业白皮书 2026.pdf', '竞品功能对比表', '用户访谈纪要 #12', '数据口径说明文档']
      : ['10:00 需求同步会', '12:30 午饭 & 咖啡', '14:00 方案评审', '16:30 进度复盘']
    rows.forEach((s, i) => {
      const y = 44 + i * 44
      rr(ctx, 14, y, 356, 36, 6, '#ffffff', '#e2e8f2')
      ctx.strokeStyle = th.accent; ctx.lineWidth = 2; ctx.strokeRect(26, y + 10, 15, 15)
      if (i < 2) { text(ctx, '✓', 28, y + 23, th.accent, '700 12px sans-serif') }
      text(ctx, s, 52, y + 23, '#344258', '600 12px sans-serif')
    })
  }
  ctx.restore()
}
