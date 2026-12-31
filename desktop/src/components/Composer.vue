<script setup lang="ts">
import PixelBuddy from './PixelBuddy.vue'
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { state, ui, activeConv, toast, sendQueue, saveStore, liveFor, setFocus, setTheme, theme, undoLastPrompt, editorCtx } from '../lib/state'
import { sendMessage, scrollToBottom } from '../lib/chat'
import { setPanelTab } from '../lib/shell'
import { cancelChat, injectChatMessage, runShell, exportConversationMd, loadAgents, retryAgentApi, saveModelMeta, setPermMode, initGuide, openCodeViewer, openWsSheet, openKbSheet, openSkills, openInbox, openSettings, refreshProvider, loadSkills, type AgentRow } from '../lib/api'
import { pickImages } from '../lib/images'
import { pickFiles, addFiles, isDocFile, fileBadge } from '../lib/files'
import { addImageFiles } from '../lib/images'
import { openVoice, startVoiceTurn } from '../lib/recorder'
import { uiSound } from '../lib/sound'
import { stopSpeaking } from '../lib/tts'
import { estimateTokens, fmtTokens, fullContextTokens } from '../lib/context'
import { activeModel, activeModelMeta, allProviders, fmtCtx, THINK_INFO } from '../lib/models'
import { t } from '../lib/i18n'
import { localizeToolLabel } from '../lib/toolLabel'
import { starPetVariant, starPetTone } from '../lib/starPet'
import Icon from './Icon.vue'
import UiButton from './ui/UiButton.vue'
import UiIconButton from './ui/UiIconButton.vue'

import UiPopover from './ui/UiPopover.vue'
import ModelPickPop from './ModelPickPop.vue'
import ThinkSlider from './ThinkSlider.vue'
import PlanCard from './PlanCard.vue'
import AtFilePick from './AtFilePick.vue'
import DoctorSheet from './DoctorSheet.vue'
import BtwSheet from './BtwSheet.vue'
import SessionStatusSheet from './SessionStatusSheet.vue'
import ChoiceCard from './ChoiceCard.vue'
import ConfirmCard from './ConfirmCard.vue'

/** 桌面输入卡片：附件条 → 输入框 → 工具行（左：附件/联网/思考；右：上下文/模型/语音/发送）；
 *  工作区 / 写入权限在卡片下方一行（WorkBuddy 式），窄窗口也不挤工具行 */

const text = ref('')
const ta = ref<HTMLTextAreaElement | null>(null)
/** 下一条将使用的模型（含快切）；生成中则显示服务端首帧下发的「本轮实际模型」 */
const selectedModel = computed(() => state.nextModel?.model || activeModel().model || state.cfg.model || t('未配置模型'))
const live = computed(() => liveFor(state.activeId))
/** 生成中：服务端首帧/降级事件下发的本轮实际模型；结束后：从最后一条消息的 usage 回退，
 *  这样报错/任务结束后胶囊仍显示真正用过的模型，不会偷偷弹回「所选」让用户以为没降级。 */
const lastUsageOfConv = computed(() => {
  const msgs = activeConv()?.messages || []
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'assistant' && msgs[i].usage) return msgs[i].usage!
  return null
})
const runtime = computed(() => {
  if (live.value.active) return live.value.runtimeModel
  const u = lastUsageOfConv.value
  if (!u?.model) return null
  // 用户换了模型之后，上一条消息的 usage 不该继续霸占胶囊：
  // 否则「选了 C → 胶囊还显示上轮的 A/B」看起来就像模型又被跳回去了，还会误挂黄光。
  // 只有上次请求的模型仍是当前所选时才保留「实际模型」展示（降级提示仍然有效）。
  const req = String((u as any).requested || '')
  const chosen = selectedModel.value
  if (chosen && ((req && req !== chosen) || (!req && u.model !== chosen))) return null
  return {
    model: u.model,
    provider: String((u as any).provider || ''),
    reason: String(u.reason || 'default'),
    requested: String(u.requested || ''),
  }
})
const modelName = computed(() => runtime.value?.model || selectedModel.value)
/** 实际模型与所选不一致时挂一个「实际」小标，用户一眼知道被路由/降级了 */
const modelSwitched = computed(() => !!runtime.value && runtime.value.model !== (runtime.value.requested || live.value.requestedModel || selectedModel.value))
const ROUTE_LABEL = computed<Record<string, string>>(() => ({
  selected: t('本轮用了你快切的模型'),
  default: t('本轮用了当前默认模型'),
  coding: t('工作区编码会话，已自动改用设置的编码模型'),
  vision: t('这条消息带图，已自动改用视觉模型'),
  failover: t('首选模型不可用，已自动降级到备用模型'),
}))
/** 用户在模型选择器里亲手选过模型（服务端 /api/active 置位）：此后不再自动改用编码模型，
 *  否则「手动选了 deepseek，一发消息又被换成 spark」——用户只会觉得模型被偷偷换掉。 */
const modelLocked = computed(() => !!(state.cfg as any)?.routing?.model_locked)
/** 下一条消息是否会被工作区编码路由改掉（用于提示，和 main.py 的路由条件保持一致） */
const willRoute = computed(() => {
  if (runtime.value || modelLocked.value) return false
  const cm = String((state.cfg as any)?.routing?.coding_model || '').trim()
  return !!cm && !!activeConv()?.ws && selectedModel.value === activeModel().model && cm !== selectedModel.value
})
const modelTitle = computed(() => {
  const r = runtime.value
  if (!r) {
    const cm = String((state.cfg as any)?.routing?.coding_model || '').trim()
    if (willRoute.value) return t('下一条将用 {model}；工作区会话会自动改用编码模型 {cm}（实际模型会在发送后显示在这里）', { model: selectedModel.value, cm })
    const lock = modelLocked.value && cm ? t(' · 已锁定（手动选过模型，不再自动改用编码模型）') : ''
    return t('当前模型：{model}{lock}', { model: selectedModel.value, lock })
  }
  const why = ROUTE_LABEL.value[r.reason] || (r.detail ? t('路由原因：{detail}', { detail: r.detail }) : t('本轮实际调用的模型'))
  const req = r.requested || live.value.requestedModel || selectedModel.value
  const chain = r.reason === 'failover' && r.model !== req
    ? t('你选的「{req}」不可用，工作区/上游自动切换：实际用的是「{provider} / {model}」', { req, provider: r.provider || t('备用运营商'), model: r.model })
    : t('本轮实际：{provider} / {model}\n{why}\n所选：{req}', { provider: r.provider || t('当前运营商'), model: r.model, why, req })
  return chain
})
const modelOpen = ref(false)
/** 模型胶囊：弹层贴着它向上展开（位置由 ModelPickPop 自己算） */
const modelBtn = ref<InstanceType<typeof UiButton> | null>(null)
/** 弹层锚点要真实 DOM：从按钮组件实例上取 el */
const modelAnchor = computed(() => modelBtn.value?.el ?? null)
/** 思考强度小弹层（Codex 式）：模型胶囊里的档位小标是独立入口，点开只有滑条 */
const thinkOpen = ref(false)
const thinkBadge = ref<HTMLElement | null>(null)
const thinkAnchor = computed(() => thinkBadge.value)
function toggleThink(e: Event) {
  e.stopPropagation()
  const opening = !thinkOpen.value
  modelOpen.value = false
  thinkOpen.value = opening
  if (opening) { closeToolPops('think'); setFocus('pop:think') }
}
/** 上下文圆环：弹层贴着它向上展开 */
const ctxBtn = ref<InstanceType<typeof UiIconButton> | null>(null)
const ctxAnchor = computed(() => ctxBtn.value?.el ?? null)
/** ＋ 菜单锚点：贴着整张输入卡展开，宽度与输入卡对齐（Codex 式） */
const cardEl = ref<HTMLElement | null>(null)
const cardAnchor = computed(() => cardEl.value)

/* ---------------- 空会话首屏（Codex 式）：输入卡极简（＋ / 模型 / 发送），
   权限、计划、上下文环、语音全部藏起来；入口功能收进输入卡下方的菜单 ---------------- */
const isEmpty = computed(() => !(activeConv()?.messages?.length) && !live.value.active)
/* 流式中的占位提示：明说 Enter 插队打断 / Ctrl+Enter 排队（队列在对话流右侧） */
const streamingPh = computed(() => {
  if (text.value.startsWith('!')) return t('Shell 模式：回车直接执行命令，不经过 AI')
  if (state.streaming) return isEmpty.value ? t('composer.ph.streaming.empty') : t('composer.ph.streaming')
  return isEmpty.value ? t('composer.ph.empty') : t('composer.ph.normal')
})

/** 入口菜单里「工作区」一项的说明文字 */
const wsEntryName = computed(() => {
  const c = activeConv()
  if (!c?.ws) return ''
  const found = state.workspaces.find((w) => w.id === c.ws)
  return found?.name || c.wsName || t('workspace.fallback')
})
function openWsEntry() {
  openWsSheet(true)
}


/* ---------------- 上下文用量 ---------------- */
/** 最近一次回答的服务端真实 token 口径；有它就用它，不再拿字符估算冒充真实用量 */
const lastUsage = computed(() => {
  const msgs = activeConv()?.messages || []
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === 'assistant' && msgs[i].usage) return msgs[i].usage!
  }
  return null
})
const ctxBreakdown = computed(() =>
  (live.value.active && live.value.ctxBreakdown ? live.value.ctxBreakdown : lastUsage.value?.breakdown || null))
const ctxUsed = computed(() => {
  const draft = text.value.trim()
  const conv = activeConv()
  const on = live.value.active
  // 本地兜底把工具输出/参数与思考链也计入（此前只算 m.content，几十次读文件后仍显示 97 tokens）
  const local = fullContextTokens(conv ? conv.messages : [], state.cfg.system_prompt || '', on ? live.value.reasoning || '' : '', on ? live.value.text || '' : '')
  // 窗口占用优先用最近一次请求的完整上下文 tokens（生成中由 context_usage 每轮实时推送，结束后用 last_prompt），
  // 多轮工具任务的累计计费 prompt 不当窗口大小；输入框草稿预估追加在末尾。
  const livePrompt = on ? Number(live.value.ctxPrompt || 0) : 0
  const server = livePrompt > 0 ? livePrompt : (lastUsage.value?.last_prompt || lastUsage.value?.prompt || 0)
  const base = server > 0 ? server : local
  return base + (draft ? estimateTokens(draft) : 0)
})
/** 上限只认三种可信来源：上游 /models、用户手填、模型名推断。都没有就是「未知」，
 *  不再用 128k 冒充——否则上游真实窗口 355k 时会显示「剩余 0」这种假进度。 */
const ctxMeta = computed(() => activeModelMeta())
const ctxLimit = computed(() => Number(ctxMeta.value.ctx) || 0)
const ctxKnown = computed(() => ctxLimit.value > 0)
const ctxOver = computed(() => ctxKnown.value && ctxUsed.value > ctxLimit.value)
/** 圆环进度：超出上限就是满环（红色）。原来超出时给 0，环上只剩一个圆点，
 *  看起来像「用量为 0」，跟旁边「已用 484k / 上限 128k / 剩余 0」完全对不上。 */
const ctxPct = computed(() => (ctxKnown.value ? Math.min(1, Math.max(0, ctxUsed.value / ctxLimit.value)) : 0))
const ctxLeft = computed(() => (ctxKnown.value ? Math.max(0, ctxLimit.value - ctxUsed.value) : 0))
const ctxSrcLabel = (k: string): string =>
  t(k === 'upstream' ? 'ctx.src.upstream' : k === 'manual' ? 'ctx.src.manual' : k === 'inferred' ? 'ctx.src.inferred' : 'ctx.src.unknown')
const ctxSource = computed(() => ctxMeta.value.ctx_source || (ctxKnown.value ? 'inferred' : 'unknown'))
const ctxTitle = computed(() => {
  const used = fmtTokens(ctxUsed.value)
  if (!ctxKnown.value) return t('ctx.tip.unknown', { used, src: ctxSrcLabel('unknown') })
  if (ctxOver.value) return t('ctx.tip.over', { used, limit: fmtCtx(ctxLimit.value), src: ctxSrcLabel(ctxSource.value) })
  const base = t('ctx.tip.base', { used, limit: fmtCtx(ctxLimit.value), src: ctxSrcLabel(ctxSource.value) || t('ctx.modelWindow') })
  const b = ctxBreakdown.value
  if (!b) return base + t('ctx.tip.est')
  return base + t('ctx.tip.parts', {
    sys: fmtTokens(b.system || 0),
    hist: fmtTokens(b.history || 0),
    tools: fmtTokens(b.tools || 0),
    cached: fmtTokens(b.cached || 0),
  })
})
/** 上下文占比堆叠条（Claude Code /context 同款）：系统 / 工具 / 历史 / 缓存各占多少 */
const ctxStack = computed(() => {
  const b = ctxBreakdown.value
  if (!b) return []
  const parts = [
    { k: 'system', n: t('ctx.legend.system'), v: Number(b.system || 0), c: '#c678dd' },
    { k: 'tools', n: t('ctx.legend.tools'), v: Number(b.tools || 0), c: '#e5c07b' },
    { k: 'history', n: t('ctx.legend.history'), v: Number(b.history || 0), c: '#61afef' },
    { k: 'cached', n: t('ctx.legend.cached'), v: Number(b.cached || 0), c: '#3ecf8e' },
  ]
  const total = parts.reduce((s, p) => s + p.v, 0) || 1
  return parts.map((p) => ({ ...p, pct: Math.round((p.v / total) * 100) })).filter((p) => p.v > 0)
})
const ctxOpen = ref(false)
/** 手动校准上下文窗口：导入的模型若 /models 不返回 context，只能由用户填真实值 */
const ctxEdit = ref('')
const ctxSaving = ref(false)
const ctxTarget = computed(() => {
  const model = state.nextModel?.model || activeModel().model || state.cfg.model || ''
  let provider = activeModel().provider
  if (!provider && model) provider = allProviders().find((p) => (p.models || []).includes(model))?.id || ''
  return { provider, model }
})
async function saveCtxLimit() {
  if (ctxSaving.value) return
  const raw = String(ctxEdit.value || '').replace(/[^\d]/g, '')
  const n = Number(raw)
  if (!n || n < 1000 || n > 20_000_000) { toast(t('上下文窗口请填 1000 ~ 20000000 之间的数字'), 2600); return }
  if (!ctxTarget.value.provider || !ctxTarget.value.model) { toast(t('没找到当前模型所属的运营商，先在设置里配置模型'), 3000); return }
  ctxSaving.value = true
  try {
    await saveModelMeta(ctxTarget.value.provider, ctxTarget.value.model, { ctx: n })
    toast(t('上下文窗口已保存'), 2000)
  } catch (e: any) {
    toast(String(e?.message || e || t('保存失败')), 2800)
  } finally {
    ctxSaving.value = false
  }
}
async function resetCtxLimit() {
  if (ctxSaving.value) return
  ctxSaving.value = true
  try {
    await saveModelMeta(ctxTarget.value.provider, ctxTarget.value.model, { ctx: null })
    ctxEdit.value = ''
    toast(t('已恢复自动识别'), 2000)
  } catch (e: any) {
    toast(String(e?.message || e || t('保存失败')), 2800)
  } finally {
    ctxSaving.value = false
  }
}

/* ---------------- 思考强度：只读标签（滑条本体在思考小弹层 ThinkSlider） ---------------- */
const thinkShow = computed(() => runtime.value?.thinking || activeModelMeta().thinking || 'auto')
/** 思考强度文案跟随界面语言（zh/en）；配色对齐 Codex：普通档蓝色系，只有「持续」(persistent) 是紫色 */
const thinkShowLabel = computed(() => t(`think.${thinkShow.value}`) || (THINK_INFO[thinkShow.value]?.label ? t(THINK_INFO[thinkShow.value]!.label) : t('自动')))
const thinkIsHigh = computed(() => thinkShow.value === 'high' || thinkShow.value === 'xhigh')
const thinkIsPersistent = computed(() => thinkShow.value === 'persistent')

