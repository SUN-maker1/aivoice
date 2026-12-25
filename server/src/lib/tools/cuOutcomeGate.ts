// 统一完成成果核验（Outcome Gate）：RT 文字循环、悬浮球语音/打字循环、非 RT 标准 CU 循环共用。
// 只认最新真实画面里可见的证据（文件气泡/消息气泡在消息区已发送位置），不认工具「已投递/已按键」自述；
// 判定器故障保持执行层 fail-open（不卡死用户），但把 verified=false 如实交给调用方，绝不把模型的「已发送」原话当已核验事实转述。

import type { ConfigStore } from '../../config.js'
import { cuDecide } from '../llm/cuDecide.js'
import { recordLatency } from './cuLatency.js'
import { logAuxUsage } from '../llm/auxUsageLog.js'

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

const NO_SEND_CONSTRAINT_RE = /(不要|别|严禁|禁止|先不|暂不|勿|无需|不用).{0,5}(发送|发消息|发出去|发表|发布|提交|点发表|点发送|点提交)|只编辑|仅编辑|只填写|仅填写|只输入不|不点击发表|不点发表|不点发送|不要点发表/

export function hasNoSendConstraint(text: string): boolean {
  return NO_SEND_CONSTRAINT_RE.test(String(text || ''))
}

export function isPublishOrSendGoal(text: string): boolean {
  const s = String(text || '')
  if (hasNoSendConstraint(s)) return false
  return /发送|发给|发消息|发表|发布|提交|上传|发出去|分享到|评论到/.test(s)
    || /保存到|保存文件|另存为/.test(s)
    || /(发|传).{0,6}(文件|附件)|文件.{0,6}(发给|发送|传给|传到)/.test(s)
}

export function claimsPublishedOrSent(text: string): boolean {
  const s = String(text || '').trim()
  if (!s || NOT_CLAIM_RE.test(s)) return false
  return /(已|已经)(成功)?(发送|发表|发布|发出)|发送成功|发表成功|发布成功|成功发表|成功发送/.test(s)
}

export function buildCuDualOutcomeQuestion(taskText: string, claimText: string): string {
  if (hasNoSendConstraint(taskText)) {
    return [
      `【用户原始要求】${taskText.slice(0, 360)}`,
      `【执行者汇报】${claimText.slice(0, 240)}`,
      '请只根据这张最新屏幕画面独立核验：用户明确要求只编辑/填写、不要发送或发表。画面中内容是否确实仍停留在编辑框/草稿页/填写页里，而没有出现在已发送消息气泡、已发表的朋友圈动态列表或已提交的表单结果里？只有确认未发送/未发表且目标文案已填入时判 yes=true；若发现已经发出或已经发表，判 yes=false 并在 reason 写明看到的已发布证据。',
    ].join('\n')
  }
  return [
    `【用户原始任务】${taskText.slice(0, 360)}`,
    `【执行者声称的完成结果】${claimText.slice(0, 240)}`,
    '请只根据这张最新屏幕画面独立核验用户要求的最终结果是否已真实达成。只认当前画面直接可见的证据：① 若任务涉及发送消息/文件，目标内容或文件名必须已在聊天消息区的已发送气泡（或文件卡片）中出现，输入框草稿、附件预览或确认弹窗不算；② 若任务涉及发表朋友圈/动态，最新动态列表里必须能看到刚发表的目标内容；③ 若是提交表单/保存/上传，画面须显示提交成功或已保存状态。画面能明确确认已达成判 yes=true，否则判 yes=false。',
  ].join('\n')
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
        ? cuDecide(deps.cfgStore, { question, imageUrl, timeoutMs: 4200, ...(deps.model ? { model: deps.model } : {}) }).then((v) => {
          if (v?.usage && (v.usage.prompt || v.usage.completion)) {
            logAuxUsage({
              kind: 'cu_decide',
              model: String(v.model || deps.model || ''),
              provider: String(v.provider || ''),
              prompt: v.usage.prompt,
              completion: v.usage.completion,
              cached: v.usage.cached || 0,
              status: v.error ? 'error' : 'ok',
            })
          }
          return { yes: v?.yes === true, reason: String(v?.reason || ''), error: String(v?.error || '') }
        })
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
