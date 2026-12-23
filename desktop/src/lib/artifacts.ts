import { reactive } from 'vue'
import { t } from './i18n'

/** 产物（Artifacts）：把计划 / 验收报告 / 截图证据 / 批注结论按任务归档，
 *  和对话正文分开存。localStorage 持久化（与 recentJobs 同策略），不依赖后端改动。 */

export type ArtifactKind = 'plan' | 'report' | 'screenshot' | 'note' | 'annotation'

export interface Artifact {
  id: string
  convId: string
  /** 所属任务标题（对话标题的快照，删对话后仍能看懂） */
  task: string
  kind: ArtifactKind
  title: string
  ts: number
  /** 正文（计划 / 报告 / 批注文字） */
  text?: string
  /** 截图证据（dataUrl，png） */
  image?: string
  /** 附加信息（批注框坐标 / 预览地址等） */
  meta?: Record<string, any>
}

const LS = 'aivoice.artifacts'
export const artifacts = reactive<Artifact[]>([])

export function loadArtifacts() {
  try {
    const a = JSON.parse(localStorage.getItem(LS) || '[]')
    if (Array.isArray(a)) {
      artifacts.splice(0, artifacts.length, ...a.filter((x) => x && x.id && x.ts).slice(0, 200))
    }
  } catch {
    /* 坏数据不阻塞启动 */
  }
}

function persist() {
  try {
    localStorage.setItem(LS, JSON.stringify(artifacts.slice(0, 200)))
  } catch {
    /* 截图太大存不下：丢掉最老的一条再试一次 */
    try {
      artifacts.splice(0, 1)
      localStorage.setItem(LS, JSON.stringify(artifacts.slice(0, 200)))
    } catch { /* 放弃持久化，内存里还在 */ }
  }
}

const KIND_KEY: Record<ArtifactKind, string> = {
  plan: '实施计划',
  report: '验收报告',
  screenshot: '截图证据',
  note: '记录',
  annotation: '批注',
}

/** 产物类型展示名（跟随界面语言） */
export function kindLabel(k: ArtifactKind): string {
  return t(KIND_KEY[k] || k)
}

/** 新增一个产物；返回它。dispatch `aivoice-artifact` 让右视图可自动定位。 */
export function addArtifact(a: Omit<Artifact, 'id' | 'ts'> & { id?: string; ts?: number }): Artifact {
  const item: Artifact = {
    id: a.id || `af_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    ts: a.ts || Date.now(),
    convId: a.convId || '',
    task: a.task || t('未命名任务'),
    kind: a.kind || 'note',
    title: a.title || t('未命名产物'),
    text: a.text,
    image: a.image,
    meta: a.meta,
  }
  const i = artifacts.findIndex((x) => x.id === item.id)
  if (i >= 0) artifacts.splice(i, 1)
  artifacts.unshift(item)
  if (artifacts.length > 200) artifacts.length = 200
  persist()
  window.dispatchEvent(new CustomEvent('aivoice-artifact', { detail: { id: item.id, kind: item.kind } }))
  return item
}

export function removeArtifact(id: string) {
  const i = artifacts.findIndex((x) => x.id === id)
  if (i < 0) return
  artifacts.splice(i, 1)
  persist()
}

export function clearArtifacts() {
  artifacts.splice(0, artifacts.length)
  persist()
}

/** 删除对话时清掉它名下的产物（截图很占空间） */
export function removeArtifactsByConv(convId: string) {
  if (!convId) return
  const before = artifacts.length
  for (let i = artifacts.length - 1; i >= 0; i--) if (artifacts[i].convId === convId) artifacts.splice(i, 1)
  if (artifacts.length !== before) persist()
}