/** 工具行弹层统一互斥：上下文/授权/模型三个入口共用这里，避免两个弹层叠加。 */
function closeToolPops(except?: 'ctx' | 'mode' | 'model' | 'think') {
  if (except !== 'ctx') ctxOpen.value = false
  if (except !== 'mode') modeOpen.value = false
  if (except !== 'model') modelOpen.value = false
  if (except !== 'think') thinkOpen.value = false
}
function toggleCtx() {
  const opening = !ctxOpen.value
  ctxOpen.value = opening
  if (opening) {
    ctxEdit.value = ctxKnown.value ? String(ctxLimit.value) : ''
    closeToolPops('ctx')
    setFocus('pop:ctx')
    if (ctxSource.value !== 'manual' && ctxSource.value !== 'upstream' && ctxTarget.value.provider) {
      void refreshProvider(ctxTarget.value.provider, true)
    }
  }
}
function toggleModel() {
  const opening = !modelOpen.value
  thinkOpen.value = false
  modelOpen.value = opening
  if (opening) { closeToolPops('model'); setFocus('pop:model') }
}
function openModelPop() {
  thinkOpen.value = false
  closeToolPops('model')
  modelOpen.value = true
  setFocus('pop:model')
}
watch([() => ui.modelSheet, () => ui.settings], ([modelOpenNow, settingsOpenNow]) => {
  if (modelOpenNow || settingsOpenNow) {
    modelOpen.value = false
    thinkOpen.value = false
    plusOpen.value = false
  }
})

/* ---------------- ＋ 菜单（Codex 式贴卡下拉）：从输入卡下方展开的连接块 ---------------- */
const plusOpen = ref(false)
function togglePlus() {
  plusOpen.value = !plusOpen.value
}
function plusPickImages() {
  plusOpen.value = false
  pickImages(false)
}
function plusPickFiles() {
  plusOpen.value = false
  pickFiles()
}
function plusKb() {
  plusOpen.value = false
  openKbSheet()
}
function plusImageGen() {
  state.imageGen = !state.imageGen
  if (state.imageGen) {
    state.toolsMode = false
    localStorage.setItem('aivoice.tools', '0')
  }
  toast(state.imageGen ? t('下一条消息将直接生图') : t('已退出生图'))
  plusOpen.value = false
}
function plusWs() {
  plusOpen.value = false
  openWsEntry()
}
function plusPlan() {
  plusOpen.value = false
  togglePlanMode()
}

/* ---------------- 草稿：切换会话不丢 ---------------- */
function saveDraft() {
  if (!state.activeId) return
  const txt = text.value
  const imgs = state.pendingImages.slice()
  const fls = state.pendingFiles.slice()
  if (!txt && !imgs.length && !fls.length) delete state.drafts[state.activeId]
  else state.drafts[state.activeId] = { text: txt, images: imgs, files: fls }
}
function loadDraft() {
  const d = state.activeId ? state.drafts[state.activeId] : undefined
  text.value = d?.text || ''
  state.pendingImages = d?.images ? [...d.images] : []
  state.pendingFiles = d?.files ? [...d.files] : []
  nextTick(autoResize)
}
watch(
  () => state.activeId,
  (id, prev) => {
    if (prev) {
      const txt = text.value
      const imgs = state.pendingImages.slice()
      const fls = state.pendingFiles.slice()
      if (!txt && !imgs.length && !fls.length) delete state.drafts[prev]
      else state.drafts[prev] = { text: txt, images: imgs, files: fls }
    }
    loadDraft()
    void id
  },
)
watch([text, () => state.pendingImages.length, () => state.pendingFiles.length], () => saveDraft())

/* 插件中心「引用到对话 / 问一问」：引用标识出现即聚焦输入框；预填文本填进输入框 */
watch(
  () => state.pendingSkill,
  (v) => {
    if (v) nextTick(() => ta.value?.focus())
  },
)
watch(
  () => state.prefill?.seq,
  (n) => {
    const p = state.prefill
    if (n && p) {
      text.value = p.text + (text.value ? ' ' : '')
      // 队列「编辑」放回输入框时可能带图片/附件
      if (p.images?.length) state.pendingImages = [...p.images]
      if (p.files?.length) state.pendingFiles = [...p.files]
      nextTick(() => { autoResize(); ta.value?.focus() })
    }
  },
)

/* ---------------- 输入框自适应高度 ---------------- */
function autoResize() {
  const el = ta.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = Math.min(220, el.scrollHeight) + 'px'
}
watch(text, () => nextTick(autoResize))

/* ---------------- 发送 / 停止 / 排队 ---------------- */
/* 提示历史（Claude Code ↑↓ / Ctrl+R）：模块级单例，跨对话共享，最多 200 条 */
const LS_PHIST = 'aivoice.promptHistory'
function loadHist(): string[] {
  try { const a = JSON.parse(localStorage.getItem(LS_PHIST) || '[]'); return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : [] } catch { return [] }
}
const promptHistory = ref<string[]>(loadHist())
const histIdx = ref(-1) // -1 = 正在写新提示，不在历史里
const histDraft = ref('') // 进入历史前的草稿，按 ↓ 回到草稿不丢
const histSearchOpen = ref(false)
const histQuery = ref('')
function pushHistory(t: string) {
  if (!t.trim()) return
  const h = promptHistory.value.filter((x) => x !== t)
  h.push(t)
  if (h.length > 200) h.splice(0, h.length - 200)
  promptHistory.value = h
  localStorage.setItem(LS_PHIST, JSON.stringify(h))
}
function histGo(d: number) {
  const h = promptHistory.value
  if (!h.length) return
  if (histIdx.value < 0) { histDraft.value = text.value; histIdx.value = h.length }
  histIdx.value = Math.max(0, Math.min(h.length, histIdx.value + d))
  text.value = histIdx.value >= h.length ? histDraft.value : h[histIdx.value]
  nextTick(() => { autoResize(); const el = ta.value; el?.setSelectionRange(text.value.length, text.value.length) })
}
const histMatches = computed(() => {
  const q = histQuery.value.trim().toLowerCase()
  const h = promptHistory.value.slice().reverse()
  return q ? h.filter((x) => x.toLowerCase().includes(q)).slice(0, 30) : h.slice(0, 30)
})

function doSend() {
  const txt = text.value.trim()
  const images = state.pendingImages.slice()
  const files = state.pendingFiles.slice()
  // Shell 模式：! 前缀直接执行命令（Kimi Code 同款），输出作为一条命令消息展示，不经过模型
  if (txt.startsWith('!') && !images.length && !files.length) {
    const command = txt.slice(1).trim()
    if (!command) return
    const cid = activeConv()?.id || ''
    const wsId = String(activeConv()?.ws || '')
    text.value = ''
    pushHistory(txt)
    if (!wsId) { toast(t('Shell 模式需要先绑定工作区')); return }
    void runShell(command, wsId, cid).then((r) => {
      const conv = state.convs.find((c) => c.id === cid)
      if (!conv) return
      conv.messages.push({
        role: 'user', content: `!${command}`, ts: Date.now(),
        activity: [{ kind: '命令', label: '已执行命令', ok: r.ok, cmd: command, out: r.output.slice(0, 4000), exit: r.exit ?? undefined, ts: Date.now() }],
      })
      saveStore(true)
    })
    return
  }
  if (!txt && !images.length && !files.length) return
  pushHistory(txt)
  histIdx.value = -1
  histSearchOpen.value = false
  uiSound('send')
  text.value = ''
  state.pendingImages = []
  state.pendingFiles = []
  if (state.activeId) delete state.drafts[state.activeId]
  nextTick(autoResize)
  if (state.streaming) {
    // 流式中：排队不覆盖，当前回答一结束自动发出；队列本身有提示，不再弹 toast
    sendQueue.push({ text: txt, images, files, convId: activeConv()?.id })
    return
  }
  sendMessage(txt, { images, files })
  // 用户说「验收一下 / 看看效果」且绑了工作区：让右视图自动出一份带图验收报告进产物页
  if (/验收一下|验收一下效果|出个验收报告|看看效果验收/.test(txt) && activeConv()?.ws) {
    setTimeout(() => window.dispatchEvent(new CustomEvent('aivoice-verify-ask', { detail: { convId: activeConv()?.id } })), 1200)
  }
}
/* 插队打断（Enter）：停掉当前回答（已生成的部分作为中断消息留在历史里，上下文不丢），
   这条挪到队首——回答一收尾队列自动把它发出，立刻先答最新的。 */
function stealSend() {
  const txt = text.value.trim()
  const images = state.pendingImages.slice()
  const files = state.pendingFiles.slice()
  if (!txt && !images.length && !files.length) return
  pushHistory(txt)
  histIdx.value = -1
  histSearchOpen.value = false
  uiSound('send')
  text.value = ''
  state.pendingImages = []
  state.pendingFiles = []
  if (state.activeId) delete state.drafts[state.activeId]
  nextTick(autoResize)
  if (!state.streaming) {
    sendMessage(txt, { images, files })
    return
  }
  sendQueue.unshift({ text: txt, images, files, convId: activeConv()?.id })
  stop()
  toast(t('已插队：打断当前回答，马上先答这条'))
}
/* ---------------- 任务清单：输入栏上方的紧凑进度胶囊 ---------------- */
type TaskItem = { text: string; done: boolean }
/** 「当前进度」是任务关键项：流式中显示实时清单，结束后保留最后一轮，随任务一直在。 */
const lastTodo = computed<TaskItem[] | null>(() => {
  const c = activeConv()
  if (!c) return null
  for (let i = c.messages.length - 1; i >= 0; i--) {
    const td = c.messages[i].todo
    if (td?.length) return td
  }
  return null
})
const taskTodo = computed<TaskItem[] | null>(() => {
  // 只显示当前对话自己的任务清单：别的对话在跑时不串台
  if (state.streaming) return live.value.todo?.length ? live.value.todo : null
  return lastTodo.value
})
const taskDone = computed(() => (taskTodo.value || []).filter((t) => t.done).length)
const taskAllDone = computed(() => !!taskTodo.value && taskDone.value === taskTodo.value.length)
/** 计划胶囊的可见性：计划是阶段性的——批准后在回合执行期间显示，回合结束即退场。
 *  （当前进度 / 后台 Bash 是任务关键项，结束后保留；计划不同，做完这个阶段就该消失。） */
const activePlan = computed(() => {
  const p = state.plan
  const c = activeConv()
  if (!(p && p.approved && c && p.conv_id === c.id)) return null
  const lv = liveFor(p.conv_id)
  // 没有 live 记录（刚批准、AI 还没开始）或仍在执行 → 显示；回合已结束 → 退场
  return !lv || !!lv.active ? p : null
})
const planVisible = computed(() => !!activePlan.value)
/** 当前对话有已批准、还在执行的计划：进度胶囊降级为「执行明细」，主进度看计划条 */
const planActive = computed(() => {
  return planVisible.value
})
/* 胶囊浮层互斥：文件变更 / 计划 / 后台 Bash / 当前进度 / Agent 同一时刻只开一个，
   点开一个就把其余收起（像 Kimi Code 的状态条）。 */
const planOpen = ref(false)
function closePills(except: 'plan' | 'bash' | 'task' | 'agent') {
  if (except !== 'plan') planOpen.value = false
  if (except !== 'bash') bashOpen.value = false
  if (except !== 'task') taskOpen.value = false
  if (except !== 'agent') agentOpen.value = false
}
function togglePlan() { planOpen.value = !planOpen.value; if (planOpen.value) { closePills('plan'); setFocus('pill:plan') } }

/** 状态条是否显示：显示时输入卡抹平上圆角，与状态条合成一张卡 */
const hasStrip = computed(() =>
  !!((taskTodo.value && taskTodo.value.length) || bashActs.value.length || myAgents.value.length || planVisible.value),
)

const taskOpen = ref(false)
/* 不自动展开：清单到达时只亮出胶囊（tips），点开看详情由用户决定。
   只在清单消失时收起，避免弹层空挂着 */
watch(
  () => taskTodo.value?.length || 0,
  (n) => {
    if (n === 0) taskOpen.value = false
  },
)
watch(taskAllDone, (done) => {
  if (!done) return
  setTimeout(() => {
    if (taskAllDone.value) taskOpen.value = false
  }, 1100)
})
function toggleTask() {
  taskOpen.value = !taskOpen.value
  if (taskOpen.value) { closePills('task'); setFocus('pill:task') }
}

/* ---------------- 后台 Bash：Kimi Code 式芯片 + 命令列表面板 ---------------- */
type BashAct = { label: string; ok: boolean }
/** 「后台 Bash」是任务关键项：流式中显示实时命令，结束后保留最后一轮，随任务一直在。 */
const lastBash = computed<BashAct[]>(() => {
  const c = activeConv()
  if (!c) return []
  for (let i = c.messages.length - 1; i >= 0; i--) {
    const acts = (c.messages[i].activity || []).filter((a) => a.kind === '命令')
    if (acts.length) return acts.map((a) => ({ label: localizeToolLabel(a.label), ok: a.ok }))
  }
  return []
})
const bashActs = computed<BashAct[]>(() => {
  // 流式命令列表只属于发起它的那个对话，切走不串台
  if (state.streaming) return live.value.activity.filter((a) => a.kind === '命令').map((a) => ({ label: localizeToolLabel(a.label), ok: a.ok }))
  return lastBash.value
})
/** Kimi Code 式后台任务：/api/tasks 里当前会话仍在运行的后台命令，
 *  正文先出后芯片仍亮「运行中」并列出实时任务，点开可进右视图终端看输出。 */
