// 自动化任务调度（对齐 ios/main.py 的 _job_loop）：每 20 秒扫一遍任务表，
// 到点执行（AI 播报 or 标题直推）并 Web Push 到手机。last_fire_date 落 config.json。
import { loadConfig, saveConfig, type ConfigStore } from '../../config.js'
import { pushWeb } from './webpush.js'
import { llmOnce } from '../llm/llmonce.js'
import { estimateCost } from '../../llm.js'
import type { SessionStore } from '../../store.js'

const pad2 = (n: number) => String(n).padStart(2, '0')
const dateStr = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
const isoWeekday = (d: Date) => ((d.getDay() + 6) % 7) + 1 // 1=周一 … 7=周日

function sameDayAt(now: Date, time: string): Date | null {
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(String(time || '').trim())
  if (!m) return null
  const d = new Date(now)
  d.setHours(Number(m[1]), Number(m[2]), 0, 0)
  return d
}

function jobDue(job: any, now: Date): boolean {
  if (job.done || job.paused || job.enabled === false) return false
  if (!job.time) return false
  if (job.last_fire_date === dateStr(now)) return false
  const fireAt = sameDayAt(now, String(job.time))
  if (!fireAt || now < fireAt) return false
  const repeat = job.repeat || 'daily'
  if (repeat === 'weekly' && !(Array.isArray(job.weekdays) ? job.weekdays : []).map(Number).includes(isoWeekday(now))) return false
  return true
}

/** 下次要执行的时间（给前端任务列表显示） */
export function nextRun(job: any, now = new Date()): string {
  if (job.done || job.paused || job.enabled === false) return ''
  const repeat = job.repeat || 'daily'
  for (let i = 0; i < 8; i++) {
    const d = new Date(now)
    d.setDate(d.getDate() + i)
    if (repeat === 'weekly' && !(Array.isArray(job.weekdays) ? job.weekdays : []).map(Number).includes(isoWeekday(d))) continue
    const fireAt = sameDayAt(d, String(job.time))
    if (!fireAt || fireAt <= now) continue
    if (job.last_fire_date === dateStr(d) && i === 0) continue
    const hm = `${pad2(fireAt.getHours())}:${pad2(fireAt.getMinutes())}`
    return i === 0 ? hm : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`
  }
  return ''
}

async function fireJob(store: ConfigStore, cfg: any, job: any, sessions?: SessionStore): Promise<void> {
  const title = String(job.title || '提醒')
  let body = title
  if (job.ai) {
    const now = new Date()
    const zh = `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 ${pad2(now.getHours())}:${pad2(now.getMinutes())}`
    const prompt = `现在是${zh}。请围绕「${title}」生成一段简短口语化的中文播报，100 字以内，直接说内容，不要开场白和客套话。`
    let usage = { prompt: 0, completion: 0, cached: 0 }
    const out = await llmOnce(store, cfg, [
      { role: 'system', content: '你在生成一条定时任务的语音播报。简短、直接、口语化，不要调用工具。' },
      { role: 'user', content: prompt },
    ], { maxTokens: 300, timeoutMs: 90000, onUsage: (u) => { usage = u } })
    if (usage.prompt || usage.completion) {
      const [cost] = estimateCost(cfg, String(cfg.model || ''), usage.prompt, usage.completion, usage.cached)
      try {
        sessions?.logUsage({
          provider: String(cfg.providers?.find((p: any) => p.id === cfg.active?.provider)?.name || ''),
          model: String(cfg.model || ''), ...usage, cost, kind: 'job',
        })
      } catch { /* ignore */ }
    }
    if (out) body = out
  }
  const [ok, detail] = await pushWeb(store, title, body)
  if (!ok) console.warn(`[jobs] 推送失败（${job.id}）：${detail}`)
}

/** 长驻模式下启动调度循环（cli / Electron 进程内共用） */
export function startJobLoop(store: ConfigStore, sessions?: SessionStore): void {
  const tick = async () => {
    try {
      const cfg = loadConfig(store)
      const jobs: any[] = Array.isArray(cfg.jobs) ? cfg.jobs : []
      const now = new Date()
      const fired: Array<{ id: string; once: boolean }> = []
      for (const job of jobs) {
        if (!jobDue(job, now)) continue
        try {
          await fireJob(store, cfg, job, sessions)
        } catch (exc: any) {
          console.warn(`[jobs] 执行失败（${job.id}）：${exc?.message || exc}`)
        }
        fired.push({ id: String(job.id), once: job.repeat === 'once' })
      }
      if (fired.length) {
        // AI 播报可能耗时几秒，期间用户可能改过配置：重读再按 id 更新，别整份覆盖
        const cfg2 = loadConfig(store)
        const list: any[] = Array.isArray(cfg2.jobs) ? cfg2.jobs : []
        cfg2.jobs = list
          .map((j) => (fired.some((f) => f.id === String(j.id)) ? { ...j, last_fire_date: dateStr(now) } : j))
          .filter((j) => !fired.some((f) => f.id === String(j.id) && f.once))
        saveConfig(store, cfg2)
      }
    } catch (exc: any) {
      console.warn('[jobs] 循环异常：', exc?.message || exc)
    }
  }
  const timer = setInterval(tick, 20000)
  timer.unref?.()
}
