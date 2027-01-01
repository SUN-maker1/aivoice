<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import { state, toast } from '../lib/state'
import { apiHeaders } from '../lib/api'
import { closeBotPage } from '../lib/shell'
import { t } from '../lib/i18n'
import Icon from './Icon.vue'
import UiSwitch from './ui/UiSwitch.vue'
import UiSegmented from './ui/UiSegmented.vue'

/**
 * 中心视图「BOT」整页（飞书机器人）：侧栏「手机连接」上方的 BOT 入口进入，再点返回对话。
 * 状态与配置都走服务端 /api/feishu-bot/*：保存后服务端会热重启长连接，不用重启整个应用。
 * 没填 App ID / App Secret 时只是「配置已保存、未连接」，页面上直接给出接入步骤。
 */

interface BotStatus {
  ok?: boolean
  enabled: boolean
  mode: 'ws' | 'webhook'
  running: boolean
  sdk_loaded: boolean
  last_error: string
  sessions: number
  busy: number
  pending_choices: number
  setup_hint: string
}

const st = ref<BotStatus | null>(null)
const saving = ref(false)
const hasSecret = ref(false)
const hasEncryptKey = ref(false)
const showSecret = ref(false)
let statusTimer: ReturnType<typeof setInterval> | undefined

const form = reactive({
  enabled: false,
  mode: 'ws' as 'ws' | 'webhook',
  app_id: '',
  app_secret: '',
  encrypt_key: '',
  ws_id: '',
  group_require_mention: true,
  max_reply_chars: 3000,
  allow_chats: '',
  allow_users: '',
})

const modeOptions = computed<{ value: 'ws' | 'webhook'; label: string }[]>(() => [
  { value: 'ws', label: t('长连接（推荐）') },
  { value: 'webhook', label: 'Webhook' },
])

const stateText = computed(() => {
  const s = st.value
  if (!s) return t('读取中…')
  if (s.running) return t('运行中')
  if (s.enabled) return t('已启用，未连接')
  return t('未启用')
})
const stateClass = computed(() => (st.value?.running ? 'on' : st.value?.enabled ? 'warn' : 'off'))
const stateHint = computed(() => {
  const s = st.value
  if (!s) return ''
  if (s.running) return t('已连上飞书：在飞书里搜索应用名私聊，或把机器人拉进群后 @它 即可')
  if (s.enabled) return t('配置已开启但还没连上：检查 App ID / App Secret，以及事件订阅是否选了「使用长连接接收事件」')
  return t('BOT 默认关闭：填好下面的飞书应用信息，打开「启用飞书 BOT」并保存即可启动')
})

function splitList(s: string): string[] {
  return String(s || '')
    .split(/[\s,，;；]+/)
    .map((x) => x.trim())
    .filter(Boolean)
}

async function refreshStatus() {
  try {
    const r = await fetch('/api/feishu-bot/status', { headers: apiHeaders(), cache: 'no-store' })
    const j = await r.json()
    if (j && j.ok !== false) st.value = j as BotStatus
  } catch {
    /* 服务未就绪时保留旧状态 */
  }
}

async function loadBotConfig() {
  try {
    const r = await fetch('/api/config', { headers: apiHeaders(), cache: 'no-store' })
    const j = await r.json()
    const fb = (j && typeof j === 'object' && j.feishu_bot) || {}
    form.enabled = fb.enabled === true
    form.mode = fb.mode === 'webhook' ? 'webhook' : 'ws'
    form.app_id = String(fb.app_id || '')
    form.ws_id = String(fb.ws_id || '')
    form.group_require_mention = fb.group_require_mention !== false
    form.max_reply_chars = Number(fb.max_reply_chars) > 0 ? Number(fb.max_reply_chars) : 3000
    form.allow_chats = Array.isArray(fb.allow_chats) ? fb.allow_chats.join('\n') : ''
    form.allow_users = Array.isArray(fb.allow_users) ? fb.allow_users.join('\n') : ''
    hasSecret.value = fb.has_secret === true || !!String(fb.app_secret || '').trim()
    hasEncryptKey.value = fb.has_encrypt_key === true || !!String(fb.encrypt_key || '').trim()
  } catch {
    /* 读不到配置就用空表单 */
  }
}

