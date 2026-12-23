<script setup lang="ts">
import { t, lang } from '../lib/i18n'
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
  setPairingEnabled,
  saveTunnelUrl,
  loadTunnel,
  toggleTunnel,
  type PairReq,
  type TrustedDevice,
  type TunnelInfo,
} from '../lib/api'
import { dropWatched } from '../lib/pairwatch'
import UiSwitch from './ui/UiSwitch.vue'
import { copyText } from '../lib/clipboard'

/**
 * 手机连接 / 远程控制面板（远程控制整页与右面板「手机」页共用）。
 * 扫码配对 v2：二维码只带一次性加入码（不含口令）→ 手机显示 4 位确认码 →
 * 这里核对后点「允许」签发设备令牌；已信任设备可随时吊销。
 * 公网走 Sakura TCP 隧道 → 本地 8443 HTTPS：TLS 端到端，中转节点看不到内容。
 */

const info = ref<ServerInfo | null>(null)
const join = ref<{ code: string; expiresAt: number } | null>(null)
const nowSec = ref(Date.now())
const reqs = ref<PairReq[]>([])
const devices = ref<TrustedDevice[]>([])
const pairingEnabled = ref(true)
const tunnelUrl = ref('')
const copied = ref(false)
const showCert = ref(false)
const revokingId = ref('')
const tunnel = ref<TunnelInfo | null>(null)
let revokeTimer: ReturnType<typeof setTimeout> | null = null
let tickTimer: ReturnType<typeof setInterval> | null = null
let reqTimer: ReturnType<typeof setInterval> | null = null
let devTimer: ReturnType<typeof setInterval> | null = null

/** 连接地址候选：公网隧道（端到端）→ 局域网 HTTPS → 局域网 HTTP → 当前页面 */
const baseList = computed(() => {
  const out: { key: string; label: string; url: string }[] = []
  const pu = (info.value?.public_url || '').trim().replace(/\/+$/, '')
  if (pu && /^https?:\/\//i.test(pu)) out.push({ key: 'pub', label: t('公网 · 端到端加密'), url: pu })
  for (const u of info.value?.lan_https || []) out.push({ key: 'lanh:' + u, label: t('局域网 · 加密'), url: u })
  for (const u of info.value?.lan || []) out.push({ key: 'lan:' + u, label: t('局域网'), url: u })
  const local = /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(location.hostname)
  if (!local && !location.host.startsWith('127.') && !location.host.startsWith('localhost')) {
    out.push({ key: 'origin', label: t('当前页面'), url: location.origin })
  }
  return out
})
const baseKey = ref('')
const activeBase = computed(() => {
  const list = baseList.value
  if (baseKey.value && list.some((b) => b.key === baseKey.value)) return list.find((b) => b.key === baseKey.value)!
  return list[0] || null
})

/** 手机扫码打开的链接：只带一次性加入码，不带任何口令；#ws 直达工作区面板 */
const pairUrl = computed(() =>
  activeBase.value && join.value ? activeBase.value.url + '/?join=' + join.value.code + '#ws' : '',
)
const qrSrc = computed(() =>
  pairUrl.value ? withToken('/api/qr?text=' + encodeURIComponent(pairUrl.value) + '&box=8') : '',
)
const certUrl = computed(() => (activeBase.value ? activeBase.value.url + '/ios.mobileconfig' : ''))
const certQrSrc = computed(() =>
  certUrl.value ? withToken('/api/qr?text=' + encodeURIComponent(certUrl.value) + '&box=6') : '',
)

const joinLeft = computed(() =>
  join.value ? Math.max(0, Math.round((join.value.expiresAt - nowSec.value) / 1000)) : 0,
)
const joinLeftText = computed(() => {
  const s = joinLeft.value
  return s > 0 ? t('{m}:{s} 后过期', { m: String(Math.floor(s / 60)), s: String(s % 60).padStart(2, '0') }) : t('已过期')
})
const statusText = computed(() => {
  if (reqs.value.length) return ''
  if (!join.value) return t('正在获取加入码…')
  if (joinLeft.value <= 0) return t('加入码过期，正在重新生成…')
  return t('等待扫码')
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
  if (i) {
    pairingEnabled.value = i.pairing_enabled !== false
    if (!tunnelUrl.value.trim()) tunnelUrl.value = (i.public_url || '').trim()
  }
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
    toast(t('已允许 {name} 连接', { name: r.name }), 2600)
    void refreshDevices()
    void refreshReqs()
  } else {
    toast(t('操作失败，可能已超时'), 3200)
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
    toast(next ? t('已允许新手机配对') : t('已关闭配对：扫码会提示不可用'))
  }
}

async function refreshTunnel() {
  tunnel.value = await loadTunnel()
}

async function onToggleTunnel() {
  if (!tunnel.value) return
  const next = !tunnel.value.on
  const r = await toggleTunnel(next)
  if (r) {
    const extra = r.msg && r.msg !== '已启动' && r.msg !== '已停止' ? t('：{msg}', { msg: r.msg }) : ''
    toast((next ? t('远程通道已开启') : t('远程通道已停止')) + extra, 3600)
    await refreshTunnel()
  } else {
    toast(t('操作失败'), 3000)
  }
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
    toast(t('已移除 {name}，它的令牌已失效', { name: d.name }))
    void refreshDevices()
  }
}

