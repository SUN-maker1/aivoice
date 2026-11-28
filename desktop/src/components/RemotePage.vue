<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { toast } from '../lib/state'
import {
  loadServerInfo,
  withToken,
  type ServerInfo,
  newJoinCode,
  listPairRequests,
  approvePairReq,
  denyPairReq,
  listTrustedDevices,
  revokeTrustedDevice,
  renameTrustedDevice,
  setPairingEnabled,
  type PairReq,
  type TrustedDevice,
} from '../lib/api'
import { dropWatched } from '../lib/pairwatch'
import { closeRemotePage } from '../lib/shell'
import { dayLabel, timeLabel } from '../lib/time'
import Icon from './Icon.vue'

/**
 * 中心视图「远程控制」整页（AutoClaw 式）：侧栏点「手机连接」进入，再点返回对话。
 * 二维码只带一次性加入码 → 手机显示配对码 → 这里核对后点「信任」签发设备令牌；
 * 已信任设备可改名、看最近使用、移除。
 */

const info = ref<ServerInfo | null>(null)
const join = ref<{ code: string; expiresAt: number } | null>(null)
const nowSec = ref(Date.now())
const reqs = ref<PairReq[]>([])
const devices = ref<TrustedDevice[]>([])
const pairingEnabled = ref(true)
const copied = ref(false)
const revokingId = ref('')
const editingId = ref('')
const editingName = ref('')
let revokeTimer: ReturnType<typeof setTimeout> | null = null
let tickTimer: ReturnType<typeof setInterval> | null = null
let reqTimer: ReturnType<typeof setInterval> | null = null
let devTimer: ReturnType<typeof setInterval> | null = null