async function save() {
  if (saving.value) return
  const appId = form.app_id.trim()
  const secret = form.app_secret.trim()
  const encryptKey = form.encrypt_key.trim()
  if (form.enabled && !appId) {
    toast(t('请先填写 App ID'))
    return
  }
  if (form.enabled && !secret && !hasSecret.value) {
    toast(t('请先填写 App Secret'))
    return
  }
  if (form.enabled && form.mode === 'webhook' && !encryptKey && !hasEncryptKey.value) {
    toast(t('Webhook 模式必须填写 Encrypt Key'))
    return
  }
  saving.value = true
  try {
    const payload: Record<string, any> = {
      enabled: form.enabled,
      mode: form.mode,
      app_id: appId,
      ws_id: form.ws_id,
      group_require_mention: form.group_require_mention,
      max_reply_chars: Number(form.max_reply_chars) || 3000,
      allow_chats: splitList(form.allow_chats),
      allow_users: splitList(form.allow_users),
    }
    // 留空 = 保持服务端已保存的密钥不变（服务端对缺省字段回落 prev）
    if (secret) payload.app_secret = secret
    if (encryptKey) payload.encrypt_key = encryptKey
    const r = await fetch('/api/feishu-bot/config', {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    })
    const j = await r.json().catch(() => null)
    if (!r.ok || !j?.ok) {
      toast(String(j?.error || t('保存失败')))
      return
    }
    form.app_secret = ''
    form.encrypt_key = ''
    await Promise.all([refreshStatus(), loadBotConfig()])
    if (j.running) toast(t('已保存，BOT 已启动'))
    else if (payload.enabled) toast(String(j.last_error || t('已保存，但 BOT 还没连上：检查 App ID / App Secret 与应用权限')))
    else toast(t('已保存，BOT 已关闭'))
  } catch (e: any) {
    toast(t('保存失败：') + String(e?.message || e))
  } finally {
    saving.value = false
  }
}

onMounted(() => {
  void refreshStatus()
  void loadBotConfig()
  statusTimer = setInterval(() => void refreshStatus(), 5000)
})
onUnmounted(() => {
  if (statusTimer) clearInterval(statusTimer)
})
</script>