const activeBtasks = computed(() => {
  const list = ((ui as any).btasks || []) as { id: string; cmd: string; done: boolean; exit: number | null; ts: number; conv_id: string }[]
  const cid = activeConv()?.id || ''
  return list.filter((b) => !b.done && (!cid || !b.conv_id || b.conv_id === cid))
})
const bashRunning = computed(() => live.value.bashRunning || activeBtasks.value.length > 0)
function fmtBtaskSecs(bt: { ts: number }): string {
  const s = Math.max(0, Math.round(Date.now() / 1000 - bt.ts / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`
}
const bashOpen = ref(false)
watch(
  () => bashActs.value.length + activeBtasks.value.length,
  (n) => {
    if (n === 0) bashOpen.value = false
  },
)
/** 两级交互：点胶囊向上弹列表 → 点列表里具体一项才打开右视图终端面板 */
function toggleBash() {
  bashOpen.value = !bashOpen.value
  if (bashOpen.value) { closePills('bash'); setFocus('pill:bash') }
}
function openBashPanel() {
  bashOpen.value = false
  setPanelTab('terminal')
}

/* ---------------- 多 Agent：Kimi Code 式胶囊，显示几个后台在干活、各自处理什么 ---------------- */
const agentRows = ref<AgentRow[]>([])
const agentOpen = ref(false)
/** 两级交互：点胶囊向上弹列表 → 点具体子代理才在右视图开「子代理」面板看详情 */
function openAgentPanel(a: AgentRow) {
  agentOpen.value = false
  window.dispatchEvent(new CustomEvent('aivoice-agent', { detail: { id: a.id } }))
}
/** 胶囊只显示正在干活的 Agent，结束即退场；归档历史在右侧「子代理」面板看。
 *  （之前还留最近 3 分钟结束的，导致胶囊堆着不消失。） */
const myAgents = computed<AgentRow[]>(() => {
  const cid = activeConv()?.id || ''
  if (!cid) return []
  return agentRows.value.filter((a) => a.conv_id === cid && a.status === 'running')
})
const agentRunning = computed(() => myAgents.value.filter((a) => a.status === 'running').length)
function agentRole(a: AgentRow): string {
  const map: Record<string, string> = { coder: t('实现'), explore: t('摸清'), plan: t('规划'), review: t('审阅') }
  return map[a.role] || a.role
}
function agentStatus(a: AgentRow): string {
  if (a.status === 'running') return t('处理中')
  if (a.status === 'done' || a.status === 'complete') return t('完成')
  if (a.status === 'error' || a.status === 'failed') return t('失败')
  if (a.status === 'stopped') return t('已停')
  return a.status
}
async function pollAgents() {
  agentRows.value = await loadAgents()
}
let agentTimer: ReturnType<typeof setInterval> | undefined
/** 右视图截图批注送回会话：图 + 文字走 sendQueue（流式中排队、不打断正在干活的 agent） */
function onAnnotation(e: Event) {
  const d = (e as CustomEvent).detail
  if (!d?.text) return
  const images = d.image ? [String(d.image)] : []
  if (state.streaming) {
    sendQueue.push({ text: String(d.text), images, convId: d.convId || activeConv()?.id })
    toast(t('批注已排队，当前回答结束就送进去'))
  } else {
    state.pendingImages = images
    text.value = String(d.text)
    nextTick(() => { autoResize(); ta.value?.focus() })
    toast(t('批注已放进输入框，点发送或按 Enter'))
  }
}
/** 用户说「验收一下」：让右视图出带图验收报告（归档进产物页） */
function onVerifyAsk(e: Event) {
  const d = (e as CustomEvent).detail || {}
  window.dispatchEvent(new CustomEvent('aivoice-verify', { detail: { convId: d.convId || activeConv()?.id || '' } }))
}
onMounted(() => {
  void pollAgents()
  agentTimer = setInterval(() => void pollAgents(), 5000)
  window.addEventListener('aivoice-annotation', onAnnotation)
  window.addEventListener('aivoice-verify-ask', onVerifyAsk)
  // Kimi 式技能 slash 激活：已启用技能注册成 /技能名，选中即挂到 pendingSkill 注入全文。
  void loadSkills().then((list) => {
    skillSlashCmds.value = (list || []).filter((s) => s.enabled !== false && s.name).map((s) => ({
      id: 'skill:' + s.name,
      label: '/' + s.name,
      hint: t('用技能「{name}」处理本条消息', { name: s.name }),
      run: () => { state.pendingSkill = { name: s.name, desc: s.desc || '' }; toast(t('已引用技能「{name}」，输入需求即可', { name: s.name })) },
    }))
  }).catch(() => { /* 技能加载失败不影响静态命令 */ })
})
onUnmounted(() => {
  if (agentTimer) clearInterval(agentTimer)
  window.removeEventListener('aivoice-annotation', onAnnotation)
  window.removeEventListener('aivoice-verify-ask', onVerifyAsk)
})
function toggleAgents() {
  agentOpen.value = !agentOpen.value
  if (agentOpen.value) { closePills('agent'); setFocus('pill:agent') }
}
async function retryAgent(id: string) {
  try {
    const r = await retryAgentApi(id)
    if (!r.ok) toast(r.error || t('重试失败'))
    else { toast(t('已重新派发子任务')); void pollAgents() }
  } catch (e: any) {
    toast(e?.message || t('重试失败'))
  }
}

function stop() {
  // 断本地连接 + 通知服务端取消任务：原来只 abort fetch，服务端还在继续烧 token
  cancelChat(null, activeConv()?.id || null)
  state.abort?.abort()
  stopSpeaking()
}
function onSendClick() {
  // 发送按钮在流式中显示为「停止」：点击=打断；键盘：Enter=插队打断先答新的，Ctrl+Enter=排队
  if (state.streaming) stop()
  else doSend()
}
/* ---------------- 输入框内 / 斜杠命令（Codex / Gemini 同款） ----------------
 * 只在「行首或空白后」触发，避免和 Windows 路径 C:\foo 冲突。
 * 命令不离开输入框：↑↓ 选、Tab 补全、Enter 执行；Esc 收起。 */
type SlashCmd = { id: string; label: string; hint: string; run: () => void }
const slashOpen = ref(false)
const doctorSheet = ref<InstanceType<typeof DoctorSheet> | null>(null)
const btwSheet = ref<InstanceType<typeof BtwSheet> | null>(null)
const statusSheet = ref<InstanceType<typeof SessionStatusSheet> | null>(null)
// Ctrl-G 外部编辑器（Web 端降级为放大编辑层）：全屏 textarea 编辑后回填输入框
const editorOpen = ref(false)
const editorText = ref('')
function openEditor() {
  editorText.value = String(text.value || '')
  editorOpen.value = true
  nextTick(() => document.getElementById('cpBigEditor')?.focus())
}
function closeEditor(save: boolean) {
  if (save) { text.value = editorText.value; nextTick(autoResize) }
  editorOpen.value = false
}
const slashQuery = ref('')
const slashSel = ref(0)
const slashFrom = ref(0) // '/' 在 textarea 里的位置，执行后要把它连同命令一起删掉

/** /status 会话状态面板的数据（复用本组件已有的准确计算） */
const permRaw = computed(() => String((state.cfg as any)?.perm_mode || 'auto'))
const statusProps = computed(() => ({
  model: selectedModel.value,
  think: thinkShowLabel.value,
  perm: t(`mode.${permRaw.value}`) || permRaw.value,
  plan: String((state.cfg as any)?.perm_mode || '') === 'plan' ? t('开') : t('关'),
  ctxUsed: ctxUsed.value,
  ctxText: ctxKnown.value ? `${fmtTokens(ctxUsed.value)} / ${fmtCtx(ctxLimit.value)} (${Math.min(100, Math.round(ctxUsed.value / ctxLimit.value * 100))}%)` : `${fmtTokens(ctxUsed.value)} / ${t('未知')}`,
  ctxPct: ctxKnown.value ? Math.min(100, Math.round(ctxUsed.value / ctxLimit.value * 100)) : 0,
  convId: state.activeId || activeConv()?.id || '—',
}))
function slashTheme() {
  const light = theme.mode === 'light' || (theme.mode === 'system' && matchMedia('(prefers-color-scheme: light)').matches)
  setTheme(light ? 'dark' : 'light')
  toast(t('主题已切换'))
}

const slashCmds = computed<SlashCmd[]>(() => [
  { id: 'plan', label: '/plan', hint: t('开关计划模式：只读探索，先出方案再执行'), run: () => { void togglePlanMode() } },
  { id: 'agent', label: '/agent', hint: t('切回默认权限：自动改文件跑常规命令，危险操作问你'), run: () => { void setPerm('auto') } },
  { id: 'normal', label: '/normal', hint: t('同 /agent：切回默认权限'), run: () => { void setPerm('auto') } },
  { id: 'fast', label: '/fast', hint: t('极速思考：下一条减少思考快速出结果（不改权限）'), run: () => { state.runMode = 'fast'; toast(t('已切到极速思考（下一条生效，权限不变）')) } },
  { id: 'status', label: '/status', hint: t('查看会话状态：模型 / 思考 / 权限 / 上下文 / 会话ID'), run: () => statusSheet.value?.show() },
  { id: 'compact', label: '/compact', hint: t('压缩当前会话上下文'), run: () => window.dispatchEvent(new CustomEvent('aivoice-compact')) },
  { id: 'export-md', label: '/export-md', hint: t('导出当前会话为 Markdown 文件'), run: () => {
    const conv = activeConv()
    if (!conv) return
    void exportConversationMd(conv).then((md) => {
      if (!md) { toast(t('导出失败')); return }
      const a = document.createElement('a')
      a.href = URL.createObjectURL(new Blob([md], { type: 'text/markdown;charset=utf-8' }))
      a.download = `${String(conv.title || '会话').replace(/[\\/:*?"<>|]/g, '_')}.md`
      a.click()
      URL.revokeObjectURL(a.href)
      toast(t('已导出 Markdown'))
    })
  } },
  { id: 'undo', label: '/undo', hint: t('撤销最近一条提示词及其回答（不回滚代码）'), run: () => {
    if (state.streaming) { toast(t('请先停止当前回答再撤销')); return }
    const cid = activeConv()?.id || ''
    toast(undoLastPrompt(cid) ? t('已撤销最近一条提示词') : t('没有可撤销的提示词'))
  } },
  { id: 'review', label: '/review', hint: t('打开改动审阅面板'), run: () => setPanelTab('code') },
  { id: 'agents', label: '/agents', hint: t('打开子代理面板（含模型分配）'), run: () => setPanelTab('agents') },
  { id: 'verify', label: '/verify', hint: t('出带截图的验收报告'), run: () => window.dispatchEvent(new CustomEvent('aivoice-verify-ask', { detail: {} })) },
  { id: 'inbox', label: '/inbox', hint: t('看待审批与后台任务'), run: () => window.dispatchEvent(new CustomEvent('aivoice-inbox')) },
  { id: 'model', label: '/model', hint: t('切换模型'), run: () => { openModelPop() } },
  { id: 'perm', label: '/perm', hint: t('展开权限选择器（默认权限 / 只读询问 / 完全访问）'), run: () => { toggleMode() } },
  { id: 'clear', label: '/clear', hint: t('清空当前输入'), run: () => { text.value = '' } },
  { id: 'btw', label: '/btw', hint: t('旁问：问完就走，不写进对话、不占上下文'), run: () => btwSheet.value?.show() },
  // —— Kimi / Codex 式快捷命令 ——
  { id: 'cost', label: '/cost', hint: t('查看费用与用量'), run: () => openInbox('cost') },
  { id: 'skills', label: '/skills', hint: t('打开技能与插件中心'), run: () => openSkills() },
  { id: 'mcp', label: '/mcp', hint: t('打开 MCP 扩展设置'), run: () => openSettings(false, 'mcp') },
  { id: 'theme', label: '/theme', hint: t('切换深色 / 浅色主题'), run: slashTheme },
  {
    id: 'doctor', label: '/doctor', hint: t('环境自检：配置 / Key / 工具链 / MCP'),
    run: () => doctorSheet.value?.run(),
  },
  {
    id: 'export', label: '/export', hint: t('把当前对话导出为 Markdown'),
    run: () => {
      const c = activeConv()
      if (!c) return
      const lines = [`# ${c.title || t('对话')}`, '', `> ${t('导出时间：{time}', { time: new Date().toLocaleString() })}`, '']
      for (const m of c.messages || []) {
        const who = m.role === 'user' ? '## ' + t('我') : '## AI'
        lines.push(who, '', String(m.content || ''), '', '---', '')
      }
      const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${(c.title || t('对话')).replace(/[\\/:*?"<>|]/g, '_').slice(0, 40)}.md`
      a.click()
      URL.revokeObjectURL(url)
      toast(t('对话已导出为 Markdown'))
    },
  },
  {
    id: 'init', label: '/init', hint: t('扫描工程生成 AGENTS.md 项目约定'),
    run: () => {
      const ws = activeConv()?.ws
      if (!ws) { toast(t('先绑定工作区，/init 才能扫描工程')); return }
      void (async () => {
        toast(t('正在扫描工程…'))
        const preview = await initGuide(ws)
        if (!preview.ok) { toast(preview.error || t('生成失败')); return }
        if (preview.exists) {
          openCodeViewer(ws, 'AGENTS.md')
          toast(t('AGENTS.md 已存在，直接打开预览（未覆盖）'))
          return
        }
        const written = await initGuide(ws, true)
        if (written.ok && written.written) {
          openCodeViewer(ws, 'AGENTS.md')
          toast(t('已生成 AGENTS.md，可在代码阅读器里编辑'))
        } else toast(written.error || t('写入失败'))
      })()
    },
  },
])
/* Kimi 式技能 slash 激活：把已安装技能注册成 /技能名，敲名字即引用并注入技能全文。
   技能列表异步加载，加载完成前不影响静态命令；只收 enabled 的技能。 */
const skillSlashCmds = ref<SlashCmd[]>([])
const slashMatches = computed(() => {
  const q = slashQuery.value.trim().toLowerCase()
  const all = [...slashCmds.value, ...skillSlashCmds.value]
  return q ? all.filter((c) => c.id.includes(q) || c.label.toLowerCase().includes(q)) : all
})

/* @ 文件/目录引用（Claude Code 同款）：@ 后跟路径片段弹出文件树 */
const atOpen = ref(false)
const atQuery = ref('')
const atFrom = ref(0)
const atPick = ref<InstanceType<typeof AtFilePick> | null>(null)
function onTextInput() {
  autoResize()
  const el = ta.value
  if (!el) return
  const before = text.value.slice(0, el.selectionStart)
  // @ 优先于 /（@ 路径里可能含 /）
  const at = /(^|\s)@([^\s]*)$/.exec(before)
  if (at) {
    atFrom.value = el.selectionStart - at[2].length - 1
    atQuery.value = at[2]
    atOpen.value = true
    slashOpen.value = false
    return
  }
  atOpen.value = false
  const m = /(^|\s)\/([^\s/]*)$/.exec(before)
  if (m) {
    slashFrom.value = el.selectionStart - m[2].length - 1
    slashQuery.value = m[2]
    slashSel.value = 0
    slashOpen.value = true
  } else {
    slashOpen.value = false
  }
}
function chooseAt(path: string) {
  const el = ta.value
  if (!el) return
  const pos = el.selectionStart
  const insert = '@' + path + ' '
  text.value = text.value.slice(0, atFrom.value) + insert + text.value.slice(pos)
  atOpen.value = false
  nextTick(() => { const p = atFrom.value + insert.length; el.setSelectionRange(p, p); el.focus(); autoResize() })
}
function slashMove(d: number) {
  const n = slashMatches.value.length
  if (!n) return
  slashSel.value = (slashSel.value + d + n) % n
}
function removeSlashToken() {
  const el = ta.value
  if (!el) return
  const pos = el.selectionStart
  text.value = text.value.slice(0, slashFrom.value) + text.value.slice(pos)
  slashOpen.value = false
  nextTick(() => { el.setSelectionRange(slashFrom.value, slashFrom.value); autoResize() })
}
function slashRun() {
  const cmd = slashMatches.value[slashSel.value]
  if (!cmd) { slashOpen.value = false; return }
  removeSlashToken()
  cmd.run()
  ta.value?.focus()
}
function slashComplete() {
  const cmd = slashMatches.value[slashSel.value]
  if (!cmd) return
  const el = ta.value
  if (!el) return
  const pos = el.selectionStart
  text.value = text.value.slice(0, slashFrom.value) + cmd.label + ' ' + text.value.slice(pos)
  slashOpen.value = false
  nextTick(() => { const p = slashFrom.value + cmd.label.length + 1; el.setSelectionRange(p, p); autoResize() })
}
function onEnter(e: KeyboardEvent) {
  if (atOpen.value) {
    if (atPick.value?.onKey(e)) return
  }
  // Ctrl+R：反搜提示历史（覆盖浏览器刷新）
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') {
    e.preventDefault()
    histSearchOpen.value = !histSearchOpen.value
    histQuery.value = ''
    return
  }
  if (histSearchOpen.value) {
    if (e.key === 'Escape') { e.preventDefault(); histSearchOpen.value = false; return }
    if (e.key === 'Enter' && histMatches.value.length) { e.preventDefault(); text.value = histMatches.value[0]; histSearchOpen.value = false; nextTick(() => { autoResize(); ta.value?.focus() }); return }
  }
  // 提示历史：菜单未开、且处于历史浏览中或输入框为空
  if (!slashOpen.value && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && (histIdx.value >= 0 || !text.value)) {
    e.preventDefault()
    histGo(e.key === 'ArrowUp' ? -1 : 1)
    return
  }
  if (slashOpen.value) {
    if (e.key === 'ArrowDown') { e.preventDefault(); slashMove(1); return }
    if (e.key === 'ArrowUp') { e.preventDefault(); slashMove(-1); return }
    if (e.key === 'Tab' && !e.isComposing) { e.preventDefault(); slashComplete(); return }
    if (e.key === 'Escape') { e.preventDefault(); slashOpen.value = false; return }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); slashRun(); return }
  }
  // Ctrl-G：打开放大编辑层（Kimi Code 外部编辑器在 Web 端的等价形态）
  if (e.key.toLowerCase() === 'g' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
    e.preventDefault(); openEditor(); return
  }
  // Ctrl-J / Alt+Enter：插入换行（Kimi Code 多行输入快捷键）
  if ((e.key.toLowerCase() === 'j' && (e.ctrlKey || e.metaKey)) || (e.key === 'Enter' && e.altKey)) {
    e.preventDefault()
    const el = ta.value
    const pos = el?.selectionStart ?? text.value.length
    const end = el?.selectionEnd ?? pos
    text.value = text.value.slice(0, pos) + '\n' + text.value.slice(end)
    nextTick(() => { el?.focus(); el?.setSelectionRange(pos + 1, pos + 1); autoResize() })
    return
  }
  // Ctrl/Cmd+S：把输入内容立即注入当前轮（不打断、不排队），模型下一轮马上看到
  if (e.key.toLowerCase() === 's' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
    e.preventDefault()
    const injectText = String(text.value || '').trim()
    if (!injectText) return
    if (state.streaming && state.activeTask) {
      void injectChatMessage(state.activeTask, injectText).then((ok) => {
        toast(ok ? t('已注入当前回答，模型稍后就会看到') : t('注入失败，请改用排队'))
        if (ok) text.value = ''
      })
    } else {
      doSend()
    }
    return
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    // 流式中：Enter = 插队打断（先答这条）；Ctrl/Cmd+Enter = 排队（答完当前自动发）
    if (state.streaming && (e.ctrlKey || e.metaKey)) doSend()
    else if (state.streaming) stealSend()
    else doSend()
  }
}
function removeImage(i: number) {
  state.pendingImages.splice(i, 1)
}
function removeFile(i: number) {
  state.pendingFiles.splice(i, 1)
}

