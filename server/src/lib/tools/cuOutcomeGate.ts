// 统一完成成果核验（Outcome Gate）：RT 文字循环、悬浮球语音/打字循环、非 RT 标准 CU 循环共用。
// 只认最新真实画面里可见的证据（文件气泡/消息气泡在消息区已发送位置），不认工具「已投递/已按键」自述；
// 判定器故障保持执行层 fail-open（不卡死用户），但把 verified=false 如实交给调用方，绝不把模型的「已发送」原话当已核验事实转述。

import type { ConfigStore } from '../../config.js'
import { cuDecide } from '../llm/cuDecide.js'
import { recordLatency } from './cuLatency.js'

const SUCCESS_CLAIM_RE = /成功|已完成|已发送|已经发|已发|发出|发好|发过去|已传|传好|已上传|搞定了?|完成啦|发啦|送达|已交付/
const NOT_CLAIM_RE = /未|没有发|没能|失败|尚未|待确认|未确认|无法|不能|拒绝|部分完成|没发出去|无法确认/

export function isFileOrSendGoal(text: string): boolean {
  return /文件|附件|发送|发给|发消息|上传|\.(pdf|xlsx|docx|doc|pptx|zip|rar|7z|txt|csv|png|jpe?g|gif|mp4|mp3)\b/i.test(String(text || ''))
}

export function claimsDoneSuccess(text: string): boolean {
  const s = String(text || '').trim()
  if (!s) return false
  return SUCCESS_CLAIM_RE.test(s) && !NOT_CLAIM_RE.test(s)
}

export function buildOutcomeVerifyQuestion(taskText: string, claimText: string): string {
  return [
    `【用户原始任务】${taskText.slice(0, 360)}`,
    `【执行者声称的完成结果】${claimText.slice(0, 220)}`,
    '请只根据这张最新屏幕画面独立核验：用户要求的目标结果是否已在当前画面中真实达成？要求：① 只认当前画面直接可见的证据，历史旧消息气泡、相似旧文字或模型自称执行过都不算证据；② 若任务涉及发送消息或文件，目标内容/文件名必须已在聊天消息区的已发送气泡（或文件卡片）里出现，绝不能把底部输入框里的草稿/附件预览、未确认的发送确认弹窗、搜索结果页或桌面上的文件图标当成已发送；③ 若是打开/切换/编辑/保存等状态任务，核对目标状态本身。画面能明确确认已达成则判 yes=true，不能确认或明显未完成则判 yes=false。',
  ].join('\n')
}

export interface OutcomeVerifyDeps {
  cfgStore?: ConfigStore
  /** 指定优先核验模型（非 RT 主模型自己看图核验时传主模型名） */
  model?: string
  _verifyDone?: (question: string, imageUrl: string) => Promise<{ yes: boolean; reason?: string; error?: string }>
}

export async function runOutcomeEvidenceCheck(
  deps: OutcomeVerifyDeps,
  question: string,
  imageUrl: string,
): Promise<{ hold: boolean; verified: boolean; reason: string; error: string }> {
  const t0 = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const work: Promise<{ yes: boolean; reason?: string; error?: string }> = deps._verifyDone
      ? deps._verifyDone(question, imageUrl)
      : deps.cfgStore
        ? cuDecide(deps.cfgStore, { question, imageUrl, timeoutMs: 4200, ...(deps.model ? { model: deps.model } : {}) }).then((v) => ({ yes: v?.yes === true, reason: String(v?.reason || ''), error: String(v?.error || '') }))
        : Promise.resolve({ yes: false, error: 'no-judge' })
    const timeout = new Promise<{ yes: boolean; reason?: string; error?: string }>((resolve) => {
      timer = setTimeout(() => resolve({ yes: false, error: 'verify timeout' }), 6000)
      timer.unref?.()
    })
    const res = await Promise.race([work, timeout])
    const error = String(res?.error || '')
    const verified = !error && res?.yes === true
    const hold = !error && res?.yes === false
    recordLatency({ kind: 'finish_verify', action: 'verify_done', elapsed_ms: Date.now() - t0, ok: !error, blocked: hold, note: String(res?.reason || error || '').slice(0, 120) })
    return { hold, verified, reason: String(res?.reason || ''), error }
  } catch (e: any) {
    recordLatency({ kind: 'finish_verify', action: 'verify_done', elapsed_ms: Date.now() - t0, ok: false, blocked: false, note: String(e?.message || e).slice(0, 100) })
    return { hold: false, verified: false, reason: '', error: String(e?.message || e) }
  } finally {
    if (timer) clearTimeout(timer)
  }
}