<template>
  <div class="bp-wrap">
    <div class="bp-body">
      <header class="bp-head">
        <button class="bp-back" :title="t('返回对话')" @click="closeBotPage">
          <Icon name="chevron-right" :size="16" />
        </button>
        <div class="bp-head-txt">
          <h1>BOT</h1>
          <p class="bp-lead">{{ t('飞书 BOT：在飞书里 @它或私聊，直接指挥这台电脑上的 aivoice 干活；每个聊天独立会话，结果回传到原聊天。') }}</p>
        </div>
        <button class="bp-mini" :title="t('刷新状态')" @click="refreshStatus">
          <Icon name="refresh" :size="13" /> {{ t('刷新状态') }}
        </button>
      </header>

      <!-- 运行状态 -->
      <section class="bp-card">
        <div class="bp-status-row">
          <span class="bp-dot" :class="stateClass"></span>
          <div class="bp-status-txt">
            <div class="bp-status-t">{{ stateText }}</div>
            <div class="bp-status-s">{{ stateHint }}</div>
          </div>
        </div>
        <div class="bp-chips">
          <span class="bp-chip">{{ t('模式') }} · {{ st?.mode === 'webhook' ? 'Webhook' : t('长连接') }}</span>
          <span class="bp-chip">{{ t('会话') }} · {{ st?.sessions ?? 0 }}</span>
          <span class="bp-chip">{{ t('执行中') }} · {{ st?.busy ?? 0 }}</span>
          <span class="bp-chip">{{ t('待选择') }} · {{ st?.pending_choices ?? 0 }}</span>
        </div>
        <div v-if="st?.last_error" class="bp-err">{{ t('最近错误') }}：{{ st.last_error }}</div>
        <details class="bp-steps">
          <summary>{{ t('飞书开放平台接入步骤') }}</summary>
          <ol>
            <li>{{ t('打开 open.feishu.cn 创建「企业自建应用」，在应用能力里添加「机器人」') }}</li>
            <li>{{ t('权限里开通：接收消息 im:message、以应用身份发消息 im:message:send_as_bot（发图/读附件再加 im:resource）') }}</li>
            <li>{{ t('事件订阅添加 im.message.receive_v1，订阅方式选「使用长连接接收事件」；要支持审批/选择卡片再加 card.action.trigger') }}</li>
            <li>{{ t('发布应用版本并让管理员审批通过') }}</li>
            <li>{{ t('把应用的 App ID / App Secret 填到下面，打开「启用飞书 BOT」并点保存') }}</li>
            <li>{{ t('在飞书里搜索应用名私聊，或把机器人拉进群后 @它；指令：/new 开新会话、/status 看状态、/help 看帮助') }}</li>
          </ol>
        </details>
      </section>

      <!-- 总开关 -->
      <section class="bp-card">
        <div class="bp-switchrow">
          <div>
            <div class="bp-sw-t">{{ t('启用飞书 BOT') }}</div>
            <div class="bp-sw-s">{{ t('保存后服务端立即热重启 BOT 连接，不用重启整个应用') }}</div>
          </div>
          <UiSwitch v-model="form.enabled" />
        </div>
      </section>

      <!-- 连接配置 -->
      <section class="bp-card">
        <div class="bp-sec-t">{{ t('连接配置') }}</div>
        <div class="bp-row">
          <label>{{ t('连接方式') }}</label>
          <div class="bp-ctl">
            <UiSegmented v-model="form.mode" :options="modeOptions" />
          </div>
        </div>
        <div class="bp-row">
          <label>App ID</label>
          <div class="bp-ctl">
            <input v-model="form.app_id" class="bp-in" placeholder="cli_xxxxxxxxxxxx" autocomplete="off" spellcheck="false" />
          </div>
        </div>
        <div class="bp-row">
          <label>App Secret</label>
          <div class="bp-ctl bp-in-wrap">
            <input
              v-model="form.app_secret"
              class="bp-in"
              :type="showSecret ? 'text' : 'password'"
              :placeholder="hasSecret ? t('已保存，留空不修改') : t('飞书应用的 App Secret')"
              autocomplete="off"
              spellcheck="false"
            />
            <button type="button" class="bp-eye" @click="showSecret = !showSecret">{{ showSecret ? t('隐藏') : t('显示') }}</button>
          </div>
        </div>
        <div v-if="form.mode === 'webhook'" class="bp-row">
          <label>Encrypt Key</label>
          <div class="bp-ctl">
            <input
              v-model="form.encrypt_key"
              class="bp-in"
              type="password"
              :placeholder="hasEncryptKey ? t('已保存，留空不修改') : t('Webhook 模式必填，用于验签')"
              autocomplete="off"
            />
          </div>
        </div>
        <div class="bp-row">
          <label>{{ t('绑定工作区') }}</label>
          <div class="bp-ctl">
            <select v-model="form.ws_id" class="bp-in bp-sel">
              <option value="">{{ t('不绑定（沿用全局配置）') }}</option>
              <option v-for="w in state.workspaces" :key="w.id" :value="w.id">{{ w.name }} · {{ w.path }}</option>
            </select>
          </div>
        </div>
        <div class="bp-row">
          <label>{{ t('群聊需要 @机器人') }}</label>
          <div class="bp-ctl"><UiSwitch v-model="form.group_require_mention" size="sm" /></div>
        </div>
        <div class="bp-row">
          <label>{{ t('单条回复上限（字）') }}</label>
          <div class="bp-ctl">
            <input v-model.number="form.max_reply_chars" class="bp-in bp-num" type="number" min="200" max="8000" step="100" />
          </div>
        </div>
        <details class="bp-adv">
          <summary>{{ t('白名单（留空放行所有聊天）') }}</summary>
          <div class="bp-row bp-row-top">
            <label>{{ t('只处理这些 chat_id') }}</label>
            <div class="bp-ctl">
              <textarea v-model="form.allow_chats" class="bp-in bp-ta" rows="2" placeholder="oc_xxx，一行一个或用逗号分隔" spellcheck="false"></textarea>
            </div>
          </div>
          <div class="bp-row bp-row-top">
            <label>{{ t('只处理这些 open_id') }}</label>
            <div class="bp-ctl">
              <textarea v-model="form.allow_users" class="bp-in bp-ta" rows="2" placeholder="ou_xxx，一行一个或用逗号分隔" spellcheck="false"></textarea>
            </div>
          </div>
        </details>
        <div class="bp-actions">
          <button class="bp-save" :disabled="saving" @click="save">{{ saving ? t('保存中…') : t('保存并应用') }}</button>
          <span class="bp-hint">{{ t('App Secret 只保存在本机 config.json，不会下发到手机端') }}</span>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.bp-wrap {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  background: var(--bg);
}
.bp-body {
  max-width: 860px;
  margin: 0 auto;
  padding: 28px 28px 40px;
}

/* 头部 */
.bp-head {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 22px;
}
.bp-back {
  flex: none;
  width: 30px;
  height: 30px;
  margin-top: 3px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-dim);
  border: 1px solid var(--line);
  background: var(--surface);
}
.bp-back:hover {
  color: var(--txt);
  background: var(--surface-2);
}
.bp-back :deep(svg) {
  transform: rotate(180deg);
}
.bp-head-txt {
  flex: 1;
  min-width: 0;
}
.bp-head h1 {
  margin: 0;
  font-size: 22px;
  font-weight: 700;
  letter-spacing: -0.2px;
  color: var(--txt);
}
.bp-lead {
  margin: 6px 0 0;
  font-size: 13px;
  line-height: 1.55;
  color: var(--txt-dim);
}
.bp-mini {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 32px;
  padding: 0 14px;
  border-radius: 8px;
  font-size: 12.5px;
  color: var(--txt);
  background: var(--surface-2);
  border: 1px solid var(--line);
}
.bp-mini:hover {
  background: var(--bg-soft);
}