/* ---------------- Ctrl+V 粘贴 / 拖拽图片和文档进输入框 ---------------- */
function onPaste(e: ClipboardEvent) {
  const cd = e.clipboardData
  if (!cd) return
  const imgs: File[] = []
  const docs: File[] = []
  // 图片走图片管线（截图 PrintScreen 在剪贴板里是 image/png 的 File）；
  // 文档按扩展名识别（从资源管理器复制的文件 MIME 常为空）
  for (const item of Array.from(cd.items || [])) {
    if (item.kind !== 'file') continue
    const f = item.getAsFile()
    if (!f) continue
    if (f.type.startsWith('image/')) imgs.push(f)
    else if (isDocFile(f)) docs.push(f)
  }
  if (!imgs.length && !docs.length) return // 纯文本粘贴交给 textarea 自己处理
  e.preventDefault()
  if (imgs.length) void addImageFiles(imgs)
  if (docs.length) void addFiles(docs)
}
const dragOver = ref(false)
function onDragOver(e: DragEvent) {
  if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return
  e.preventDefault()
  dragOver.value = true
}
function onDragLeave(e: DragEvent) {
  // 只有真正离开卡片才收起高亮，移过子元素不闪
  if ((e.currentTarget as HTMLElement)?.contains(e.relatedTarget as Node)) return
  dragOver.value = false
}
function onDrop(e: DragEvent) {
  dragOver.value = false
  const all = Array.from(e.dataTransfer?.files || [])
  const imgs = all.filter((f) => f.type.startsWith('image/'))
  const docs = all.filter((f) => !f.type.startsWith('image/'))
  if (!all.length) return
  e.preventDefault() // 阻止浏览器直接打开/下载拖进来的文件
  if (imgs.length) void addImageFiles(imgs)
  if (docs.length) void addFiles(docs)
}
function onMic() {
  openVoice()
  startVoiceTurn()
}

/* ---------------- 工具行状态 ---------------- */

/* Codex 式权限：只留 3 档（默认 / 逐次询问 / 完全访问）；计划模式是独立开关，不混进权限菜单。
   旧配置里的 acceptEdits 归并显示为「默认权限」。用函数取：标签随界面语言实时切换。 */
