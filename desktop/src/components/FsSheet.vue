<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { ui, toast } from '../lib/state'
import { closeFsSheet, loadFileShares, addFileShare, delFileShare, loadServerInfo, withToken, type FileShare } from '../lib/api'
import { useSheetDrag } from '../lib/sheetDrag'

const shares = ref<FileShare[]>([])
const loading = ref(false)
const addForm = reactive({ path: '', note: '' })
const adding = ref(false)
const confirmDel = ref('')
let confirmTimer: ReturnType<typeof setTimeout> | null = null

const info = ref<{ lan: string[] } | null>(null)
const qrShare = ref<FileShare | null>(null)
const publicUrl = ref(localStorage.getItem('aivoice.publicUrl') || '')
const copied = ref(false)

function openShare(s: FileShare) {
  window.open(location.origin + '/f/' + s.id, '_blank')
}
const scanning = ref(false)
const videoRef = ref<HTMLVideoElement | null>(null)
const imageInput = ref<HTMLInputElement | null>(null)
let stream: MediaStream | null = null
let rafId = 0

function folderName(path: string) {
  const tail = path.split('\\').pop() || path
  return tail.split('/').pop() || path
}

async function refresh() {
  loading.value = true
  try {
    const [s, i] = await Promise.all([loadFileShares(), loadServerInfo()])
    shares.value = s
    info.value = i
  } finally {
    loading.value = false
  }
}

watch(
  () => ui.fsSheet,
  (open) => {
    if (open) {
      refresh()
      stopScan()
    } else {
      stopScan()
      qrShare.value = null
    }
  },
)

function sheetEl() {
  return document.getElementById('fsSheet')
}
const { down: onHeadDown } = useSheetDrag(sheetEl, closeFsSheet)

/* ---------------- 开放文件夹 ---------------- */
async function addShare() {
  const p = addForm.path.trim()
  if (!p) {
    toast('先填文件夹的完整路径')
    return
  }
  adding.value = true
  try {
    const j = await addFileShare({ path: p, note: addForm.note.trim() })
    if (j.ok) {
      toast('已开放，点「二维码」给手机扫')
      addForm.path = ''
      addForm.note = ''
      qrShare.value = shares.value.find((x) => x.id === j.id) || null
      await refresh()
      const created = shares.value.find((x) => x.id === j.id)
      if (created) qrShare.value = created
    } else {
      toast(j.error || '添加失败', 4600)
    }
  } catch (e: any) {
    toast(e.message || '添加失败', 4600)
  } finally {
    adding.value = false
  }
}

async function del(share: FileShare) {
  if (confirmDel.value !== share.id) {
    confirmDel.value = share.id
    if (confirmTimer) clearTimeout(confirmTimer)
    confirmTimer = setTimeout(() => (confirmDel.value = ''), 3000)
    return
  }
  confirmDel.value = ''
  try {
    await delFileShare(share.id)
    if (qrShare.value?.id === share.id) qrShare.value = null
    toast('已关闭该文件夹的访问')
  } catch (e: any) {
    toast(e.message || '删除失败')
  }
  refresh()
}

function showQr(s: FileShare) {
  qrShare.value = qrShare.value?.id === s.id ? null : s
}