/** 手机要打开的地址：优先公网隧道（手机用流量也能连），其次局域网加密 / 局域网 */
const activeBase = computed(() => {
  const pu = (info.value?.public_url || '').trim().replace(/\/+$/, '')
  if (pu && /^https?:\/\//i.test(pu)) return pu
  if (info.value?.lan_https?.length) return info.value.lan_https[0]
  if (info.value?.lan?.length) return info.value.lan[0]
  return location.origin
})

/** 扫码链接：只带一次性加入码，不带任何口令；#ws 直达工作区面板 */
const pairUrl = computed(() => (join.value ? activeBase.value + '/?join=' + join.value.code + '#ws' : ''))
const qrSrc = computed(() =>
  pairUrl.value ? withToken('/api/qr?text=' + encodeURIComponent(pairUrl.value) + '&box=8') : '',
)

const joinLeft = computed(() =>
  join.value ? Math.max(0, Math.round((join.value.expiresAt - nowSec.value) / 1000)) : 0,
)
const joinLeftText = computed(() => {
  const s = joinLeft.value
  return s > 0 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} 后过期` : '已过期'
})
/** 配对码四位分组显示（5137 8562） */
const codeGrouped = computed(() => (join.value?.code || '').replace(/(\d{4})(?=\d)/g, '$1 '))
const statusText = computed(() => {
  if (reqs.value.length) return ''
  if (!join.value) return '正在获取配对码…'
  if (joinLeft.value <= 0) return '配对码已过期，正在重新生成…'
  return '等待扫码'
})

let lastCodeTry = 0
async function generateCode(force = false) {
  // 服务重启/网络抖动导致首次领取失败时自动补领：最少间隔 3 秒，避免刷接口
  const now = Date.now()
  if (!force && now - lastCodeTry < 3000) return
  lastCodeTry = now
  const j = await newJoinCode()
  if (j?.code) join.value = { code: j.code, expiresAt: Date.now() + j.expires_in * 1000 }
}

async function refreshInfo() {
  const i = await loadServerInfo()
  info.value = i
  if (i) pairingEnabled.value = i.pairing_enabled !== false
}

async function refreshReqs() {
  reqs.value = await listPairRequests()
}

async function refreshDevices() {
  devices.value = await listTrustedDevices()
}

async function allow(r: PairReq) {
  const ok = await approvePairReq(r.req_id)
  dropWatched(r.req_id)
  if (ok) {
    toast('已信任 ' + r.name + '，它现在可以直接连接', 3000)
    void refreshDevices()
    void refreshReqs()
  } else {
    toast('操作失败，可能已超时', 3200)
    void refreshReqs()
  }
}

async function deny(r: PairReq) {
  await denyPairReq(r.req_id)
  dropWatched(r.req_id)
  void refreshReqs()
}

async function togglePairing() {
  const next = !pairingEnabled.value
  if (await setPairingEnabled(next)) {
    pairingEnabled.value = next
    toast(next ? '已允许新手机配对' : '已关闭配对：扫码会提示不可用')
  }
}

/* ---------------- 设备管理：改名 / 最近使用 / 移除 ---------------- */

function startRename(d: TrustedDevice) {
  editingId.value = d.id
  editingName.value = d.name
}

function cancelRename() {
  editingId.value = ''
  editingName.value = ''
}

async function saveRename(d: TrustedDevice) {
  const name = editingName.value.trim()
  if (!name || name === d.name) {
    cancelRename()
    return
  }
  if (await renameTrustedDevice(d.id, name)) {
    toast('已改名为「' + name + '」')
    cancelRename()
    void refreshDevices()
  } else {
    toast('改名失败，请重试', 3000)
  }
}

function lastUsedText(d: TrustedDevice) {
  if (!d.last) return '还没连过'
  return `${dayLabel(d.last)} ${timeLabel(d.last)}`
}

/** 移除设备：再点一次确认（3 秒内），防止误删 */
async function revokeDevice(d: TrustedDevice) {
  if (revokingId.value !== d.id) {
    revokingId.value = d.id
    if (revokeTimer) clearTimeout(revokeTimer)
    revokeTimer = setTimeout(() => (revokingId.value = ''), 3000)
    return
  }
  if (revokeTimer) clearTimeout(revokeTimer)
  revokingId.value = ''
  if (await revokeTrustedDevice(d.id)) {
    toast('已移除 ' + d.name + '，它的令牌已失效')
    void refreshDevices()
  }
}

async function copyUrl() {
  if (!pairUrl.value) return
  try {
    await navigator.clipboard.writeText(pairUrl.value)
    copied.value = true
    setTimeout(() => (copied.value = false), 1500)
    toast('链接已复制')
  } catch {
    toast('复制失败，请手动选择')
  }
}

onMounted(() => {
  void refreshInfo()
  void generateCode()
  void refreshReqs()
  void refreshDevices()
  tickTimer = setInterval(() => {
    nowSec.value = Date.now()
    // 没有配对码（首次领取失败）或已过期都自动补领；手动点「重新生成」强制刷新
    if (!join.value || nowSec.value >= join.value.expiresAt) void generateCode()
  }, 1000)
  reqTimer = setInterval(() => void refreshReqs(), 3000)
  devTimer = setInterval(() => {
    void refreshDevices()
    void refreshInfo()
  }, 15000)
})
onUnmounted(() => {
  if (tickTimer) clearInterval(tickTimer)
  if (reqTimer) clearInterval(reqTimer)
  if (devTimer) clearInterval(devTimer)
  if (revokeTimer) clearTimeout(revokeTimer)
})
</script>

<template>
  <div class="rp-wrap">
    <div class="rp-body">
      <header class="rp-head">
        <button class="rp-back" title="返回对话" @click="closeRemotePage">
          <Icon name="chevron-right" :size="16" />
        </button>
        <div class="rp-head-txt">
          <h1>远程控制</h1>
          <p class="rp-lead">在手机上查看进度、发消息、处理审批。手机相机扫码连接，不用装 App。</p>
        </div>
      </header>

      <!-- 扫码配对 -->
      <section class="rp-card">
        <div class="rp-pair-main">
          <img v-if="qrSrc" class="rp-qr" :src="qrSrc" alt="配对二维码" />
          <div class="rp-pair-side">
            <div class="rp-stitle">用手机扫码连接</div>
            <p class="rp-shint">
              手机相机扫一下，网页直接打开，不用装 App。新手机第一次连接，需要在这台电脑上点「允许」。
            </p>
            <div v-if="join" class="rp-code-row">
              <span class="rp-code">{{ codeGrouped }}</span>
              <span class="rp-exp" :class="{ stale: joinLeft <= 0 }">{{ joinLeftText }}</span>
            </div>
            <div class="rp-acts">
              <button class="rp-mini" @click="generateCode(true)"><Icon name="refresh" :size="13" /> 重新生成</button>
              <button class="rp-mini" @click="copyUrl"><Icon name="copy" :size="13" /> {{ copied ? '已复制' : '复制链接' }}</button>
            </div>
            <div v-if="statusText" class="rp-status">{{ statusText }}</div>
          </div>
        </div>
      </section>

      <!-- 待确认请求：核对配对码后决定是否信任 -->
      <section v-if="reqs.length" class="rp-card warn">
        <div class="rp-sec-t">待确认的连接请求</div>
        <div v-for="r in reqs" :key="r.req_id" class="rp-req">
          <div class="rq-main">
            <div class="rq-name">{{ r.name }} <span class="rq-pf">{{ r.platform }}</span></div>
            <div class="rq-hint">核对手机屏幕上显示的配对码，一致再点「信任」</div>
          </div>
          <div class="rq-confirm">{{ r.confirm }}</div>
          <div class="rq-acts">
            <button class="rp-mini allow" @click="allow(r)">信任</button>
            <button class="rp-mini" @click="deny(r)">拒绝</button>
          </div>
        </div>
      </section>

      <!-- 总开关 -->
      <section class="rp-card">
        <div class="rp-switchrow">
          <div class="sw-txt">
            <div class="sw-t">允许手机远程控制</div>
            <div class="sw-s">关闭后新手机无法配对，已连接的设备不受影响</div>
          </div>
          <button class="rp-switch" :class="{ on: pairingEnabled }" @click="togglePairing">
            <span class="knob"></span>
          </button>
        </div>
      </section>

      <!-- 已连接的手机 -->
      <section class="rp-card">
        <div class="rp-sec-t">已连接的手机</div>
        <div v-if="devices.length" class="rp-devs">
          <div v-for="d in devices" :key="d.id" class="rp-dev">
            <Icon class="dev-ico" name="phone" :size="16" />
            <div class="dv-main">
              <div v-if="editingId !== d.id" class="dv-name">
                <span class="n">{{ d.name }}</span>
                <button class="dv-act" title="改名" @click="startRename(d)"><Icon name="edit" :size="13" /></button>
              </div>
              <div v-else class="dv-edit">
                <input
                  v-model="editingName"
                  maxlength="40"
                  @keydown.enter="saveRename(d)"
                  @keydown.esc="cancelRename"
                />
                <button class="dv-act ok" title="保存" @click="saveRename(d)"><Icon name="check" :size="13" /></button>
                <button class="dv-act" title="取消" @click="cancelRename"><Icon name="close" :size="13" /></button>
              </div>
              <div class="dv-meta">
                <span class="dot" :class="{ on: d.online }"></span>
                最近使用 {{ lastUsedText(d) }}
              </div>
            </div>
            <button class="rp-mini danger" @click="revokeDevice(d)">
              {{ revokingId === d.id ? '确认移除？' : '移除' }}
            </button>
          </div>
        </div>
        <div v-else class="rp-empty">还没有已连接的手机。手机扫码并在这台电脑上点「信任」后会出现在这里。</div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.rp-wrap {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  background: var(--bg);
}
.rp-body {
  max-width: 860px;
  margin: 0 auto;
  padding: 28px 28px 40px;
}

/* 头部 */
.rp-head {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 22px;
}
.rp-back {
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
.rp-back:hover {
  color: var(--txt);
  background: var(--surface-2);
}
.rp-back :deep(svg) {
  transform: rotate(180deg);
}
.rp-head h1 {
  margin: 0;
  font-size: 22px;
  font-weight: 700;
  letter-spacing: -0.2px;
  color: var(--txt);
}
.rp-lead {
  margin: 6px 0 0;
  font-size: 13px;
  color: var(--txt-dim);
}

/* 卡片 */
.rp-card {
  border: 1px solid var(--line);
  border-radius: 14px;
  padding: 18px;
  background: var(--surface);
  margin-bottom: 14px;
}
.rp-card.warn {
  border-color: rgba(var(--accent-rgb), 0.5);
}
.rp-sec-t {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.05em;
  color: var(--txt-faint);
  margin-bottom: 12px;
}

/* 二维码 + 配对码区 */
.rp-pair-main {
  display: flex;
  gap: 22px;
  align-items: flex-start;
}
.rp-qr {
  flex: none;
  width: 200px;
  height: 200px;
  display: block;
  background: #fff;
  border-radius: 12px;
  padding: 8px;
}
.rp-pair-side {
  flex: 1;
  min-width: 0;
  padding-top: 4px;
}
.rp-stitle {
  font-size: 16px;
  font-weight: 650;
  color: var(--txt);
}
.rp-shint {
  margin: 8px 0 14px;
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--txt-dim);
}
.rp-code-row {
  display: flex;
  align-items: baseline;
  gap: 12px;
  margin: 6px 0 12px;
}
.rp-code {
  font-size: 26px;
  font-weight: 700;
  letter-spacing: 0.22em;
  color: var(--txt);
  font-variant-numeric: tabular-nums;
}
.rp-exp {
  font-size: 12px;
  color: var(--txt-faint);
}
.rp-exp.stale {
  color: #e5645a;
}
.rp-acts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.rp-acts .rp-mini {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.rp-status {
  margin-top: 10px;
  font-size: 12px;
  color: var(--txt-dim);
}

/* 小按钮 */
.rp-mini {
  flex: none;
  height: 32px;
  padding: 0 14px;
  border-radius: 8px;
  font-size: 12.5px;
  color: var(--txt);
  background: var(--surface-2);
  border: 1px solid var(--line);
}
.rp-mini:hover {
  background: var(--bg-soft);
}
.rp-mini.allow {
  background: var(--accent);
  color: #fff;
  border-color: transparent;
  font-weight: 600;
}
.rp-mini.danger {
  color: #e5645a;
}

/* 待确认请求 */
.rp-req {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  margin-bottom: 8px;
}
.rp-req:last-child {
  margin-bottom: 0;
}
.rq-main {
  flex: 1;
  min-width: 0;
}
.rq-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--txt);
}
.rq-pf {
  font-size: 11px;
  font-weight: 400;
  color: var(--txt-faint);
  margin-left: 4px;
}
.rq-hint {
  font-size: 11.5px;
  color: var(--txt-faint);
  margin-top: 3px;
}
.rq-confirm {
  flex: none;
  font-size: 26px;
  font-weight: 700;
  letter-spacing: 0.18em;
  color: var(--accent);
  font-variant-numeric: tabular-nums;
}
.rq-acts {
  flex: none;
  display: flex;
  gap: 6px;
}

/* 开关 */
.rp-switchrow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.sw-t {
  font-size: 13.5px;
  color: var(--txt);
  font-weight: 600;
}
.sw-s {
  font-size: 11.5px;
  color: var(--txt-faint);
  margin-top: 3px;
}
.rp-switch {
  flex: none;
  width: 42px;
  height: 24px;
  border-radius: 12px;
  border: 1px solid var(--line);
  background: var(--surface-2);
  position: relative;
  padding: 0;
}
.rp-switch .knob {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--txt-faint);
  transition: all 0.18s ease;
}
.rp-switch.on {
  background: var(--accent);
  border-color: transparent;
}
.rp-switch.on .knob {
  left: 20px;
  background: #fff;
}

/* 已连接设备 */
.rp-devs {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.rp-dev {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 52px;
  padding: 8px 14px;
  border-radius: 10px;
  background: var(--surface-2);
  border: 1px solid var(--line);
}
.dev-ico {
  flex: none;
  color: var(--txt-faint);
}
.dv-main {
  flex: 1;
  min-width: 0;
}
.dv-name {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.dv-name .n {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--txt);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dv-act {
  flex: none;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-faint);
  opacity: 0;
  transition: opacity 0.12s ease;
}
.rp-dev:hover .dv-act,
.dv-edit .dv-act {
  opacity: 1;
}
.dv-act:hover {
  background: rgba(var(--w-rgb), 0.1);
  color: var(--txt);
}
.dv-act.ok {
  color: var(--accent-text);
  opacity: 1;
}
.dv-edit {
  display: flex;
  align-items: center;
  gap: 6px;
}
.dv-edit input {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border-radius: 7px;
  font-size: 13px;
  color: var(--txt);
  background: var(--surface);
  border: 1px solid rgba(var(--accent-rgb), 0.5);
  outline: none;
}
.dv-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 3px;
  font-size: 11.5px;
  color: var(--txt-faint);
}
.dv-meta .dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--txt-faint);
  opacity: 0.5;
}
.dv-meta .dot.on {
  background: var(--accent);
  opacity: 1;
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb), 0.15);
}
.rp-empty {
  font-size: 12.5px;
  color: var(--txt-faint);
  padding: 4px 2px;
}

@media (max-width: 720px) {
  .rp-body {
    padding: 20px 16px 32px;
  }
  .rp-pair-main {
    flex-direction: column;
    align-items: center;
  }
  .rp-pair-side {
    width: 100%;
  }
}
</style>