type PermModeOpt = { v: string; n: string; short: string; d: string }
function getPermModes(): PermModeOpt[] {
  return [
    { v: 'auto', n: t('mode.auto'), short: t('mode.auto'), d: t('自动改工作区文件、跑常规命令；危险或碰密钥的命令先问你') },
    { v: 'default', n: t('mode.default'), short: t('mode.default'), d: t('每次写文件、每条命令都先弹卡问你') },
    { v: 'bypass', n: t('mode.bypass'), short: t('mode.bypass'), d: t('写文件、跑命令都不再弹确认卡（仍限工作区范围内）') },
  ]
}
const planModeOn = computed(() => String((state.cfg as any)?.perm_mode || '') === 'plan')
const curMode = computed<PermModeOpt>(() => {
  const m = String((state.cfg as any)?.perm_mode || 'auto')
  const modes = getPermModes()
  if (m === 'plan' || m === 'acceptEdits') return modes[0]!
  return modes.find((x) => x.v === m) || modes[0]!
})
let savedPermBeforePlan = 'auto'
const modeSwitching = ref(false)
async function setPerm(v: string, silent = false) {
  if (modeSwitching.value) return
  const next = getPermModes().find((x) => x.v === v)
  if (!next) return
  if (!planModeOn.value && next.v === curMode.value.v) return
  // 乐观更新：点击瞬间就改 UI（curMode / planModeOn 都读 cfg.perm_mode），零等待；
  // 后端回包失败再回滚到原值——和思考档位滑条同一套手感。
  const prev = String((state.cfg as any)?.perm_mode || 'auto')
  ;(state.cfg as any).perm_mode = next.v
  modeSwitching.value = true
  const ok = await setPermMode(next.v)
  modeSwitching.value = false
  if (ok) {
    if (!silent) toast(next.n + '：' + next.d)
    uiSound('send')
  } else {
    ;(state.cfg as any).perm_mode = prev
    toast(t('切换失败'))
  }
}
async function togglePlanMode(force?: boolean) {
  const on = force ?? !planModeOn.value
  if (on) {
    const cur = String((state.cfg as any)?.perm_mode || 'auto')
    savedPermBeforePlan = cur === 'bypass' || cur === 'default' ? cur : 'auto'
    await setPerm('plan', true)
    toast(t('已进入计划模式：先出方案，你批准后才动手'))
  } else {
    await setPerm(savedPermBeforePlan, true)
    toast(t('已退出计划模式，恢复「{mode}」', { mode: getPermModes().find((x) => x.v === savedPermBeforePlan)?.n || t('mode.auto') }))
  }
}
/** Shift+Tab：默认权限 ↔ 完全访问 一步切换；在计划模式时按一下回到默认权限 */
async function cycleMode() {
  if (modeSwitching.value) return
  if (planModeOn.value) { await setPerm('auto'); return }
  await setPerm(curMode.value.v === 'bypass' ? 'auto' : 'bypass')
}
const modeOpen = ref(false)
const modePill = ref<InstanceType<typeof UiButton> | null>(null)
const modeAnchor = computed(() => modePill.value?.el ?? null)
function toggleMode() {
  const opening = !modeOpen.value
  closeToolPops('mode')
  modeOpen.value = opening
  if (opening) setFocus('pop:mode')
}
async function pickMode(v: string) {
  modeOpen.value = false
  await setPerm(v)
}
/** Shift+Tab：全局接管（输入框和普通 Tab 都让位），循环权限模式 */
function onShiftTab(e: KeyboardEvent): boolean {
  if (e.key !== 'Tab' || !e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return false
  e.preventDefault()
  void cycleMode()
  return true
}
onMounted(() => window.addEventListener('keydown', onShiftTab, true))
onUnmounted(() => window.removeEventListener('keydown', onShiftTab, true))

/* 授权模式由顶部的 mode-chip 独占，工作区级权限不再单独暴露（见 PERM_MODES 注释）。
   工作区名也不在输入卡里显示——顶部面包屑已经有了。 */

function closePops() {
  closeToolPops()
}

/* 上下文弹层点外面就收起：开着时挂 document 捕获监听，点弹层/圆环以外的地方关掉 */
let ctxDocHandler: ((e: Event) => void) | null = null
watch(ctxOpen, (v) => {
  if (v && !ctxDocHandler) {
    ctxDocHandler = (e: Event) => {
      const el = e.target as HTMLElement | null
      if (!el?.closest('.ui-pop') && !el?.closest('.cp-ctxring')) closePops()
    }
    document.addEventListener('pointerdown', ctxDocHandler, true)
  } else if (!v && ctxDocHandler) {
    document.removeEventListener('pointerdown', ctxDocHandler, true)
    ctxDocHandler = null
  }
})
onUnmounted(() => {
  if (ctxDocHandler) document.removeEventListener('pointerdown', ctxDocHandler, true)
})

/* ---------------- 状态条胶囊溢出折叠：窄窗口放不下的收进「更多」 ---------------- */
const stripRow = ref<HTMLElement | null>(null)
/** 被折叠的胶囊 key 集合（按固定顺序：changes/plan/agent/bash/task） */
const collapsed = ref<Set<string>>(new Set())
const moreOpen = ref(false)
let stripRO: ResizeObserver | undefined
/** 自适应：按可用宽度能摆几个摆几个，放不下的按 key 收进「更多」。
 *  先临时取消折叠量到每个胶囊的自然宽度，再决定从哪一个起折叠。 */
function measureStrip() {
  const row = stripRow.value
  if (!row) return
  const wasCollapsed = collapsed.value.size > 0
  // 直接改 DOM 显示所有胶囊再量：collapsed.value 是异步渲染，改了响应式值不会立即更新 DOM，
  // 若依赖它去量宽度会量到上一次折叠态的宽度，导致少折叠、内容溢出被遮挡。
  const hidden = Array.from(row.querySelectorAll<HTMLElement>('.strip-item.collapsed'))
  // 必须显式设值覆盖 .strip-item.collapsed{display:none} 的 CSS 规则
  hidden.forEach((e) => { e.style.display = 'flex' })
  const items = Array.from(row.querySelectorAll<HTMLElement>('.strip-item[data-key]')) as HTMLElement[]
  if (!items.length) { hidden.forEach((e) => { e.style.display = 'none' }); return }
  const gap = 7
  const moreW = 73 // 「更多 N」按钮实测宽度
  // 可用宽度取父容器（.task-wrap），它随窗口/右面板变化；.strip-row 自身会被内容撑开不可靠
  const avail = (row.parentElement as HTMLElement)?.clientWidth || row.clientWidth
  let used = 0
  const next = new Set<string>()
  for (let i = 0; i < items.length; i++) {
    const w = items[i].offsetWidth + (i ? gap : 0)
    // 若放下这一项后，剩下的还需要「更多」按钮的空间 → 从这一项起折叠
    const restNeedsMore = i < items.length - 1
    if (used + w > avail - (restNeedsMore ? moreW + gap : 0)) {
      for (let j = i; j < items.length; j++) {
        const k = items[j].dataset.key
        if (k) next.add(k)
      }
      break
    }
    used += w
  }
  hidden.forEach((e) => { e.style.display = 'none' })
  collapsed.value = next
  if (!next.size && wasCollapsed) moreOpen.value = false
}
/** 折叠区里的项，顺序与 DOM 中 .strip-item 一致 */
const moreItems = computed(() => {
  const all: { key: string; label: string; run: () => void }[] = []
  // 文件变更胶囊（ChangesStrip）已按用户要求移除，不再纳入折叠菜单
  if (planVisible.value) all.push({ key: 'plan', label: t('pill.plan'), run: togglePlan })
  if (myAgents.value.length) all.push({ key: 'agent', label: `${t('pill.agent')} ${myAgents.value.length}`, run: toggleAgents })
  if (bashActs.value.length) all.push({ key: 'bash', label: `${t('pill.bash')} ${bashActs.value.length}`, run: toggleBash })
  if (taskTodo.value?.length) all.push({ key: 'task', label: `${t('pill.progress')} ${taskDone.value}/${taskTodo.value.length}`, run: toggleTask })
  return all.filter((it) => collapsed.value.has(it.key))
})
function runMore(it: { run: () => void }) { it.run(); moreOpen.value = false }
onMounted(() => {
  nextTick(measureStrip)
  if (typeof ResizeObserver !== 'undefined' && stripRow.value) {
    stripRO = new ResizeObserver(() => {
      // 布局稳定后的下一帧再量：回调触发时父容器宽度可能还是旧值
      requestAnimationFrame(() => measureStrip())
    })
    // 观察父容器（宽度随窗口/面板变化），而不是会被内容撑开的 strip-row
    stripRO.observe(stripRow.value.parentElement || stripRow.value)
  }
  // 点胶囊栏以外任意处 → 收起所有展开的浮层（规划/后台 Bash/任务清单/子代理），
  // 和 Kimi Code 的状态条交互一致：浮层是临时态，失焦即收
  document.addEventListener('pointerdown', onStripOutsidePointer)
  document.addEventListener('pointerdown', onPlusOutsidePointer)
})
const onPlusOutsidePointer = (e: PointerEvent) => {
  if (!plusOpen.value) return
  const el = e.target as HTMLElement | null
  // 菜单浮层 Teleport 到 body：点菜单项时目标不在 #composer 内，别误关导致 click 丢失
  if (el?.closest?.('#composer') || el?.closest?.('.ui-pop')) return
  plusOpen.value = false
}
const onStripOutsidePointer = (e: PointerEvent) => {
  const el = e.target as HTMLElement | null
  if (el?.closest?.('.task-strip')) return
  if (planOpen.value || bashOpen.value || taskOpen.value || agentOpen.value) closePills('' as 'plan')
}
onUnmounted(() => {
  stripRO?.disconnect()
  window.removeEventListener('resize', onStripResize)
  if (stripPoll) window.clearInterval(stripPoll)
  document.removeEventListener('pointerdown', onStripOutsidePointer)
  document.removeEventListener('pointerdown', onPlusOutsidePointer)
})
/** 窗口变化兜底：主视图宽度变化经 ResizeObserver 未必及时，resize 后再量一次 */
function onStripResize() {
  requestAnimationFrame(() => measureStrip())
}
window.addEventListener('resize', onStripResize)
/** 定时巡检兜底：某些容器宽度变化不触发 resize/RO（如右面板开合、CDP 改视口），
 *  发现胶囊行内容溢出就重测折叠，保证「能摆几个摆几个」永不出现遮挡。 */
let stripPoll: number | undefined
function pollStrip() {
  const row = stripRow.value
  if (row && hasStrip.value && row.scrollWidth > row.clientWidth + 1) measureStrip()
}
stripPoll = window.setInterval(pollStrip, 400)
watch(
  () => [
    myAgents.value.length,
    bashActs.value.length,
    taskTodo.value?.length || 0,
    planVisible.value,
    // 计数变化（如 Bash 7→10）会改变胶囊宽度但不改数量，一并触发重测
    bashActs.value.length + ':' + (taskTodo.value?.filter((t) => t.done).length || 0),
  ],
  () => nextTick(measureStrip),
)

/* 统一互斥：焦点被全局浮层（确认卡/方案卡/设置/命令面板…）占用时，收起输入栏所有胶囊与弹层。
 * 焦点是本层打开时经 setFocus 登记的（pill:/pop: 前缀），此时不动本地状态，避免自我关闭。
 * 这样确认卡/方案卡到达（focus=confirm/choice）会自动收起可能开着的状态条胶囊。 */
watch(
  () => ui.focus,
  (key) => {
    if (key.startsWith('pill:') || key.startsWith('pop:')) return
    closePills('' as 'plan')
    closeToolPops()
    plusOpen.value = false
  },
)
</script>

<template>
  <footer id="composer">
    <button
      type="button"
      id="jumpLatest"
      :class="{ show: ui.jumpLatest }"
      :aria-label="t('act.backLatest')"
      :aria-hidden="!ui.jumpLatest"
      :tabindex="ui.jumpLatest ? 0 : -1"
      @click="scrollToBottom(true, true)"
    >
      <Icon name="arrow-up" :size="14" />
      <span>{{ t('act.backLatest') }}</span>
    </button>

    <!-- 文件变更 + 任务清单 + 后台 Bash + 计划进度：输入栏上方的状态条（参考 Kimi Code 的进度胶囊） -->
    <div v-if="hasStrip" class="task-strip">
      <div class="task-wrap">
        <div class="strip-row" ref="stripRow">
          <!-- 文件变更追踪条已按用户要求移除：改动仍在右面板「代码」里可见，这里不再放 Changed 胶囊 -->
          <!-- 计划进度丸：批准后收进芯片排，和后台 Bash 同位置；点开向上冒浮层，与其他胶囊互斥 -->
          <div v-if="activePlan" class="pill-wrap strip-item" data-key="plan" :class="{ collapsed: collapsed.has('plan') }">
            <PlanCard
              :plan="activePlan"
              :expanded="planOpen"
              @toggle="togglePlan"
              @done="state.plan = null"
              @approved="state.plan && (state.plan.approved = true)"
            />
          </div>
          <!-- 多 Agent 芯片：几个后台在干活，各自处理什么 -->
          <!-- 后台 Agent 芯片：点胶囊向上弹列表 → 点具体子代理在右视图「子代理」面板看详情 -->
          <div v-if="myAgents.length" class="pill-wrap agent-wrap strip-item" data-key="agent" :class="{ collapsed: collapsed.has('agent') }">
            <button
              class="task-pill agent"
              :class="{ running: agentRunning > 0 }"
              :aria-expanded="agentOpen"
              :title="t('pill.agentTip')"
              @click="toggleAgents"
            >
              <span class="tp-check agent-ico">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="3"/><circle cx="5" cy="17" r="2.5"/><circle cx="19" cy="17" r="2.5"/><path d="M9.5 10.5L6.8 15M14.5 10.5l2.7 4.5"/></svg>
              </span>
              <span class="tp-label">{{ t('pill.agent') }}</span>
              <span v-if="agentRunning > 0" class="agent-run"><i class="pulse"></i>{{ t('pill.agentRunning', { n: String(agentRunning) }) }}</span>
              <span v-else class="tp-count">{{ myAgents.length }}</span>
              <svg class="tp-chev" :class="{ open: agentOpen }" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
            </button>
            <Transition name="task">
              <div v-if="agentOpen" class="task-list agent-list">
                <div
                  v-for="a in myAgents"
                  :key="a.id"
                  class="task-row ag-item"
                  :class="{
                    'is-running': a.status === 'running',
                    'is-error': a.status === 'error' || a.status === 'failed',
                    'is-done': a.status !== 'running' && a.status !== 'error' && a.status !== 'failed',
                  }"
                  role="button"
                  tabindex="0"
                  :title="t('pill.agentItemTip', { task: a.task })"
                  @click="openAgentPanel(a)"
                  @keydown.enter="openAgentPanel(a)"
                >
                  <span class="tr-mark ag-mark">
                    <i v-if="a.status === 'running'" class="ag-pulse"></i>
                    <svg v-else-if="a.status === 'error' || a.status === 'failed'" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
                    <svg v-else width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>
                  </span>
                  <span class="tr-text ag-text">
                    <span class="ag-role">{{ agentRole(a) }}</span>{{ a.task }}
                  </span>
                  <span class="ag-status">{{ agentStatus(a) }}<template v-if="a.secs"> · {{ Number(a.secs).toFixed(0) }}s</template></span>
                  <button v-if="a.status === 'error' || a.status === 'done'" class="ag-retry" :title="t('重试子任务')" @click.stop="retryAgent(a.id)">↻</button>
                </div>
              </div>
            </Transition>
          </div>
          <!-- 后台 Bash 芯片：命令执行期间亮「运行中」脉冲（含转后台后仍在跑的任务） -->
          <div v-if="bashActs.length || activeBtasks.length" class="pill-wrap bash-wrap strip-item" data-key="bash" :class="{ collapsed: collapsed.has('bash') }">
            <button
              class="task-pill bash"
              :class="{ running: bashRunning }"
              :aria-expanded="bashOpen"
              :title="t('pill.bashTip')"
              @click="toggleBash"
            >
              <span class="tp-check bash-ico">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 9l4 4-4 4" /><path d="M11 15h6" /><rect x="2" y="4" width="20" height="16" rx="3" /></svg>
              </span>
              <span class="tp-label">{{ t('pill.bash') }}</span>
              <span v-if="bashRunning" class="bash-run bash-run-dot" :title="t('pill.running')"><i class="pulse"></i></span>
              <svg class="tp-chev" :class="{ open: bashOpen }" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
            </button>
            <Transition name="task">
              <div v-if="bashOpen" class="task-list bash-list">
                <div
                  v-for="bt in activeBtasks"
                  :key="'bt-' + bt.id"
                  class="task-row current"
                  role="button"
                  tabindex="0"
                  :title="bt.cmd"
                  @click="openBashPanel"
                  @keydown.enter="openBashPanel"
                >
                  <span class="tr-mark"><i></i></span>
                  <span class="tr-text mono">{{ bt.cmd }}</span>
                  <span class="tr-secs">{{ fmtBtaskSecs(bt) }}</span>
                  <svg class="tr-go" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
                </div>
                <div
                  v-for="(b, i) in bashActs"
                  :key="i"
                  class="task-row done"
                  role="button"
                  tabindex="0"
                  :title="t('pill.bashItemTip', { label: b.label })"
                  @click="openBashPanel"
                  @keydown.enter="openBashPanel"
                >
                  <span class="tr-mark">
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
                  </span>
                  <span class="tr-text mono">{{ b.label }}</span>
                  <svg class="tr-go" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
                </div>
              </div>
            </Transition>
          </div>
          <!-- 任务进度胶囊：Kimi Code 式「当前进度 n/m」，面板向上展开不盖输入框。
               与计划条的分工：计划条（PlanCard）是主进度（步骤级）；有激活计划时这里降级为
               「执行明细」（动作级 todo），样式压暗，两个共存但不打架 -->
          <div v-if="taskTodo && taskTodo.length" class="pill-wrap strip-item" data-key="task" :class="{ collapsed: collapsed.has('task') }">
            <button
              class="task-pill"
              :class="{ done: taskAllDone, detail: planActive && !taskAllDone, progress: !planActive && !taskAllDone }"
              :aria-expanded="taskOpen"
              @click="toggleTask"
            >
              <span class="tp-check">
                <svg v-if="taskAllDone" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
                <svg v-else width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14" /></svg>
              </span>
              <span class="tp-label">{{ taskAllDone ? t('pill.done') : planActive ? t('pill.detail') : t('pill.progress') }}</span>
              <span class="tp-count">{{ taskDone }}/{{ taskTodo.length }}</span>
              <svg class="tp-chev" :class="{ open: taskOpen }" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
            </button>
            <Transition name="task">
              <div v-if="taskOpen" class="task-list">
                <div v-for="(td, i) in taskTodo" :key="i" class="task-row" :class="{ done: td.done, current: !td.done && i === taskDone }">
                  <span class="tr-mark">
                    <svg v-if="td.done" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
                    <i v-else></i>
                  </span>
                  <span class="tr-text">{{ td.text }}</span>
                </div>
              </div>
            </Transition>
          </div>
          <!-- 窄窗口：放不下的胶囊收进「更多」 -->
          <div v-if="moreItems.length" class="strip-item strip-more-wrap">
            <button class="strip-more" :class="{ open: moreOpen }" :aria-expanded="moreOpen" @click="moreOpen = !moreOpen">
              <span>{{ t('pill.more', { n: String(moreItems.length) }) }}</span>
              <Icon name="chevron-down" :size="11" class="chev" />
            </button>
            <Transition name="task">
              <div v-if="moreOpen" class="more-menu">
                <button v-for="it in moreItems" :key="it.key" class="more-row" @click="runMore(it)">
                  <span>{{ it.label }}</span>
                  <Icon name="chevron-down" :size="11" />
                </button>
              </div>
            </Transition>
          </div>
        </div>
      </div>
    </div>

    <!-- AI 的方案选择卡：贴着输入窗上方弹出，服务端挂起等用户拍板 -->
    <ChoiceCard />

    <!-- 写入 / 命令确认条（Kimi Code 式）：贴着输入框正上方，文件名 + 绿+ 红- + Allow/Reject -->
    <ConfirmCard />

    <!-- 计划模式独立状态条（Codex 式：与权限菜单分离，一眼看清当前只读） -->
    <div v-if="planModeOn" class="plan-banner">
      <Icon name="layers" :size="13" />
      <span>{{ t('计划模式 · 只读探索并提交方案，你批准前不会修改文件') }}</span>
      <button class="pb-exit" @click="togglePlanMode(false)">{{ t('退出计划') }}</button>
    </div>

    <!-- 选项骨架屏（X 式）：模型正在生成方案选项，先出框架 -->
    <div v-if="live.choicePrep && !state.pendingChoice" class="choice-skel" aria-hidden="true">
      <div class="chsk-head"><i class="chsk-ico"></i><i class="chsk-q"></i></div>
      <i class="chsk-opt"></i>
      <i class="chsk-opt"></i>
      <i class="chsk-opt short"></i>
    </div>

    <div
      ref="cardEl"
      class="cp-card"
      :class="{ empty: isEmpty, dragover: dragOver, joined: isEmpty && !plusOpen, 'ai-streaming': state.streaming }"
      :data-drop-tip="t('松开即可添加附件（图片或文档）')"
      @pointerdown="closePops"
      @dragover="onDragOver"
      @dragleave="onDragLeave"
      @drop="onDrop"
    >
      <PixelBuddy :streaming="state.streaming" :text="text" :variant="starPetVariant" :tone="starPetTone" />
      <i class="cp-ai-glow" aria-hidden="true"></i>
      <i class="cp-ai-line" aria-hidden="true"></i>
      <!-- 附件条 -->
      <div v-if="state.pendingImages.length" class="cp-attach">
        <div v-for="(src, i) in state.pendingImages" :key="i" class="cp-thumb">
          <img :src="src" alt="" />
          <button :aria-label="t('移除')" @click.stop="removeImage(i)"><Icon name="close" :size="12" /></button>
        </div>
      </div>
      <div v-if="state.pendingFiles.length" class="cp-attach">
        <span v-for="(f, i) in state.pendingFiles" :key="f.name + i" class="cp-filechip">
          <span class="fb" :style="{ color: fileBadge(f.name).c, background: `color-mix(in srgb, ${fileBadge(f.name).c} 18%, transparent)` }">{{ fileBadge(f.name).t }}</span>
          <span class="n">{{ f.name }}</span>
          <span class="c">{{ t('{n} 字{trunc}', { n: String(f.chars), trunc: f.truncated ? t('（截断）') : '' }) }}</span>
          <button :aria-label="t('移除')" @click.stop="removeFile(i)"><Icon name="close" :size="12" /></button>
        </span>
      </div>
      <div v-if="state.pendingSkill" class="cp-attach">
        <span class="cp-filechip refchip" :class="{ plugin: state.pendingSkill.kind === 'plugin' }">
          <span class="rf-ico">{{ state.pendingSkill.icon || (state.pendingSkill.kind === 'plugin' ? '🧩' : '📘') }}</span>
          <span class="rf-label">{{ state.pendingSkill.kind === 'plugin' ? t('插件') : t('技能') }}</span>
          <span class="n">{{ state.pendingSkill.name }}</span>
          <button :aria-label="t('移除引用')" @click.stop="state.pendingSkill = null"><Icon name="close" :size="12" /></button>
        </span>
      </div>

      <!-- IDE 编辑器光标/选区上下文 chip -->
      <div v-if="editorCtx.enabled && editorCtx.path" class="cp-attach">
        <span class="cp-filechip refchip" :title="t('附带当前编辑器光标/选区给 AI，点右侧 × 移除')">
          <span class="rf-ico">⌘</span>
          <span class="n">{{ editorCtx.path.split('/').pop() || editorCtx.path }}{{ editorCtx.startLine ? ` · L${editorCtx.startLine}${editorCtx.endLine !== editorCtx.startLine ? '–' + editorCtx.endLine : ''}` : ` · L${editorCtx.cursorLine}` }}</span>
          <button :aria-label="t('移除')" @click.stop="editorCtx.enabled = false"><Icon name="close" :size="12" /></button>
        </span>
      </div>
      <div v-else-if="!editorCtx.enabled && editorCtx.path" class="cp-attach">
        <span class="cp-filechip refchip offchip" :title="t('点击重新附带编辑器选区给 AI')" @click.stop="editorCtx.enabled = true">
          <span class="n">{{ t('编辑器上下文') }}: {{ editorCtx.path.split('/').pop() }}</span>
        </span>
      </div>

      <!-- 输入框 -->
      <textarea
        ref="ta"
        id="cpInput"
        class="cp-input"
        v-model="text"
        rows="1"
        :placeholder="streamingPh"
        autocomplete="off"
        autocorrect="off"
        autocapitalize="off"
        spellcheck="false"
        @input="onTextInput"
        @keydown="onEnter"
        @paste="onPaste"
      ></textarea>

      <!-- Ctrl+R 提示历史反搜 -->
      <Transition name="task">
        <div v-if="histSearchOpen" class="hist-search" @mousedown.prevent>
          <div class="hist-in">
            <Icon name="search" :size="14" />
            <input v-model="histQuery" type="text" :placeholder="t('搜索用过的提示…')" autocomplete="off" spellcheck="false" />
            <kbd>Enter</kbd><kbd>Esc</kbd>
          </div>
          <div class="hist-list">
            <button v-for="(h, i) in histMatches" :key="i" class="hist-row" :class="{ sel: i === 0 }" @click="text = h; histSearchOpen = false; nextTick(() => { autoResize(); ta?.focus() })">
              <span>{{ h }}</span>
            </button>
            <div v-if="!histMatches.length" class="hist-empty">{{ t('没有匹配的历史提示') }}</div>
          </div>
        </div>
      </Transition>

      <!-- @ 文件/目录引用选择器 -->
      <AtFilePick ref="atPick" :open="atOpen" :query="atQuery" @pick="chooseAt" @close="atOpen = false" />

      <!-- / 斜杠命令菜单：贴着输入卡上方，不离开输入框 -->
      <Transition name="task">
        <div v-if="slashOpen && slashMatches.length" class="slash-menu" role="listbox" :aria-label="t('斜杠命令')">
          <div class="slash-head">{{ t('命令') }} <kbd>↑↓</kbd> {{ t('选 ·') }} <kbd>Tab</kbd> {{ t('补全 ·') }} <kbd>Enter</kbd> {{ t('执行') }}</div>
          <button
            v-for="(c, i) in slashMatches"
            :key="c.id"
            class="slash-item"
            :class="{ sel: slashSel === i }"
            role="option"
            :aria-selected="slashSel === i"
            @mouseenter="slashSel = i"
            @mousedown.prevent="slashRun"
          >
            <span class="slash-cmd">{{ c.label }}</span>
            <span class="slash-hint">{{ c.hint }}</span>
          </button>
        </div>
      </Transition>

      <!-- 工具行（Gemini 式）：左 = ＋（附件/工具入口，永远最左）/ 运行模式 / 写入权限；右 = 上下文圆环 / 模型 / 语音 / 发送 -->
      <div class="cp-bar">
        <div class="cp-left">
          <UiIconButton
            class="cp-icon cp-plus"
            :label="t('act.composerAria')"
            :open="plusOpen"
            :style="{ '--ui-open-rot': '45deg' }"
            @click="togglePlus"
          >
            <Icon name="plus" :size="17" />
          </UiIconButton>
          <UiButton
            v-if="!isEmpty"
            ref="modePill"
            class="cp-chip mode-chip"
            :class="{ 'm-bypass': curMode.v === 'bypass' && !planModeOn, 'm-default': curMode.v === 'default' && !planModeOn }"
            :open="modeOpen"
            :disabled="modeSwitching"
            :tooltip="t('{name} · {desc}（Shift+Tab 切换）', { name: curMode.n, desc: curMode.d })"
            :style="{ '--ui-btn-h': '26px', '--ui-btn-px': '7px', '--ui-btn-fs': '12px' }"
            @pointerdown.stop
            @click.stop="toggleMode"
          >
            {{ curMode.short }}
            <template #trailing><Icon name="chevron-down" :size="11" class="chev" /></template>
          </UiButton>
        </div>

        <div class="cp-right">
          <UiIconButton
            v-if="!isEmpty"
            ref="ctxBtn"
            class="cp-ctxring"
            :class="{ warn: ctxPct >= 0.7 && ctxPct < 0.9, danger: ctxOver || ctxPct >= 0.9, unknown: !ctxKnown }"
            shape="circle"
            :label="ctxTitle"
            :active="ctxOpen"
            @pointerdown.stop
            @click.stop="toggleCtx"
          >
            <svg viewBox="0 0 24 24" width="22" height="22">
              <circle cx="12" cy="12" r="9" fill="none" stroke="rgba(var(--w-rgb),0.14)" stroke-width="2.6" />
              <circle
                cx="12" cy="12" r="9" fill="none"
                :stroke="ctxOver || ctxPct >= 0.9 ? '#e06c75' : ctxPct >= 0.7 ? '#e5c07b' : 'var(--accent)'"
                stroke-width="2.6" stroke-linecap="round"
                :stroke-dasharray="`${ctxPct * 56.5} 99`"
                transform="rotate(-90 12 12)"
              />
            </svg>
          </UiIconButton>
          <UiButton
            ref="modelBtn"
            class="cp-chip model"
            :class="{ routed: modelSwitched }"
            :open="modelOpen"
            :tooltip="modelTitle"
            @pointerdown.stop
            @click.stop="toggleModel"
          >
            <span class="cp-model-name">{{ modelName }}</span>
            <span v-if="modelSwitched" class="cp-runtime-tag">{{ t('实际') }}</span>
            <span
              ref="thinkBadge"
              class="cp-think-lv"
              :class="{ high: thinkIsHigh, persistent: thinkIsPersistent, on: thinkOpen }"
              role="button"
              :title="t('点击调整思考强度')"
              @click.stop="toggleThink"
            >{{ thinkShowLabel }}</span>
            <template #trailing><Icon name="chevron-down" :size="11" class="chev" /></template>
          </UiButton>
          <UiIconButton
            v-if="!isEmpty && !state.streaming && !text.trim() && !state.pendingImages.length && !state.pendingFiles.length"
            class="cp-icon"
            :label="t('语音输入（点击开始 / 再点结束）')"
            enter
            @click="onMic"
          >
            <Icon name="mic" :size="18" />
          </UiIconButton>
          <UiIconButton
            v-else
            shape="circle"
            :variant="state.streaming ? 'danger' : 'solid'"
            class="cp-send"
            :label="state.streaming ? t('停止生成') : t('发送  Enter')"
            enter
            @click="onSendClick"
          >
            <Icon :name="state.streaming ? 'stop' : 'arrow-up'" :size="16" />
          </UiIconButton>
        </div>
      </div>

      <!-- 上下文用量弹层（卡片内，向上） -->
      <UiPopover
        :open="ctxOpen"
        :anchor="ctxAnchor"
        align="end"
        :width="232"
        :style="{ '--ui-pop-pad': '11px 13px 10px' }"
        :label="t('上下文用量')"
        @close="ctxOpen = false"
      >
        <div class="cp-pop-title">{{ t('ctx.title') }}</div>
        <div class="cp-pop-row"><span>{{ t('ctx.used') }}</span><b>{{ fmtTokens(ctxUsed) }} tokens</b></div>
        <div class="cp-pop-row"><span>{{ t('ctx.limit') }}</span><b>{{ ctxKnown ? fmtCtx(ctxLimit) : t('ctx.unknown') }} <em class="cp-src">{{ ctxSrcLabel(ctxSource) }}</em></b></div>
        <div class="cp-pop-row"><span>{{ t('ctx.left') }}</span><b>{{ ctxKnown ? fmtTokens(ctxLeft) : '—' }}</b></div>
        <template v-if="ctxBreakdown">
          <div class="cp-pop-sep"></div>
          <div class="ctx-stack">
            <i v-for="p in ctxStack" :key="p.k" :style="{ width: Math.max(1, p.pct) + '%', background: p.c }" :title="`${p.n} ${fmtTokens(p.v)} · ${p.pct}%`"></i>
          </div>
          <div class="ctx-legend">
            <span v-for="p in ctxStack" :key="p.k"><i :style="{ background: p.c }"></i>{{ p.n }} {{ p.pct }}%</span>
          </div>
          <div class="cp-pop-row"><span>{{ t('ctx.systemTools') }}</span><b>{{ fmtTokens(ctxBreakdown.system || 0) }} / {{ fmtTokens(ctxBreakdown.tools || 0) }}</b></div>
          <div class="cp-pop-row"><span>{{ t('ctx.history') }}</span><b>{{ fmtTokens(ctxBreakdown.history || 0) }}</b></div>
          <div class="cp-pop-row"><span>{{ t('ctx.cached') }}</span><b>{{ fmtTokens(ctxBreakdown.cached || 0) }}</b></div>
        </template>
        <div class="cp-pop-sep"></div>
        <div class="cp-ctx-edit">
          <input v-model="ctxEdit" type="number" min="1000" step="1000" :placeholder="t('ctx.ph')" @keydown.enter.prevent="saveCtxLimit" />
          <button :disabled="ctxSaving" @click="saveCtxLimit">{{ t('ctx.save') }}</button>
          <button v-if="ctxSource === 'manual'" :disabled="ctxSaving" @click="resetCtxLimit">{{ t('ctx.resetAuto') }}</button>
        </div>
      </UiPopover>
    </div>

    <!-- 速度指标已并入底部 StatusBar，这里不再重复占一行 -->

    <!-- 工作区入口条：新对话/空输入时显示，底色比输入卡更深一档（Codex 式），不再贴合成一块 -->
    <div v-if="isEmpty && !plusOpen" class="cp-entries">
      <button class="entry" :title="activeConv()?.ws ? t('ws.connectedTip', { name: wsEntryName }) : t('ws.bindTip')" @click="openWsEntry">
        <span class="en-ico"><Icon name="folder" :size="14" /></span>
        <span class="en-main"><b>{{ activeConv()?.ws ? t('entry.wsConnected', { name: wsEntryName }) : t('entry.wsPick') }}</b></span>
      </button>
      <button class="entry" @click="openSkills()">
        <span class="en-ico"><Icon name="layers" :size="14" /></span>
        <span class="en-main"><b>{{ t('entry.plugins') }}</b></span>
      </button>
    </div>

    <!-- ＋ 菜单：贴整张输入卡展开、与输入卡等宽。对话中向上弹出（上拉），新对话向下（Codex 式下拉），留间距不黏连 -->
    <UiPopover
      :open="plusOpen"
      :anchor="cardAnchor"
      :placement="isEmpty ? 'bottom' : 'top'"
      align="start"
      width="anchor"
      :gap="8"
      :style="{ '--ui-pop-pad': '6px', '--ui-pop-radius': '16px' }"
      :label="t('工具菜单')"
      @close="plusOpen = false"
    >
      <div class="cp-plusmenu">
        <button class="entry" @click="plusPickFiles">
          <span class="en-ico"><Icon name="file" :size="14" /></span>
          <span class="en-main"><b>{{ t('plus.files') }}</b><small class="en-desc">{{ t('plus.files.desc') }}</small></span>
        </button>
        <button class="entry" @click="plusWs">
          <span class="en-ico"><Icon name="folder" :size="14" /></span>
          <span class="en-main"><b>{{ activeConv()?.ws ? t('entry.wsConnected', { name: wsEntryName }) : t('entry.ws') }}</b><small class="en-desc">{{ t('plus.ws.desc') }}</small></span>
        </button>
        <button class="entry" @click="plusPickImages">
          <span class="en-ico"><Icon name="image" :size="14" /></span>
          <span class="en-main"><b>{{ t('plus.images') }}</b><small class="en-desc">{{ t('plus.images.desc') }}</small></span>
        </button>
        <button class="entry" @click="plusKb">
          <span class="en-ico"><Icon name="command" :size="14" /></span>
          <span class="en-main"><b>{{ t('plus.kb') }}</b><small class="en-desc">{{ t('plus.kb.desc') }}</small></span>
        </button>
        <button class="entry" :class="{ on: state.imageGen }" @click="plusImageGen">
          <span class="en-ico"><Icon name="sparkle" :size="14" /></span>
          <span class="en-main"><b>{{ t('plus.imageGen') }}</b><small class="en-desc">{{ t('plus.imageGen.desc') }}</small></span>
          <span class="en-state">{{ state.imageGen ? t('state.on') : t('state.off') }}</span>
        </button>
        <button class="entry" :class="{ on: planModeOn }" @click="plusPlan">
          <span class="en-ico"><Icon name="layers" :size="14" /></span>
          <span class="en-main"><b>{{ t('entry.plan') }}</b><small class="en-desc">{{ t('plus.plan.desc') }}</small></span>
          <span v-if="planModeOn" class="en-check"><Icon name="check" :size="12" /></span>
        </button>
      </div>
    </UiPopover>


    <!-- 权限弹层（Codex 式）：3 个干净选项，无彩色方块图标 -->
    <UiPopover
      :open="modeOpen"
      :anchor="modeAnchor"
      align="start"
      :width="264"
      :style="{ '--ui-pop-pad': '4px' }"
      :label="t('权限模式')"
      @close="modeOpen = false"
    >
      <div class="mode-pop">
        <button
          v-for="m in getPermModes()"
          :key="m.v"
          class="mode-row"
          :class="[`rm-${m.v}`, { cur: curMode.v === m.v && !planModeOn }]"
          @click="pickMode(m.v)"
        >
          <span class="mr-txt">
            <b>{{ m.n }}</b>
          </span>
          <span v-if="curMode.v === m.v && !planModeOn" class="mr-check"><Icon name="check" :size="13" /></span>
        </button>
      </div>
    </UiPopover>

    <ModelPickPop :open="modelOpen" :anchor="modelAnchor" @close="modelOpen = false" />
    <!-- 思考强度小弹层（Codex 式）：只有滑条，贴档位小标展开 -->
    <UiPopover
      :open="thinkOpen"
      :anchor="thinkAnchor"
      align="end"
      :width="304"
      :max-height="180"
      placement="top"
      :scroll="false"
      label="思考强度"
      :style="{ '--ui-pop-radius': '14px', '--ui-pop-bg': 'var(--sheet)' }"
      @close="thinkOpen = false"
    >
      <div class="think-pop"><ThinkSlider /></div>
    </UiPopover>
    <DoctorSheet ref="doctorSheet" />
    <BtwSheet ref="btwSheet" />
    <div v-if="editorOpen" class="cp-editor-mask" @click.self="closeEditor(false)">
      <div class="cp-editor-box">
        <div class="cp-editor-head"><b>{{ t('放大编辑（Ctrl-G）') }}</b><button @click="closeEditor(true)">{{ t('完成') }}</button></div>
        <textarea id="cpBigEditor" v-model="editorText" class="cp-editor-area" spellcheck="false"></textarea>
        <div class="cp-editor-foot"><button @click="closeEditor(false)">{{ t('取消') }}</button><button @click="closeEditor(true)">{{ t('回填输入框') }}</button></div>
      </div>
    </div>
    <SessionStatusSheet
      ref="statusSheet"
      :model="statusProps.model"
      :think="statusProps.think"
      :perm="statusProps.perm"
      :plan="statusProps.plan"
      :ctx-used="statusProps.ctxUsed"
      :ctx-text="statusProps.ctxText"
      :ctx-pct="statusProps.ctxPct"
      :conv-id="statusProps.convId"
    />
  </footer>