async function saveTunnel() {
  const url = tunnelUrl.value.trim().replace(/\/+$/, '')
  const r = await saveTunnelUrl(url)
  if (r.ok) {
    toast(url ? t('隧道地址已保存，HTTPS 证书几秒内自动更新') : t('隧道地址已清空'), 3200)
    await refreshInfo()
    await generateCode()
  } else {
    toast(r.error || t('保存失败'), 3600)
  }
}

async function copyUrl() {
  if (!pairUrl.value) return
  try {
    await copyText(pairUrl.value)
    copied.value = true
    setTimeout(() => (copied.value = false), 1500)
    toast(t('链接已复制'))
  } catch {
    toast(t('复制失败，请手动选择'))
  }
}

function addedText(d: TrustedDevice) {
  try {
    return new Date(d.added * 1000).toLocaleDateString(lang.value === 'zh' ? 'zh-CN' : 'en-US')
  } catch {
    return ''
  }
}

onMounted(() => {
  void refreshInfo()
  void generateCode()
  void refreshReqs()
  void refreshDevices()
  void refreshTunnel()
  tickTimer = setInterval(() => {
    nowSec.value = Date.now()
    // 没有加入码（首次领取失败）或已过期都自动补领；手动点「重新生成」强制刷新
    if (!join.value || nowSec.value >= join.value.expiresAt) void generateCode()
  }, 1000)
  reqTimer = setInterval(() => void refreshReqs(), 3000)
  devTimer = setInterval(() => {
    void refreshDevices()
    void refreshInfo()
    void refreshTunnel()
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
  <div class="pair-box">
    <p class="pair-lead">
      {{ t('用手机「相机 / 微信扫一扫」扫码连接这台电脑。二维码') }}<b>{{ t('不含访问口令') }}</b>{{ t('——手机会显示 4 位确认码， 你在这台电脑上核对一致再点「允许」，之后随时可以移除这台手机。 手机') }}<b>{{ t('用流量或不在同一 Wi-Fi') }}</b> {{ t('时，必须扫「公网 · 端到端加密」的码，局域网码扫了也打不开。') }}
    </p>

    <div class="pair-card">
      <div v-if="baseList.length" class="pair-bases">
        <button
          v-for="b in baseList"
          :key="b.key"
          class="pair-chip"
          :class="{ on: activeBase?.key === b.key }"
          @click="baseKey = b.key"
        >
          {{ b.label }}
        </button>
      </div>
      <div v-if="activeBase?.key === 'pub'" class="pair-row">
        <input
          v-model="tunnelUrl"
          type="text"
          :placeholder="t('Sakura TCP 隧道地址，如 https://xxx.natfrp.cloud:26381')"
          autocapitalize="off"
          spellcheck="false"
        />
        <button class="pair-mini" @click="saveTunnel">{{ t('保存') }}</button>
      </div>
      <div v-if="activeBase?.key === 'pub'" class="pair-note">
        {{ t('端到端加密：手机到这台电脑全程 TLS，Sakura 中转节点只转发密文，看不到对话和文件。 隧道用 TCP 类型、本地端口 8443。') }}
      </div>

      <img v-if="qrSrc" class="pair-qr" :src="qrSrc" :alt="t('配对二维码')" />
      <div v-else class="pair-none">
        {{ t('还没有可用地址：局域网扫码需手机与电脑连同一 Wi-Fi；远程请先在 Sakura 面板建 TCP 隧道（本地端口 8443），把地址填到上面的「公网」。') }}
      </div>
      <div class="pair-url">{{ pairUrl }}</div>
      <div v-if="join" class="pair-codewrap">
        <span class="pair-code">{{ join.code }}</span>
        <span class="pair-exp" :class="{ stale: joinLeft <= 0 }">{{ joinLeftText }}</span>
      </div>
      <div class="pair-row">
        <button class="pair-mini" @click="generateCode(true)">{{ t('重新生成') }}</button>
        <button class="pair-mini" @click="copyUrl">{{ copied ? t('已复制') : t('复制链接') }}</button>
        <button class="pair-mini" @click="showCert = !showCert">{{ t('手机装证书') }}</button>
      </div>
      <div v-if="statusText" class="pair-status">{{ statusText }}</div>

      <div v-if="showCert" class="pair-cert">
        <img v-if="certQrSrc" class="pair-qr sm" :src="certQrSrc" :alt="t('证书下载二维码')" />
        <ol>
          <li>{{ t('手机扫这个码（或直接访问') }} <b>{{ t('局域网加密地址/ios.mobileconfig') }}</b>{{ t('），允许下载描述文件') }}</li>
          <li>{{ t('设置 → 通用 → VPN 与设备管理 → 安装「AI语音助手 根证书」') }}</li>
          <li>{{ t('设置 → 通用 → 关于本机 →') }} <b>{{ t('证书信任设置') }}</b> {{ t('→ 打开完全信任开关') }}</li>
        </ol>
        <div class="pair-note">{{ t('装一次即可（换隧道域名不用重装）。安卓：设置里搜「证书」安装 CA 证书，Chrome 信任。') }}</div>
      </div>
    </div>

    <div v-if="reqs.length" class="pair-card warn">
      <div class="pair-sec">{{ t('待确认的连接请求') }}</div>
      <div v-for="r in reqs" :key="r.req_id" class="pair-req">
        <div class="rq-main">
          <div class="rq-name">{{ r.name }} <span class="rq-pf">{{ r.platform }}</span></div>
          <div class="rq-hint">{{ t('请核对手机屏幕上的确认码') }}</div>
        </div>
        <div class="rq-confirm">{{ r.confirm }}</div>
        <div class="rq-acts">
          <button class="pair-mini allow" @click="allow(r)">{{ t('允许') }}</button>
          <button class="pair-mini" @click="deny(r)">{{ t('拒绝') }}</button>
        </div>
      </div>
    </div>

    <div class="pair-card">
      <div class="pair-switchrow">
        <div class="sw-txt">
          <div class="sw-t">{{ t('允许新手机配对') }}</div>
          <div class="sw-s">{{ t('关闭后扫码会提示「已关闭」，已连上的不受影响') }}</div>
        </div>
        <UiSwitch :model-value="pairingEnabled" @update:model-value="togglePairing" />
      </div>

      <div class="pair-div"></div>

      <div class="pair-switchrow">
        <div class="sw-txt">
          <div class="sw-t">{{ t('远程通道') }}<span class="ch-dot" :class="{ on: !!tunnel?.running }"></span></div>
          <div class="sw-s">{{ t('手机用流量 / 外网访问靠它；只在家用同一 Wi-Fi 可以关掉') }}</div>
        </div>
        <UiSwitch :model-value="!!tunnel?.on" @update:model-value="onToggleTunnel" />
      </div>
      <div class="pair-note">
        {{ tunnel?.running ? t('frpc 运行中：手机随时能从「公网」地址访问这台电脑。') : t('已停止：手机暂时无法从公网访问。') }}
        {{ t('手机扫码批准后会自动帮你打开。') }}
      </div>

      <div class="pair-sec">{{ t('已信任设备') }}</div>
      <div v-if="devices.length" class="pair-devs">
        <div v-for="d in devices" :key="d.id" class="pair-dev">
          <span class="dot" :class="{ on: d.online }"></span>
          <div class="dv-main">
            <div class="n">{{ d.name }} <span class="s">{{ d.online ? t('在线') : t('离线') }} · {{ t('{date} 添加', { date: addedText(d) }) }}</span></div>
          </div>
          <button class="pair-mini danger" @click="revokeDevice(d)">
            {{ revokingId === d.id ? t('确认移除？') : t('移除') }}
          </button>
        </div>
      </div>
      <div v-else class="pair-empty">{{ t('还没有已信任的设备。手机扫码并在电脑上点「允许」后会出现在这里。') }}</div>
    </div>

    <div class="pair-guide">
      <div class="pg-title">{{ t('装成 APP（推荐）') }}</div>
      <ol>
        <li>{{ t('手机扫码，浏览器打开后') }}<b>{{ t('核对确认码') }}</b>{{ t('，在这台电脑上点「允许」') }}</li>
        <li>{{ t('浏览器菜单选') }}<b>{{ t('「添加到主屏幕」') }}</b>{{ t('（iPhone：Safari 分享按钮；安卓：Chrome 菜单 → 安装应用）') }}</li>
        <li>{{ t('以后') }}<b>{{ t('从主屏图标进入') }}</b>{{ t('：全屏、无地址栏，还支持消息推送') }}</li>
        <li>{{ t('关联电脑文件夹：进入 APP 后点') }}<b>{{ t('「文件 → 扫一扫」') }}</b>{{ t('，扫这里的码绑定工作区') }}</li>
      </ol>
      <div class="pg-note">
        {{ t('iPhone 系统限制：扫二维码永远先落在浏览器，正确姿势是「先进 APP 再扫码关联」；安卓装成 WebAPK 后链接自动进 APP。 远程语音输入必须走 HTTPS，所以远程请扫「公网 · 端到端加密」的码。') }}
      </div>
    </div>

    <p class="pair-tip">
      {{ t('安全说明：连接地址走') }} <b>{{ t('TCP 隧道 + 本地 HTTPS') }}</b>{{ t('，对话、语音、文件全程端到端加密，中转节点看不到内容； 每台手机有独立令牌，泄露了在这台电脑上点「移除」即可，不用换总口令。') }}
    </p>
  </div>
</template>

<style scoped>
.pair-box {
  padding: 4px 16px 20px;
}
.pair-lead {
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--txt-dim);
  margin: 0 0 10px;
}
.pair-card {
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 12px;
  background: var(--surface);
  margin: 0 0 10px;
}
.pair-card.warn {
  border-color: rgba(var(--accent-rgb), 0.5);
}
.pair-bases {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 10px;
}
.pair-chip {
  height: 26px;
  padding: 0 11px;
  border-radius: 13px;
  font-size: 12px;
  color: var(--txt-dim);
  background: var(--surface-2);
  border: 1px solid var(--line);
}
.pair-chip.on {
  background: var(--accent);
  color: #fff;
  font-weight: 600;
  border-color: transparent;
}
.pair-row {
  display: flex;
  gap: 6px;
  margin: 8px 0;
}
.pair-row input {
  flex: 1;
  min-width: 0;
  height: 32px;
  padding: 0 10px;
  border-radius: 8px;
  font-size: 12.5px;
  color: var(--txt);
  background: var(--surface-2);
  border: 1px solid var(--line);
  outline: none;
}
.pair-mini {
  flex: none;
  height: 32px;
  padding: 0 14px;
  border-radius: 8px;
  font-size: 12.5px;
  color: var(--txt);
  background: var(--surface-2);
  border: 1px solid var(--line);
}
.pair-mini:hover {
  background: var(--bg-soft);
}
.pair-mini.allow {
  background: var(--accent);
  color: #fff;
  border-color: transparent;
  font-weight: 600;
}
.pair-mini.danger {
  color: #e5645a;
}
.pair-note {
  font-size: 11px;
  line-height: 1.6;
  color: var(--txt-faint);
  margin: 6px 0;
}
.pair-qr {
  width: 190px;
  height: 190px;
  display: block;
  margin: 6px auto 4px;
  background: #fff;
  border-radius: 10px;
  padding: 8px;
}
.pair-qr.sm {
  width: 130px;
  height: 130px;
}
.pair-none {
  font-size: 12px;
  line-height: 1.6;
  color: var(--txt-faint);
  border: 1px dashed var(--line);
  border-radius: 10px;
  padding: 12px;
  margin: 6px 0;
}
.pair-url {
  font-size: 11px;
  color: var(--txt-faint);
  word-break: break-all;
  text-align: center;
  margin: 2px 0 4px;
}
.pair-codewrap {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  margin: 4px 0;
}
.pair-code {
  font-size: 18px;
  font-weight: 700;
  letter-spacing: 0.25em;
  color: var(--txt);
  font-variant-numeric: tabular-nums;
}
.pair-exp {
  font-size: 11px;
  color: var(--txt-faint);
}
.pair-exp.stale {
  color: #e5645a;
}
.pair-status {
  text-align: center;
  font-size: 12px;
  color: var(--txt-dim);
  margin-top: 4px;
}
.pair-cert {
  border-top: 1px dashed var(--line);
  margin-top: 10px;
  padding-top: 10px;
}
.pair-cert ol {
  margin: 8px 0;
  padding-left: 18px;
  font-size: 12px;
  line-height: 1.7;
  color: var(--txt-dim);
}
.pair-cert ol b {
  color: var(--txt);
}
.pair-sec {
  font-size: 11px;
  letter-spacing: 0.08em;
  color: var(--txt-faint);
  margin: 4px 0 8px;
}
.pair-req {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  margin-bottom: 8px;
}
.rq-main {
  flex: 1;
  min-width: 0;
}
.rq-name {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--txt);
}
.rq-pf {
  font-size: 11px;
  font-weight: 400;
  color: var(--txt-faint);
}
.rq-hint {
  font-size: 11px;
  color: var(--txt-faint);
  margin-top: 2px;
}
.rq-confirm {
  flex: none;
  font-size: 24px;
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
.pair-switchrow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.sw-t {
  font-size: 13px;
  color: var(--txt);
  font-weight: 600;
}
.sw-s {
  font-size: 11px;
  color: var(--txt-faint);
  margin-top: 2px;
}
/* 开关统一用 UiSwitch */
.pair-div {
  border-top: 1px dashed var(--line);
  margin: 12px 0;
}
.ch-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  margin-left: 7px;
  background: var(--txt-faint);
  opacity: 0.5;
  vertical-align: 1px;
}
.ch-dot.on {
  background: var(--accent);
  opacity: 1;
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb), 0.15);
}
.pair-devs {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.pair-dev {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 40px;
  padding: 4px 12px;
  border-radius: 10px;
  background: var(--surface-2);
  border: 1px solid var(--line);
}
.pair-dev .dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--txt-faint);
  opacity: 0.5;
}
.pair-dev .dot.on {
  background: var(--accent);
  opacity: 1;
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb), 0.15);
}
.dv-main {
  flex: 1;
  min-width: 0;
}
.pair-dev .n {
  font-size: 13px;
  color: var(--txt);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pair-dev .n .s {
  font-size: 11px;
  color: var(--txt-faint);
}
.pair-empty {
  font-size: 12px;
  color: var(--txt-faint);
  padding: 6px 2px;
}
.pair-guide {
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 10px 12px;
  background: var(--surface);
  margin: 0 0 10px;
}
.pg-title {
  font-weight: 600;
  font-size: 12.5px;
  color: var(--txt);
  margin-bottom: 6px;
}
.pair-guide ol {
  margin: 0 0 6px;
  padding-left: 18px;
  font-size: 12px;
  line-height: 1.7;
  color: var(--txt-dim);
}
.pair-guide ol b {
  color: var(--txt);
}
.pg-note {
  font-size: 11px;
  line-height: 1.6;
  color: var(--txt-faint);
  border-top: 1px dashed var(--line);
  padding-top: 6px;
}
.pair-tip {
  font-size: 11.5px;
  line-height: 1.65;
  color: var(--txt-faint);
  margin-top: 10px;
}
.pair-tip b {
  color: var(--txt-dim);
}
</style>