/** 二维码里的链接：局域网 → 公网（隧道）→ 当前页面地址 */
const baseList = computed(() => {
  const out: { key: string; label: string; url: string }[] = []
  for (const u of info.value?.lan || []) out.push({ key: 'lan:' + u, label: '局域网', url: u })
  const pu = publicUrl.value.trim().replace(/\/+$/, '')
  if (pu && /^https?:\/\//i.test(pu)) out.push({ key: 'pub:' + pu, label: '公网', url: pu })
  if (!location.host.startsWith('127.') && !location.host.startsWith('localhost') && !/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(location.hostname)) {
    out.push({ key: 'origin', label: '当前页面', url: location.origin })
  }
  return out
})
const baseKey = ref('')
const activeBase = computed(() => {
  const list = baseList.value
  if (baseKey.value && list.some((b) => b.key === baseKey.value)) return list.find((b) => b.key === baseKey.value)!
  return list[0] || null
})
const qrUrl = computed(() => (qrShare.value && activeBase.value ? activeBase.value.url + '/f/' + qrShare.value.id : ''))
const qrSrc = computed(() => (qrUrl.value ? withToken('/api/qr?text=' + encodeURIComponent(qrUrl.value) + '&box=8') : ''))

function savePublicUrl() {
  localStorage.setItem('aivoice.publicUrl', publicUrl.value.trim())
  toast(publicUrl.value.trim() ? '公网地址已记住' : '公网地址已清空')
}

async function copyUrl() {
  if (!qrUrl.value) return
  try {
    await navigator.clipboard.writeText(qrUrl.value)
    copied.value = true
    setTimeout(() => (copied.value = false), 1500)
    toast('链接已复制')
  } catch {
    toast('复制失败，请手动长按选择')
  }
}

/* ---------------- 扫一扫（手机） ---------------- */
let jsQR: any = null

async function ensureLib() {
  if (!jsQR) {
    const mod: any = await import('jsqr')
    jsQR = mod.default || mod
  }
  return jsQR
}

async function startCamera() {
  try {
    await ensureLib()
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
  } catch (e: any) {
    toast('相机打不开（' + (e?.message || e) + '）。可用「从相册识别」，或直接用系统相机扫码后打开链接。', 5200)
    return
  }
  scanning.value = true
  await new Promise((r) => setTimeout(r, 60))
  const video = videoRef.value
  if (!video) return
  video.srcObject = stream
  video.setAttribute('playsinline', 'true')
  try {
    await video.play()
  } catch {
    /* 自动播放失败也能继续 */
  }
  loop()
}

function loop() {
  if (!scanning.value) return
  const video = videoRef.value
  if (video && video.readyState >= 2 && video.videoWidth) {
    const w = video.videoWidth
    const h = video.videoHeight
    const cv = document.createElement('canvas')
    cv.width = w
    cv.height = h
    const ctx = cv.getContext('2d', { willReadFrequently: true })!
    ctx.drawImage(video, 0, 0, w, h)
    const img = ctx.getImageData(0, 0, w, h)
    let code: { data: string } | null = null
    try {
      code = jsQR(img.data, w, h, { inversionAttempts: 'dontInvert' })
    } catch {
      /* 单帧失败忽略 */
    }
    if (code && code.data) {
      onDecoded(code.data)
      return
    }
  }
  rafId = requestAnimationFrame(loop)
}

async function scanImage(ev: Event) {
  const input = ev.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  try {
    await ensureLib()
    const url = URL.createObjectURL(file)
    const img = new Image()
    await new Promise((res, rej) => {
      img.onload = res
      img.onerror = rej
      img.src = url
    })
    const cv = document.createElement('canvas')
    cv.width = img.naturalWidth
    cv.height = img.naturalHeight
    const ctx = cv.getContext('2d')!
    ctx.drawImage(img, 0, 0)
    const data = ctx.getImageData(0, 0, cv.width, cv.height)
    const code = jsQR(data.data, cv.width, cv.height)
    URL.revokeObjectURL(url)
    if (code && code.data) onDecoded(code.data)
    else {
      toast('这张图里没认出二维码（离远一点拍会更清晰）', 4200)
    }
  } catch (e: any) {
    toast('识别失败：' + (e?.message || e), 4200)
  }
}

function onDecoded(text: string) {
  stopScan()
  navigator.vibrate?.(12)
  const t = text.trim()
  if (/^https?:\/\//i.test(t)) {
    toast('已识别，正在打开…')
    setTimeout(() => {
      location.href = t
    }, 500)
  } else if (/^[0-9a-f]{12}$/.test(t)) {
    location.href = '/f/' + t
  } else {
    toast('识别到：' + t.slice(0, 40), 4600)
  }
}

function stopScan() {
  scanning.value = false
  if (rafId) cancelAnimationFrame(rafId)
  rafId = 0
  if (stream) {
    for (const t of stream.getTracks()) t.stop()
    stream = null
  }
}
</script>

<template>
  <div id="fsSheet" class="sheet" :class="{ open: ui.fsSheet }" :inert="!ui.fsSheet">
    <div class="sheet-head" @pointerdown="onHeadDown">
      <button class="icon-btn" aria-label="关闭" @click="closeFsSheet">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
      <h2>文件访问</h2>
      <span style="width: 40px"></span>
    </div>

    <div class="sheet-body">
      <div class="section-title">扫一扫（手机上用）</div>
      <div class="field">
        <div class="row">
          <button class="mini-btn" @click="startCamera">打开相机扫描</button>
          <button class="mini-btn" @click="imageInput?.click()">从相册识别</button>
          <input ref="imageInput" type="file" accept="image/*" style="display: none" @change="scanImage" />
        </div>
        <div class="hint">对着电脑屏幕上的二维码扫，识别后直接打开那个文件夹的页面。相机需要在 https（隧道地址）下才可用；局域网 http 打开时，请用「从相册识别」或系统相机扫码。</div>
      </div>

      <div class="section-title">开放文件夹（电脑上操作）</div>
      <div class="field">
        <div v-for="s in shares" :key="s.id" class="fs-row" :class="{ off: !s.exists }">
          <div class="fs-line">
            <span class="fs-path" :title="s.path">{{ s.note || folderName(s.path) }}</span>
            <span class="fs-date">{{ s.date }}{{ s.exists ? '' : '（文件夹已不在）' }}</span>
          </div>
          <div class="fs-sub">{{ s.path }}</div>
          <div class="fs-ops">
            <button class="mini-btn" @click="showQr(s)">{{ qrShare?.id === s.id ? '收起' : '二维码' }}</button>
            <button class="mini-btn" :disabled="!s.exists" @click="openShare(s)">打开</button>
            <button class="mini-btn danger" @click="del(s)">{{ confirmDel === s.id ? '确认关闭' : '关闭' }}</button>
          </div>
          <div v-if="qrShare?.id === s.id" class="fs-qr">
            <div v-if="baseList.length" class="fs-bases">
              <button v-for="b in baseList" :key="b.key" :class="{ on: activeBase?.key === b.key }" @click="baseKey = b.key">{{ b.label }}</button>
            </div>
            <div v-if="activeBase?.key === 'pub'" class="row" style="margin-top: 8px">
              <input v-model="publicUrl" type="text" placeholder="公网地址，如 https://xxx.nyat.app:26381" autocapitalize="off" spellcheck="false" @change="savePublicUrl" />
              <button class="mini-btn" @click="savePublicUrl">记住</button>
            </div>
            <img v-if="qrSrc" class="fs-img" :src="qrSrc" alt="二维码" />
            <div class="fs-url">{{ qrUrl }}</div>
            <div class="row">
              <button class="mini-btn" @click="copyUrl">{{ copied ? '已复制' : '复制链接' }}</button>
            </div>
            <div class="hint">手机和电脑在同一 Wi-Fi：扫「局域网」码。在外面：填好公网地址（隧道域名）再扫。链接里带随机分享码，点「关闭」后立即失效。</div>
          </div>
        </div>
        <div v-if="!shares.length && !loading" class="hint">还没有开放的文件夹。填一个完整路径（如 C:\Users\你\Desktop\资料），生成二维码给手机扫。手机上能看到文件列表、预览、下载，还能一键存进第二大脑资料库。</div>
        <div class="stack">
          <input v-model="addForm.path" type="text" placeholder="文件夹完整路径，如 C:\Users\你\Desktop\资料" autocapitalize="off" spellcheck="false" />
          <input v-model="addForm.note" type="text" placeholder="备注（可选），如：给手机看的资料" autocapitalize="off" spellcheck="false" />
          <div class="row">
            <button class="mini-btn" :disabled="adding" @click="addShare">{{ adding ? '添加中…' : '开放并生成二维码' }}</button>
          </div>
        </div>
        <div class="hint">安全提示：只开放具体的文件夹（整盘根目录会被拒绝）；二维码被别人扫到也能访问，用完点「关闭」。</div>
      </div>
    </div>
  </div>

  <Teleport to="body">
    <div v-if="scanning" class="cam-overlay">
      <video ref="videoRef" playsinline muted autoplay></video>
      <div class="cam-frame"></div>
      <div class="cam-tip">对准电脑屏幕上的二维码</div>
      <button class="cam-close" @click="stopScan">停止</button>
    </div>
  </Teleport>
</template>

<style scoped>
.fs-row {
  width: 100%;
  padding: 10px 12px;
  margin-bottom: 10px;
  border-radius: 14px;
  background: var(--surface);
  border: 1px solid var(--line);
}
.fs-row.off {
  opacity: 0.6;
}
.fs-line {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.fs-path {
  font-size: 14px;
  color: var(--txt);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fs-date {
  flex: none;
  font-size: 11px;
  color: var(--txt-faint);
}
.fs-sub {
  margin-top: 3px;
  font-size: 10.5px;
  color: var(--txt-faint);
  word-break: break-all;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.fs-ops {
  display: flex;
  gap: 5px;
  margin-top: 8px;
}
.fs-ops .mini-btn {
  flex: 1;
  padding: 0 6px;
}
.fs-qr {
  margin-top: 10px;
  padding: 12px;
  border-radius: 12px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  text-align: center;
}
.fs-bases {
  display: flex;
  gap: 5px;
  justify-content: center;
  flex-wrap: wrap;
}
.fs-bases button {
  padding: 4px 10px;
  border-radius: 9px;
  font-size: 12px;
  background: var(--surface);
  border: 1px solid var(--line);
  color: var(--txt-dim);
}
.fs-bases button.on {
  background: var(--accent);
  color: #fff;
  border-color: transparent;
}
.fs-img {
  width: 200px;
  height: 200px;
  margin: 10px auto 6px;
  display: block;
  background: #fff;
  border-radius: 8px;
  padding: 6px;
}
.fs-url {
  font-size: 11px;
  color: var(--txt-dim);
  word-break: break-all;
  margin: 6px 0 8px;
}
.fs-qr .hint {
  text-align: left;
}
.stack > input {
  margin-bottom: 8px;
}
.stack > .row {
  margin-top: 4px;
}
.mini-btn.danger {
  color: #e5534b;
}
.mini-btn:disabled {
  opacity: 0.45;
}

.cam-overlay {
  position: fixed;
  inset: 0;
  z-index: 400;
  background: #000;
  display: flex;
  align-items: center;
  justify-content: center;
}
.cam-overlay video {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.cam-frame {
  position: relative;
  width: min(70vw, 260px);
  height: min(70vw, 260px);
  border: 2px solid rgba(255, 255, 255, 0.85);
  border-radius: 16px;
  box-shadow: 0 0 0 2000px rgba(0, 0, 0, 0.45);
}
.cam-tip {
  position: absolute;
  bottom: 110px;
  left: 0;
  right: 0;
  text-align: center;
  color: #fff;
  font-size: 13px;
  text-shadow: 0 1px 4px rgba(0, 0, 0, 0.8);
}
.cam-close {
  position: absolute;
  bottom: 40px;
  left: 50%;
  transform: translateX(-50%);
  padding: 10px 22px;
  border-radius: 22px;
  border: 0;
  background: rgba(255, 255, 255, 0.2);
  color: #fff;
  font-size: 15px;
}
</style>