</template>

<style scoped>
/* 后台 Bash 芯片：点胶囊向上弹列表 → 点具体命令在右视图终端看输出 */
.task-pill.bash {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 0 10px 0 8px;
  cursor: pointer;
}

/* 上下文圆环：hover 看 M 单位用量，点击弹明细 */
.cp-ctxring {
  --ui-btn-fg: var(--accent);
}
.cp-ctxring.warn {
  --ui-btn-fg: #e5c07b;
}
.cp-ctxring.danger {
  --ui-btn-fg: #e06c75;
}
.cp-ctxring.unknown {
  --ui-btn-fg: var(--txt-faint);
  opacity: 0.72;
}
.cp-ctxring svg {
  display: block;
}
/* 模型 pill 的思考强度小标：独立点击目标（点开思考小弹层，Codex 式），
   固定不缩，限宽时只省略模型名（图1 被裁掉的修复）。只有最高档用紫色，其余档位用次文字色 */
.cp-think-lv {
  flex: none;
  color: var(--txt-dim);
  font-weight: 500;
  cursor: pointer;
  border-radius: 5px;
  padding: 1px 4px;
  margin: 0 -2px;
}
.cp-think-lv:hover,
.cp-think-lv.on {
  background: rgba(var(--w-rgb), 0.1);
  color: var(--txt);
}
/* 配色对齐 Codex：高/超高 = 蓝色系；持续 = 紫色 */
.cp-think-lv.high {
  color: #7fb2ff;
  font-weight: 600;
}
.cp-think-lv.high:hover,
.cp-think-lv.high.on {
  color: #a8cbff;
  background: rgba(110, 160, 255, 0.12);
}
.cp-think-lv.persistent {
  color: #b18cff;
  font-weight: 600;
}
.cp-think-lv.persistent:hover,
.cp-think-lv.persistent.on {
  color: #c9aaff;
  background: rgba(177, 140, 255, 0.12);
}
/* 思考强度小弹层内衬：滑条自带 padding，这里只兜圆角裁切 */
.think-pop {
  padding: 2px 2px 4px;
}
.think-pop :deep(.ts-root) {
  border-top: 0;
  padding: 14px 16px 15px;
}

#composer {
  width: 100%;
  /* 容器查询基准：主视图（而非窗口）宽度，侧栏/右面板挤压时也能正确响应 */
  container-type: inline-size;
  /* --composer-w 提升到 .center（shell.css），让正文列 #messages 与输入卡共用同一宽度 */
}

/* ---------------- 选项骨架屏（X 式 shimmer） ---------------- */
.choice-skel {
  box-sizing: border-box;
  max-width: var(--composer-w);
  width: calc(100% - 8px);
  margin: 0 auto 8px;
  padding: 12px 13px 11px;
  border-radius: 14px;
  background: var(--surface);
  border: 1px solid var(--line);
}
.chsk-head {
  display: flex;
  align-items: center;
  gap: 9px;
  margin-bottom: 10px;
}
.chsk-ico {
  flex: none;
  width: 26px;
  height: 26px;
  border-radius: 8px;
  background: rgba(var(--w-rgb), 0.08);
}
.chsk-q {
  flex: 1;
  height: 13px;
  border-radius: 6px;
  background: rgba(var(--w-rgb), 0.08);
}
.chsk-opt {
  display: block;
  height: 34px;
  border-radius: 10px;
  margin: 7px 0;
  background: linear-gradient(90deg, rgba(var(--w-rgb), 0.06) 25%, rgba(var(--w-rgb), 0.14) 50%, rgba(var(--w-rgb), 0.06) 75%);
  background-size: 200% 100%;
  animation: chsk-shimmer 1.4s linear infinite;
}
.chsk-opt.short {
  width: 62%;
}
@keyframes chsk-shimmer {
  from { background-position: 200% 0; }
  to { background-position: -200% 0; }
}

/* ---------------- 空会话首屏 ---------------- */
.cp-card.empty {
  border-radius: 18px;
}
.cp-card.empty .cp-input {
  min-height: 48px;
  padding: 15px 16px 4px;
  font-size: 15px;
}
.cp-card.empty .cp-bar {
  padding: 6px 10px 9px 12px;
}
/* 建议行：输入卡下方，胶囊样式，低对比不抢焦点 */
/* 速度指标行：输入卡正下方，低调灰字；流式中小圆点呼吸 */
.cp-perf {
  max-width: var(--composer-w);
  margin: 6px auto 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  font-size: 11px;
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
  user-select: none;
}
.cp-perf-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--txt-faint);
  opacity: 0.5;
}
.cp-perf-dot.live {
  background: var(--accent);
  opacity: 1;
  animation: cpPerfPulse 1.2s ease-in-out infinite;
}
@keyframes cpPerfPulse {
  50% {
    opacity: 0.3;
  }
}
/* 输入卡下方的工作区入口条（Codex 式）：紧贴输入卡下沿、底色比输入卡更深一档。
   上沿收平与输入卡连成一块，下沿保留圆角；宽度略内缩，露出输入卡两侧边缘。 */