/* 卡片 */
.bp-card {
  border: 1px solid var(--line);
  border-radius: 14px;
  padding: 18px;
  background: var(--surface);
  margin-bottom: 14px;
}
.bp-sec-t {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.05em;
  color: var(--txt-faint);
  margin-bottom: 14px;
}

/* 状态 */
.bp-status-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}
.bp-dot {
  flex: none;
  width: 9px;
  height: 9px;
  margin-top: 6px;
  border-radius: 50%;
  background: var(--txt-faint);
  opacity: 0.5;
}
.bp-dot.on {
  background: var(--accent);
  opacity: 1;
  box-shadow: 0 0 0 4px rgba(var(--accent-rgb), 0.16);
}
.bp-dot.warn {
  background: var(--warn);
  opacity: 1;
}
.bp-status-txt {
  flex: 1;
  min-width: 0;
}
.bp-status-t {
  font-size: 15px;
  font-weight: 650;
  color: var(--txt);
}
.bp-status-s {
  margin-top: 4px;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--txt-dim);
}
.bp-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 12px;
}
.bp-chip {
  font-size: 11.5px;
  color: var(--txt-dim);
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--surface-2);
  font-variant-numeric: tabular-nums;
}
.bp-err {
  margin-top: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.5;
  color: #e98b8b;
  background: rgba(var(--danger-rgb), 0.08);
  border: 1px solid rgba(var(--danger-rgb), 0.25);
  word-break: break-word;
}
.bp-steps {
  margin-top: 12px;
  font-size: 12.5px;
  color: var(--txt-dim);
}
.bp-steps summary,
.bp-adv summary {
  cursor: pointer;
  color: var(--txt-dim);
  font-weight: 500;
  user-select: none;
}
.bp-steps summary:hover,
.bp-adv summary:hover {
  color: var(--txt);
}
.bp-steps ol {
  margin: 10px 0 0;
  padding-left: 20px;
  line-height: 1.85;
}
.bp-steps li {
  margin-bottom: 2px;
}

/* 开关行 */
.bp-switchrow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.bp-sw-t {
  font-size: 13.5px;
  color: var(--txt);
  font-weight: 600;
}
.bp-sw-s {
  font-size: 11.5px;
  color: var(--txt-faint);
  margin-top: 3px;
}

/* 表单 */
.bp-row {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 12px;
}
.bp-row-top {
  align-items: flex-start;
}
.bp-row > label {
  flex: none;
  width: 150px;
  font-size: 12.5px;
  color: var(--txt-dim);
}
.bp-ctl {
  flex: 1;
  min-width: 0;
}
.bp-in-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
}
.bp-in {
  width: 100%;
  height: 34px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--bg-soft);
  color: var(--txt);
  font-size: 13px;
  outline: none;
  transition: border-color 0.15s;
}
.bp-in::placeholder {
  color: var(--txt-faint);
}
.bp-in:focus {
  border-color: var(--accent);
}
.bp-sel {
  cursor: pointer;
}
.bp-num {
  max-width: 160px;
  font-variant-numeric: tabular-nums;
}
.bp-ta {
  height: auto;
  padding: 8px 10px;
  line-height: 1.5;
  resize: vertical;
  font-family: inherit;
}
.bp-eye {
  flex: none;
  height: 34px;
  padding: 0 10px;
  border-radius: 8px;
  font-size: 12px;
  color: var(--txt-dim);
  border: 1px solid var(--line);
  background: var(--surface-2);
}
.bp-eye:hover {
  color: var(--txt);
}
.bp-adv {
  margin: 4px 0 14px;
}
.bp-adv[open] summary {
  margin-bottom: 12px;
}
.bp-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 6px;
  padding-top: 14px;
  border-top: 1px solid var(--line);
}
.bp-save {
  flex: none;
  height: 36px;
  padding: 0 20px;
  border-radius: 9px;
  font-size: 13px;
  font-weight: 600;
  color: #fff;
  background: var(--accent);
  border: none;
}
.bp-save:hover {
  filter: brightness(1.08);
}
.bp-save:disabled {
  opacity: 0.55;
  cursor: default;
}
.bp-hint {
  font-size: 11.5px;
  color: var(--txt-faint);
  line-height: 1.4;
}

@media (max-width: 720px) {
  .bp-body {
    padding: 20px 16px 32px;
  }
  .bp-row {
    flex-direction: column;
    align-items: stretch;
    gap: 6px;
  }
  .bp-row > label {
    width: auto;
  }
}
</style>