.cp-entries {
  position: relative;
  z-index: 1;
  max-width: calc(var(--composer-w) - 24px);
  width: calc(100% - 24px);
  /* 向上延伸填充输入卡下圆角的空隙，让两块贴合无缝；padding-top 补回视觉内距 */
  margin: -20px auto 0;
  padding: 29px 8px 9px;
  border-radius: 0 0 16px 16px;
  background:
    linear-gradient(180deg, rgba(0, 0, 0, 0) 0%, rgba(0, 0, 0, 0.06) 100%),
    var(--surface-bar);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
  animation: suggIn 0.25s var(--ease) both;
}
@keyframes suggIn {
  from {
    opacity: 0;
    transform: translateY(5px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.entry {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 10px;
  border: none;
  border-radius: 10px;
  background: transparent;
  text-align: left;
  cursor: pointer;
  transition: background 0.14s;
}
.entry:hover {
  background: rgba(var(--w-rgb), 0.05);
}
.en-ico {
  display: inline-flex;
  color: var(--txt-dim);
  transition: color 0.14s;
}
.entry:hover .en-ico {
  color: var(--txt);
}
.en-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.en-main b {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--txt);
  white-space: nowrap;
  transition: color 0.14s;
}
.entry:hover .en-main b {
  color: var(--txt);
}
.entry.on .en-main b {
  color: var(--txt);
}
/* Codex 式：加粗主标题 + 灰色副标题拼在一行，各条长度不同、整体贴合 */
.en-desc {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  font-weight: 400;
  color: var(--txt-faint);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.en-check {
  flex: none;
  color: var(--accent);
}
/* Codex 质感输入卡：主体色 + 极淡顶亮底暗渐变 + 顶边 1px 高光 + 柔和外阴影。
   用 --w-rgb 自适应深浅主题；渐变仅 ±2~3 灰阶，避免"明显渐变"的廉价感。 */
.cp-card {
  position: relative;
  z-index: 2;
  max-width: var(--composer-w);
  margin: 0;
  background:
    linear-gradient(180deg, rgba(var(--w-rgb), 0.022) 0%, rgba(var(--w-rgb), 0) 46%),
    var(--surface);
  border: 1px solid rgba(var(--w-rgb), 0.05);
  border-top-color: rgba(var(--w-rgb), 0.09);
  border-radius: 28px;
  box-shadow:
    inset 0 1px 0 rgba(var(--w-rgb), 0.035),
    0 1px 2px rgba(0, 0, 0, 0.16);
  transition: border-color 0.15s, box-shadow 0.2s;
}
/* 工作区入口条贴合时仍保留输入卡四角圆润（与上方两角一致），不再收平下角 */
.cp-card:focus-within {
  border-color: rgba(var(--w-rgb), 0.14);
}

/* Gemini 式输入框顶部光效（柔和低饱和版）：冷蓝→淡紫细线慢速漂移 + 宽模糊柔雾微呼吸，不刺眼 */
.cp-ai-line {
  position: absolute;
  left: 26px;
  right: 26px;
  top: -1px;
  height: 2px;
  border-radius: 999px;
  pointer-events: none;
  z-index: 3;
  background: linear-gradient(90deg, #5b8def 0%, #7d86f2 34%, #a57ee6 68%, #5b8def 100%);
  background-size: 260% 100%;
  background-position: 0% 50%;
  -webkit-mask-image: linear-gradient(90deg, transparent 0, #000 14%, #000 86%, transparent 100%);
  mask-image: linear-gradient(90deg, transparent 0, #000 14%, #000 86%, transparent 100%);
  opacity: 0;
  transition: opacity 0.35s ease;
}
.cp-ai-glow {
  position: absolute;
  left: 12%;
  right: 12%;
  top: -8px;
  height: 34px;
  border-radius: 999px;
  pointer-events: none;
  z-index: -1;
  background: linear-gradient(90deg, rgba(91, 141, 239, 0.55), rgba(125, 134, 242, 0.52), rgba(165, 126, 230, 0.5), rgba(91, 141, 239, 0.55));
  background-size: 240% 100%;
  filter: blur(26px);
  opacity: 0;
  transform: scaleY(1);
  transition: opacity 0.45s ease, transform 0.45s ease;
}
.cp-card:focus-within .cp-ai-line {
  opacity: 0.5;
  animation: cp-ai-line-flow 8s ease-in-out infinite alternate;
}
.cp-card:focus-within .cp-ai-glow {
  opacity: 0.16;
  transform: scaleY(1.14);
}
.cp-card.ai-streaming .cp-ai-line {
  opacity: 0.72;
  animation: cp-ai-line-flow 5s ease-in-out infinite alternate;
  background-size: 240% 100%;
}
.cp-card.ai-streaming .cp-ai-glow {
  opacity: 0.28;
  transform: scaleY(1.3);
  animation: cp-ai-aura-softpulse 5s ease-in-out infinite, cp-ai-aura-drift 9s linear infinite alternate;
}
[data-theme='light'] .cp-ai-line { opacity: 0; }
[data-theme='light'] .cp-card:focus-within .cp-ai-line { opacity: 0.5; }
[data-theme='light'] .cp-ai-glow { opacity: 0; }
[data-theme='light'] .cp-card:focus-within .cp-ai-glow { opacity: 0.2; }
[data-theme='light'] .cp-card.ai-streaming .cp-ai-glow { opacity: 0.26; }
@keyframes cp-ai-line-flow {
  from { background-position: 0% 50%; }
  to { background-position: 100% 50%; }
}
@keyframes cp-ai-aura-drift {
  from { background-position: 0% 50%; }
  to { background-position: 100% 50%; }
}
@keyframes cp-ai-aura-softpulse {
  0%, 100% { opacity: 0.22; transform: scaleY(1.12); }
  50% { opacity: 0.32; transform: scaleY(1.35); }
}
@media (prefers-reduced-motion: reduce) {
  .cp-ai-line,
  .cp-ai-glow {
    animation: none !important;
  }
}
/* Codex 式发送键：灰圆底 + 白箭头（--send-bg），流式中的红色停止态不变 */
.cp-send {
  --ui-btn-bg: var(--send-bg);
  --ui-btn-fg: #fff;
}
/* ＋ 按钮：展开时不挂蓝色焦点圈 / 蓝色图标，只给一圈中性灰底（Codex 式） */
.cp-plus {
  border-radius: 50%;
}
.cp-plus:focus-visible {
  outline: none;
}
.cp-plus.is-open {
  --ui-btn-fg: var(--txt);
  --ui-btn-bg: rgba(var(--w-rgb), 0.09);
  --ui-hl: rgba(var(--w-rgb), 0.1);
}

/* ＋ 展开的工具菜单：浮层内的纵向列表（贴输入卡等宽，不与输入卡黏在一起） */
.cp-plusmenu {
  display: flex;
  flex-direction: column;
  flex-wrap: nowrap;
  gap: 1px;
  background: transparent;
}
.cp-plusmenu .entry {
  width: 100%;
  padding: 7px 10px;
  border-radius: 9px;
}
.en-state {
  flex: none;
  font-size: 12px;
  color: var(--txt-faint);
}
.entry.on .en-state {
  color: var(--accent);
}
/* 拖图片/文档进输入卡：虚线高亮，明确告诉用户松手就能收 */
.cp-card.dragover {
  border-color: var(--accent);
  border-style: dashed;
  box-shadow: none;
}
.cp-card.dragover::after {
  content: attr(data-drop-tip);
  position: absolute;
  inset: 0;
  z-index: 5;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: inherit;
  background: rgba(var(--accent-rgb), 0.08);
  color: var(--accent-text);
  font-size: 13px;
  font-weight: 500;
  pointer-events: none;
}

/* 附件条 */
.cp-attach {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 12px 0;
}
.cp-attach:empty {
  display: none;
}
.cp-thumb {
  position: relative;
  width: 60px;
  height: 60px;
  border-radius: 10px;
  overflow: hidden;
  border: 1px solid var(--line);
  animation: attachIn 0.2s var(--ease) both;
}
@keyframes attachIn {
  from {
    opacity: 0;
    transform: scale(0.9);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.cp-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.cp-thumb button {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.7);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
}
.cp-filechip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 8px 0 9px;
  border-radius: 8px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  font-size: 12px;
  color: var(--txt-dim);
  max-width: 280px;
  animation: attachIn 0.2s var(--ease) both;
}
.cp-filechip .fb {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 17px;
  height: 17px;
  padding: 0 3px;
  border-radius: 4px;
  font-size: 9px;
  font-weight: 700;
  line-height: 1;
  letter-spacing: -0.3px;
}
.cp-filechip .n {
  color: var(--txt);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cp-filechip.offchip {
  opacity: .7;
  cursor: pointer;
}
.cp-filechip.offchip:hover {
  opacity: 1;
}
.cp-filechip .c {
  flex: none;
  font-size: 11px;
  color: var(--txt-faint);
}
.cp-filechip button {
  display: flex;
  color: var(--txt-faint);
  margin-left: 2px;
}
.cp-filechip button:hover {
  color: var(--danger);
}
/* 技能 / 插件引用胶囊：图标 + 类型 + 名称（WorkBuddy 式，比纯文本更好认） */
.refchip {
  gap: 7px;
}
.refchip .rf-ico {
  flex: none;
  font-size: 14px;
  line-height: 1;
}
.refchip .rf-label {
  flex: none;
  font-size: 11px;
  color: var(--txt-faint);
}
.refchip.plugin {
  border-color: rgba(var(--w-rgb), 0.22);
  background: rgba(var(--w-rgb), 0.07);
}

.hist-search {
  position: absolute; left: 12px; right: 12px; bottom: calc(100% + 6px);
  z-index: var(--z-toolpop); max-height: 340px; display: flex; flex-direction: column;
  border: 1px solid var(--line); border-radius: 12px; background: var(--sheet); box-shadow: var(--shadow-pop); overflow: hidden;
}
.hist-in { flex: none; display: flex; align-items: center; gap: 8px; padding: 9px 11px; border-bottom: 1px solid var(--line); color: var(--txt-faint); }
.hist-in input { flex: 1; min-width: 0; border: 0; outline: none; background: none; color: var(--txt); font-size: 13px; }
.hist-in kbd { padding: 0 4px; border: 1px solid var(--line); border-radius: 4px; font-family: var(--font-mono); font-size: 9.5px; }
.hist-list { flex: 1; min-height: 0; overflow-y: auto; padding: 5px; }
.hist-row { display: block; width: 100%; padding: 7px 9px; border-radius: 6px; text-align: left; background: transparent; color: var(--txt-dim); font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hist-row span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hist-row.sel, .hist-row:hover { background: rgba(var(--accent-rgb), 0.12); color: var(--txt); }
.hist-empty { padding: 22px; text-align: center; font-size: 11.5px; color: var(--txt-faint); }

.slash-menu {
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: calc(100% + 6px);
  z-index: var(--z-toolpop);
  max-height: 320px;
  overflow-y: auto;
  padding: 6px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--sheet);
  box-shadow: var(--shadow-pop);
}
.slash-head {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 5px 9px 7px;
  font-size: 10.5px;
  color: var(--txt-faint);
}
.slash-head kbd {
  padding: 0 4px;
  border: 1px solid var(--line);
  border-radius: 4px;
  font-family: "Inter Variable", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
  font-style: normal;
  font-size: 10px;
}
.slash-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 7px 9px;
  border-radius: 7px;
  text-align: left;
  background: transparent;
  color: var(--txt-dim);
}
.slash-item.sel { background: rgba(var(--accent-rgb), 0.12); color: var(--txt); }
.slash-cmd { flex: none; min-width: 74px; font-family: "Inter Variable", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif; font-style: normal; font-weight: 500; font-size: 12.5px; letter-spacing: 0.01em; color: var(--accent-text); }
.slash-hint { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11.5px; color: var(--txt-faint); }

/* 输入框 */
.cp-input {
  display: block;
  width: 100%;
  min-height: 24px;
  max-height: 220px;
  padding: 10px 14px 2px;
  resize: none;
  font-size: 14.5px;
  line-height: 1.55;
  color: var(--txt);
  background: transparent;
  border: 0;
  outline: none;
  caret-color: var(--accent);
  /* 隐藏原生滚动条（Windows 的上/下箭头灰条很出戏），滚轮照样能滚 */
  scrollbar-width: none;
}
.cp-input::-webkit-scrollbar {
  display: none;
}
.cp-input::placeholder {
  color: var(--txt-faint);
}

/* 工具行：固定单行排版——不管右面板/窗口怎么挤压，按钮顺序和位置永远一致，
   放不下时靠 chip 文字省略号收缩，绝不换行、绝不裁掉右侧发送按钮 */
.cp-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px 8px;
  padding: 5px 8px 7px 10px;
  min-height: 38px;
  flex-wrap: nowrap;
}
.cp-left,
.cp-right {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  flex-wrap: nowrap;
}
.cp-left {
  flex: 1 1 200px;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 2px 4px;
}
.cp-right {
  flex: 0 1 auto;
  min-width: 0;
}
/* 工具行按钮全部走 UiButton / UiIconButton：尺寸、过渡、按压、提示都在组件里，
   这里只写「业务外观」——用 CSS 变量覆盖组件默认值，不和组件内部选择器抢优先级。 */
.cp-chip {
  --ui-btn-max-w: 200px;
}
.cp-chip .chev {
  flex: none;
  color: var(--txt-faint);
}
.cp-chip.model {
  --ui-btn-max-w: 300px;
  --ui-btn-fg: var(--txt);
  --ui-btn-fw: 500;
}
/* 模型名可省略，后面的「实际」「思考强度」小标固定不缩 */
.cp-model-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 实际模型与所选不同：轻微高亮 + 「实际」小标，不抢主色但一眼可辨 */
.cp-chip.model.routed {
  --ui-btn-fg: #ffd479;
  --ui-btn-bg: rgba(255, 212, 121, 0.1);
}
.cp-runtime-tag {
  flex: none;
  padding: 1px 4px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 600;
  color: #ffd479;
  background: rgba(255, 212, 121, 0.14);
}
/* ＋ / 语音：沿用原来的 38px 圆形（此前由 style.css 的 #btnTools / #btnMic 提供） */
.cp-icon {
  --ui-btn-h: 38px;
  --ui-btn-radius: 50%;
  --ui-btn-fg: var(--txt);
}

/* 上下文用量 */
.cp-ctx {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 7px;
  border-radius: 7px;
  color: var(--txt-faint);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  flex: none;
}
.cp-ctx:hover {
  background: rgba(var(--w-rgb), 0.06);
}
.ctx-bar {
  width: 34px;
  height: 3px;
  border-radius: 2px;
  background: rgba(var(--w-rgb), 0.12);
  overflow: hidden;
}
.ctx-bar i {
  display: block;
  height: 100%;
  border-radius: 2px;
  background: var(--txt-faint);
  transition: width 0.25s ease;
}
.cp-ctx.warn {
  color: #c98a2e;
}
.cp-ctx.warn .ctx-bar i {
  background: #c98a2e;
}
.cp-ctx.danger {
  color: #d9534f;
}
.cp-ctx.danger .ctx-bar i {
  background: #d9534f;
}

/* 弹层（卡片内 / fixed 两种） */
/* 三个工具行弹层（上下文 / 权限 / 模式）的定位、外观、进退场都交给 UiPopover，
   内边距用 style 变量传；这里只管弹层内部的小排版 */
.cp-pop-title {
  font-size: 11.5px;
  color: var(--txt-faint);
  margin-bottom: 7px;
  letter-spacing: 0.2px;
}
.cp-pop-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  font-size: 13px;
  color: var(--txt-dim);
  padding: 2.5px 0;
}
.cp-pop-row b {
  color: var(--txt);
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}
.cp-pop-sep { height: 1px; margin: 7px 0 5px; background: var(--line); }
.cp-pop-note { margin: 5px 0 0; font-size: 10.5px; line-height: 1.5; color: var(--txt-faint); }
.ctx-stack { display: flex; height: 8px; border-radius: 4px; overflow: hidden; background: rgba(var(--w-rgb), 0.08); margin: 4px 0 7px; }
.ctx-stack i { display: block; height: 100%; }
.ctx-legend { display: flex; flex-wrap: wrap; gap: 4px 10px; margin-bottom: 6px; }
.ctx-legend span { display: inline-flex; align-items: center; gap: 4px; font-size: 10px; color: var(--txt-faint); }
.ctx-legend i { width: 7px; height: 7px; border-radius: 2px; flex: none; }
.cp-src {
  font-style: normal;
  font-size: 10px;
  font-weight: 500;
  color: var(--txt-faint);
}
.cp-pop-warn {
  margin: 7px 0 2px;
  padding: 6px 8px;
  border-radius: 8px;
  background: rgba(224, 108, 117, 0.1);
  border: 1px solid rgba(224, 108, 117, 0.24);
  font-size: 10.5px;
  line-height: 1.55;
  color: #e6a0a6;
}
.cp-ctx-edit {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: 6px;
}
.cp-ctx-edit input {
  flex: 1;
  min-width: 0;
  height: 26px;
  padding: 0 7px;
  border-radius: 7px;
  border: 1px solid var(--line);
  background: rgba(var(--w-rgb), 0.05);
  color: var(--txt);
  font-size: 11px;
  font-family: inherit;
  outline: none;
}
.cp-ctx-edit input:focus {
  border-color: var(--accent);
}
.cp-ctx-edit button {
  flex: none;
  height: 26px;
  padding: 0 8px;
  border-radius: 7px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--txt-dim);
  font-size: 11px;
  cursor: pointer;
}
.cp-ctx-edit button:hover:not(:disabled) {
  color: var(--txt);
  border-color: var(--accent);
}
.cp-ctx-edit button:disabled {
  opacity: 0.5;
  cursor: default;
}
.cp-pop-p {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--line);
  font-size: 11px;
  line-height: 1.6;
  color: var(--txt-faint);
}

/* 写入权限 */
.perm-row {
  width: 100%;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 6px;
  border-radius: 10px;
  text-align: left;
}
.perm-row:hover {
  background: rgba(var(--w-rgb), 0.07);
}
.perm-row.cur {
  background: rgba(var(--accent-rgb), 0.12);
}

/* 权限弹层（Codex 式）：纯文字三档，选中项右侧打勾 */
.mode-pop {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.mode-row {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  text-align: left;
}
.mode-row:hover {
  background: rgba(var(--w-rgb), 0.07);
}
.mode-row.cur {
  background: rgba(var(--accent-rgb), 0.08);
}
.mr-txt {
  flex: 1;
  min-width: 0;
}
.mr-txt b {
  display: block;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--txt);
}
.mode-row.rm-default .mr-txt b {
  color: #e5c07b;
}
.mode-row.rm-bypass .mr-txt b {
  color: #ff7b7b;
}
.mr-txt small {
  display: block;
  font-size: 11px;
  color: var(--txt-faint);
  line-height: 1.45;
  margin-top: 2px;
}
.mr-check {
  flex: none;
  color: var(--accent);
}
.mode-foot {
  margin: 4px 2px 1px;
  padding: 6px 8px 0;
  border-top: 1px solid var(--line);
  font-size: 10.5px;
  color: var(--txt-faint);
}
.mr-name {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--txt);
}
.mr-check {
  flex: none;
  color: var(--accent);
}
.pr-dot {
  flex: none;
  width: 13px;
  height: 13px;
  border-radius: 50%;
  border: 1.6px solid var(--line);
  margin-top: 2px;
}
.perm-row.cur .pr-dot {
  border-color: var(--accent);
  box-shadow: inset 0 0 0 3px var(--accent);
}
.pr-txt {
  flex: 1;
  min-width: 0;
}
.pr-txt b {
  display: block;
  font-size: 13px;
  color: var(--txt);
}
.pr-txt small {
  display: block;
  font-size: 10.5px;
  color: var(--txt-faint);
  line-height: 1.45;
  margin-top: 1px;
}

/* 思考强度：渐变轨道 + 圆钮 */
.think-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin-bottom: 10px;
}
.think-t {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--txt);
}
.think-cur {
  font-size: 12px;
  color: var(--accent-text);
  font-weight: 600;
}
/* 卡片下方：左 = 工作区 / 写入权限（WorkBuddy 式扁胶囊），右 = 生成状态 */
.cp-under {
  max-width: var(--composer-w);
  margin: 0 0 7px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 4px;
}
.cp-ws {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
}
.cp-ws-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 8px;
  border-radius: 7px;
  font-size: 12px;
  color: var(--txt-faint);
  white-space: nowrap;
  min-width: 0;
  max-width: 260px;
  transition: background 0.15s, color 0.15s;
}
.cp-ws-pill span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.cp-ws-pill:hover {
  background: rgba(var(--w-rgb), 0.06);
  color: var(--txt);
}
.cp-ws-pill.set {
  color: var(--txt-dim);
}
.cp-ws-pill .chev {
  opacity: 0.75;
}
/* 权限状态色：默认灰、自动审核绿、完全访问红（对齐 WorkBuddy 的「允许全访问」警示色） */
.cp-ws-pill.perm {
  color: var(--txt-dim);
}
.cp-ws-pill.perm.p-auto {
  color: var(--accent-text);
}
.cp-chip.perm.p-auto {
  --ui-btn-fg: var(--accent-text);
}
.cp-ws-pill.perm.p-full {
  color: var(--danger);
}
.cp-chip.perm.p-full {
  --ui-btn-fg: var(--danger);
}
.cp-ws-pill.perm.p-full:hover {
  background: rgba(var(--danger-rgb), 0.08);
  color: var(--danger);
}
.cp-chip.perm.p-full:hover {
  --ui-btn-fg: var(--danger);
  --ui-hl: rgba(var(--danger-rgb), 0.1);
}
/* 权限与计划开关（Codex 式轻量文字按钮）：默认低调灰，完全访问才给琥珀色警示 */
.cp-chip.mode-chip {
  --ui-btn-fg: var(--txt-dim);
  --ui-btn-bg: transparent;
  --ui-btn-bd: transparent;
  font-weight: 500;
}
.cp-chip.mode-chip:hover {
  --ui-btn-fg: var(--txt);
  --ui-hl: rgba(var(--w-rgb), 0.07);
}
.cp-chip.mode-chip.m-default {
  --ui-btn-fg: #e5c07b;
}
.cp-chip.mode-chip.m-bypass {
  --ui-btn-fg: #ff7b7b;
}
.plan-banner {
  max-width: var(--composer-w);
  margin: 0 auto 8px;
  padding: 6px 12px;
  display: flex;
  align-items: center;
  gap: 8px;
  border-radius: 8px;
  border: 1px solid rgba(198, 120, 221, 0.25);
  background: rgba(198, 120, 221, 0.08);
  color: #d9a8e8;
  font-size: 12px;
}
.plan-banner span {
  flex: 1;
  min-width: 0;
}
.plan-banner .pb-exit {
  flex: none;
  padding: 2px 8px;
  border-radius: 6px;
  font-size: 11px;
  color: var(--txt-dim);
  background: rgba(var(--w-rgb), 0.06);
}
.plan-banner .pb-exit:hover {
  color: var(--txt);
  background: rgba(var(--w-rgb), 0.12);
}

/* 运行模式胶囊：代码绿 / 规划蓝 / 极速橙，点击展开三选一弹层 */
.cp-chip.runmode .chev {
  opacity: 0.6;
}
.cp-chip.runmode.rm-normal {
  --ui-btn-fg: #3ecf8e;
  --ui-btn-bd: rgba(62, 207, 142, 0.34);
  --ui-btn-bg: rgba(62, 207, 142, 0.1);
}
.cp-chip.runmode.rm-plan {
  --ui-btn-fg: #61afef;
  --ui-btn-bd: rgba(97, 175, 239, 0.34);
  --ui-btn-bg: rgba(97, 175, 239, 0.1);
}
.cp-chip.runmode.rm-fast {
  --ui-btn-fg: #e5c07b;
  --ui-btn-bd: rgba(229, 192, 123, 0.34);
  --ui-btn-bg: rgba(229, 192, 123, 0.1);
}
.cp-hint {
  min-height: 16px;
  display: flex;
  justify-content: flex-end;
  align-items: center;
  font-size: 11.5px;
  color: var(--txt-faint);
  text-align: right;
}

/* ---------------- 任务清单：输入栏上方的紧凑进度胶囊 ---------------- */
.task-strip {
  display: flex;
  /* 胶囊行与输入卡保持一点间距，不贴进去（用户偏好）；浮层展开仍与输入卡左边缘同宽对齐 */
  max-width: var(--composer-w);
  margin: 0 auto 9px;
  padding: 0;
  box-sizing: border-box;
  position: relative;
  z-index: 2;
}
.task-wrap {
  position: relative;
  width: 100%;
  max-width: 100%;
  --strip-inset: 12px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
}
.strip-row {
  display: flex;
  align-items: center;
  gap: 7px;
  /* 宽度封顶；能摆几个摆几个，放不下的由 measureStrip 折叠进「更多」，不靠裁切。
     左右各内收 12px，让胶囊不顶在最外沿；向上展开的浮层共用同一内收量，不比胶囊更宽 */
  width: 100%;
  box-sizing: border-box;
  max-width: 100%;
  min-width: 0;
  padding: 0 var(--strip-inset);
  flex-wrap: nowrap;
}
.strip-item { flex: none; }
.strip-item.collapsed { display: none; }
/* 「更多」：窄窗口收纳放不下的胶囊 */
.strip-more-wrap { position: relative; }
.strip-more {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  /* 与其他胶囊同高同色，宽度自适应（收纳项数变化时文字会变） */
  height: var(--pill-h);
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--surface-2, var(--bg-soft));
  color: var(--pill-fg);
  font-size: 12.5px;
  cursor: pointer;
  white-space: nowrap;
}
.strip-more:hover, .strip-more.open { color: var(--txt); border-color: var(--border-strong); }
.strip-more .chev { transition: transform 0.15s; }
.strip-more.open .chev { transform: rotate(180deg); }
.more-menu {
  position: absolute;
  top: calc(100% + 6px);
  /* 右对齐：菜单挂在行尾的「更多」按钮下，向左展开，不越过输入框右边界 */
  right: 0;
  left: auto;
  z-index: var(--z-strip);
  min-width: 168px;
  max-width: 100%;
  padding: 5px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  box-shadow: var(--shadow-pop);
}
.more-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  padding: 7px 9px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--txt);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.more-row:hover { background: rgba(var(--accent-rgb), 0.12); }
.more-row .chev { color: var(--txt-faint); transform: rotate(-90deg); }
/* 计划进度丸（PlanCard）自带 .pc-pill-wrap 定位容器，与后台 Bash 的 pill-wrap 对齐 */
.strip-row .pc-pill-wrap { flex: none; }
.pill-wrap,
.bash-wrap {
  /* 不再作为浮层定位锚点：浮层统一相对 .task-wrap（与输入卡等宽）定位。
     仍保留 flex 布局承载胶囊本身。 */
  position: static;
  display: flex;
  flex-direction: column;
  align-items: center;
}
.task-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  /* 统一胶囊规格：与变更/计划胶囊同宽高、同字体色，只靠图标色标区分 */
  min-width: var(--pill-min-w);
  height: var(--pill-h);
  padding: 0 10px 0 8px;
  justify-content: flex-start;
  border-radius: 999px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--pill-fg);
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
  transition: background 0.16s, border-color 0.16s, color 0.16s;
}
.task-pill:hover {
  background: var(--surface-3);
  color: var(--txt);
}
.task-pill .tp-check {
  flex: none;
  width: 17px;
  height: 17px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: rgba(var(--accent-rgb), 0.14);
  color: var(--accent);
}
.task-pill.done .tp-check {
  background: var(--accent);
  color: #fff;
}
.task-pill.done {
  border-color: rgba(var(--accent-rgb), 0.32);
  color: var(--txt);
}
/* 三类状态各自的色标：计划=紫、当前进度=蓝、执行明细=青、已完成=绿。
   一眼能分清「计划 / 执行明细 / 当前进度」分别指什么。 */
/* 底色/边框统一，仅图标（tp-check）保留色标：当前进度=蓝、执行明细=青 */
.task-pill.progress .tp-check {
  background: rgba(var(--accent-rgb), 0.2);
  color: var(--accent-bright);
}
.task-pill.detail .tp-check {
  background: rgba(34, 197, 194, 0.18);
  color: #22d3c5;
}
.task-pill .tp-count {
  color: var(--pill-fg);
  font-weight: 600;
}
.task-pill .tp-chev {
  color: var(--txt-faint);
  transition: transform 0.18s var(--ease);
}
.task-pill .tp-chev.open {
  transform: rotate(180deg);
}
.task-list {
  position: absolute;
  /* 向上展开（Kimi Code 式）：面板出现在胶囊行上方，不再盖住输入框。
     左右与 .strip-row 共用 --strip-inset 内收，和胶囊左右边缘对齐、不顶到输入卡外沿。 */
  bottom: calc(100% + 8px);
  left: var(--strip-inset);
  right: var(--strip-inset);
  z-index: var(--z-strip);
  width: auto;
  padding: 7px 10px;
  border-radius: 13px;
  background: var(--surface);
  border: 1px solid var(--line);
  box-shadow: var(--shadow-pop);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
/* 命令列表：沿用 .task-list 的内收宽度，等宽字体展示命令原文 */
.bash-list {
  width: auto;
}
.bash-list .tr-text.mono {
  font-family: var(--font-mono);
  font-size: 11.5px;
}
.bash-list .tr-secs {
  flex: none;
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  color: var(--accent);
}
/* 后台 Bash 芯片：运行中亮绿色脉冲点（Kimi Code 的 ⏻ 质感） */
.task-pill.bash {
  background: var(--surface-2);
  font-variant-numeric: tabular-nums;
}
.task-pill.bash.running {
  border-color: rgba(var(--accent-rgb), 0.4);
  color: var(--txt);
}
.task-pill.bash .bash-ico {
  background: rgba(var(--w-rgb), 0.1);
  color: var(--txt-dim);
}
.task-pill.bash.running .bash-ico {
  background: rgba(var(--accent-rgb), 0.16);
  color: var(--accent);
}
.bash-run {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: var(--accent);
}
.bash-run.bash-run-dot {
  gap: 0;
  margin-left: -2px;
}
.bash-run .pulse {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  animation: bashpulse 1.1s ease-in-out infinite;
}
@keyframes bashpulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.35;
    transform: scale(0.78);
  }
}
/* 多 Agent 胶囊：紫色调区别于 Bash，运行中脉冲；点整个胶囊展开列表 */
.agent-wrap {
  flex: none;
}
.task-pill.agent {
  display: inline-flex;
  align-items: center;
  padding: 0 8px;
  cursor: default;
  font-variant-numeric: tabular-nums;
  background: var(--surface-2);
}
.task-pill.agent.running {
  border-color: rgba(var(--accent-rgb), 0.4);
  color: var(--txt);
}
.task-pill.agent .agent-main {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 27px;
  padding: 0;
  background: transparent;
  border: none;
  color: inherit;
  font-size: inherit;
  cursor: pointer;
}
.task-pill.agent .agent-ico {
  background: rgba(var(--w-rgb), 0.1);
  color: var(--txt-dim);
}
.task-pill.agent.running .agent-ico {
  background: rgba(var(--accent-rgb), 0.16);
  color: var(--accent);
}
.agent-run {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: var(--accent);
}
.agent-run .pulse {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  animation: bashpulse 1.1s ease-in-out infinite;
}
/* Agent 列表：沿用 .task-list 的内收宽度；每行紧凑单行，点行 → 右视图「子代理」面板 */
.agent-list {
  width: auto;
}
.agent-list .task-row.ag-item {
  cursor: pointer;
  border-radius: 6px;
  padding: 2px 4px;
  margin: 0 -4px;
  outline: none;
}
.agent-list .task-row.ag-item:hover,
.agent-list .task-row.ag-item:focus {
  background: rgba(var(--w-rgb), 0.07);
}
.agent-list .task-row.ag-item .ag-mark {
  width: 14px;
  height: 14px;
  color: var(--txt-faint);
}
.agent-list .task-row.ag-item.is-running .ag-mark { color: var(--accent); }
.agent-list .task-row.ag-item.is-error .ag-mark { color: var(--danger, #d9534f); }
.agent-list .task-row.ag-item.is-done .ag-mark { color: #61afef; }
.agent-list .task-row.ag-item.is-error .tr-text {
  color: var(--txt-dim);
  text-decoration: none;
}
.ag-pulse {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  animation: bashpulse 1.1s ease-in-out infinite;
}
.ag-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ag-role {
  flex: none;
  margin-right: 5px;
  color: var(--txt-faint);
  font-size: 10.5px;
}
.ag-status {
  flex: none;
  color: var(--txt-faint);
  font-size: 10.5px;
}
.agent-list .task-row.ag-item.is-error .ag-status { color: var(--danger, #d9534f); }
.ag-retry {
  flex: none;
  width: 19px;
  height: 19px;
  border: none;
  background: transparent;
  color: var(--txt-faint);
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  border-radius: 4px;
  opacity: 0;
  transition: opacity 0.15s;
}
.agent-list .task-row.ag-item:hover .ag-retry,
.agent-list .task-row.ag-item:focus .ag-retry { opacity: 1; }
.ag-retry:hover {
  background: rgba(var(--w-rgb), 0.1);
  color: var(--accent);
}
/* 列表项可点进右视图：末尾的小箭头提示 */
.tr-go {
  flex: none;
  color: var(--txt-faint);
  opacity: 0.55;
}
.task-row:hover .tr-go { opacity: 1; color: var(--accent); }
.task-row.failed .tr-mark {
  color: var(--danger, #d9534f);
}
.task-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 25px;
  font-size: 12px;
  color: var(--txt-dim);
}
.task-row .tr-mark {
  flex: none;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--line);
  color: var(--accent);
}
.task-row.done .tr-mark {
  background: rgba(var(--accent-rgb), 0.14);
  border-color: rgba(var(--accent-rgb), 0.3);
}
.task-row .tr-mark i {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--txt-faint);
}
.task-row.current .tr-mark {
  border-color: var(--accent);
}
.task-row.current .tr-mark i {
  background: var(--accent);
}
.task-row.done .tr-text {
  color: var(--txt-faint);
  text-decoration: line-through;
  text-decoration-color: var(--line);
}
.task-row.current .tr-text {
  color: var(--txt);
  font-weight: 500;
}
.task-row .tr-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.task-enter-active,
.task-leave-active {
  transition: opacity 0.16s ease;
}
.task-enter-from,
.task-leave-to {
  opacity: 0;
}

/* ---------------- 窄视图自适应（Kimi Code 式） ----------------
   主视图变窄时逐级收缩：先收权限文字，再收模式文字，模型名最后才缩（它是高频查看项）；
   主视图有 400px 最小宽度兜底，纯图标态也能用 */
@container (max-width: 640px) {
  .cp-chip.perm {
    --ui-btn-px: 8px;
    --ui-label-display: none;
  }
}
@container (max-width: 560px) {
  .cp-chip.mode-chip {
    --ui-btn-max-w: 140px;
  }
  .cp-chip.model {
    --ui-btn-max-w: 190px;
  }
}
@container (max-width: 520px) {
  .cp-chip.mode-chip {
    --ui-btn-max-w: 110px;
  }
  .cp-chip.model {
    --ui-btn-max-w: 165px;
  }
  .cp-chip.runmode {
    --ui-btn-px: 8px;
    --ui-label-display: none;
  }
  .cp-chip.runmode .chev {
    display: none;
  }
  .cp-bar {
    padding: 5px 6px 7px 8px;
  }
  .cp-left,
  .cp-right {
    gap: 2px;
  }
}
.cp-editor-mask {
  position: fixed;
  inset: 0;
  z-index: 9000;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}
.cp-editor-box {
  width: min(900px, 92vw);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
  background: var(--surface, #1c1c1e);
  border: 1px solid var(--line, #333);
  border-radius: 12px;
  overflow: hidden;
}
.cp-editor-head,
.cp-editor-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  font-size: 13px;
}
.cp-editor-head {
  border-bottom: 1px solid var(--line, #333);
}
.cp-editor-foot {
  border-top: 1px solid var(--line, #333);
  gap: 10px;
  justify-content: flex-end;
}
.cp-editor-head button,
.cp-editor-foot button {
  background: var(--accent, #4a9eff);
  color: #fff;
  border: 0;
  border-radius: 6px;
  padding: 5px 12px;
  cursor: pointer;
}
.cp-editor-area {
  flex: 1;
  min-height: 320px;
  resize: none;
  border: 0;
  outline: 0;
  padding: 16px;
  background: transparent;
  color: var(--txt, #eee);
  font: 14px/1.6 var(--font-mono, monospace);
}
</style>
