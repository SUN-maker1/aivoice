<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { deviceLabel } from '../lib/api'

/**
 * 扫码配对全屏页：电脑端二维码带 ?join=加入码 时接管首屏。
 * 手机填名字 → 显示 4 位确认码 → 电脑端核对一致后点「允许」→ 拿到设备令牌进入。
 * 全程不接触主口令：设备令牌由服务端在批准那一刻签发，电脑端可随时吊销。
 */
const joinCode = ref('')
const name = ref('')
const platform = navigator.platform || ''
const step = ref<'name' | 'wait' | 'approved' | 'denied' | 'error'>('name')
const confirm = ref('')
const errMsg = ref('')
const reqId = ref('')
const hasToken = ref(!!localStorage.getItem('aivoice.token'))
let timer: ReturnType<typeof setInterval> | null = null

onMounted(() => {
  joinCode.value = sessionStorage.getItem('aivoice.joinCode') || ''
  name.value = deviceLabel()
  // 只弹一次：刷新/回退不再进配对页
  sessionStorage.removeItem('aivoice.joinCode')
})

async function submit() {
  step.value = 'wait'
  try {
    const res = await fetch('/api/pair/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: joinCode.value, name: name.value.trim() || '手机', platform }),
    })
    const j = await res.json().catch(() => null)
    if (!j?.ok) {
      errMsg.value = j?.error || '连接失败'
      step.value = 'error'
      return
    }
    reqId.value = j.req_id
    confirm.value = j.confirm
    void poll()
    timer = setInterval(() => void poll(), 2000)
  } catch (e: any) {
    errMsg.value = e?.message || '网络错误，请确认手机和电脑能连通'
    step.value = 'error'
  }
}

async function poll() {
  if (!reqId.value) return
  try {
    const res = await fetch(`/api/pair/poll?req_id=${encodeURIComponent(reqId.value)}&code=${encodeURIComponent(joinCode.value)}`)
    const j = await res.json().catch(() => null)
    if (j?.status === 'approved' && j.token) {
      if (timer) { clearInterval(timer); timer = null }
      localStorage.setItem('aivoice.token', j.token)
      if (j.device_id) localStorage.setItem('aivoice.deviceId', j.device_id)
      step.value = 'approved'
      sessionStorage.setItem('aivoice.paired', '1')
      setTimeout(() => location.reload(), 800)
    } else if (j?.status === 'denied') {
      if (timer) { clearInterval(timer); timer = null }
      step.value = 'denied'
    }
  } catch {
    /* 网络抖动，下一轮再试 */
  }
}

function skip() {
  // 本机已有口令：清掉 join 直接进应用
  location.reload()
}

onUnmounted(() => {
  if (timer) clearInterval(timer)
})

const visible = computed(() => !!joinCode.value)
</script>

<template>
  <div v-if="visible" class="pj-wrap">
    <div class="pj-card">
      <div class="pj-badge">AI 语音助手</div>
      <h1 class="pj-title">连接到电脑</h1>

      <template v-if="step === 'name'">
        <p class="pj-lead">这台手机将以独立设备身份接入电脑端。连接需要在电脑上点一次「允许」，没被允许就进不来。</p>
        <label class="pj-label">设备名称</label>
        <input v-model="name" class="pj-input" maxlength="40" placeholder="如 iPhone" autocapitalize="off" />
        <button class="pj-btn" @click="submit">获取确认码，等待允许</button>
        <button v-if="hasToken" class="pj-skip" @click="skip">本机已配对，用已有口令直接进入 →</button>
      </template>

      <template v-else-if="step === 'wait'">
        <p class="pj-lead">请在电脑端核对屏幕上的确认码，一致再点「允许」</p>
        <div class="pj-confirm">{{ confirm }}</div>
        <div class="pj-waiting"><span class="pj-spin"></span>等待电脑端确认…</div>
      </template>

      <template v-else-if="step === 'approved'">
        <div class="pj-ok">✓ 已连接</div>
        <p class="pj-lead">正在进入…</p>
      </template>

      <template v-else-if="step === 'denied'">
        <div class="pj-err">电脑端拒绝了这个请求</div>
        <button class="pj-btn" @click="step = 'name'">返回重试</button>
      </template>

      <template v-else>
        <div class="pj-err">{{ errMsg }}</div>
        <button class="pj-btn" @click="step = 'name'">返回重试</button>
      </template>
    </div>
  </div>
</template>

<style scoped>
.pj-wrap {
  position: fixed;
  inset: 0;
  z-index: 999;
  background: var(--bg);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}
.pj-card {
  width: min(420px, 100%);
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 16px;
  padding: 28px 22px 24px;
  text-align: center;
}
.pj-badge {
  display: inline-block;
  font-size: 11px;
  letter-spacing: 0.12em;
  color: var(--txt-faint);
  border: 1px solid var(--line);
  border-radius: 999px;
  padding: 3px 12px;
  margin-bottom: 14px;
}
.pj-title {
  font-size: 20px;
  color: var(--txt);
  margin: 0 0 10px;
}
.pj-lead {
  font-size: 13px;
  line-height: 1.7;
  color: var(--txt-dim);
  margin: 0 0 16px;
}
.pj-label {
  display: block;
  text-align: left;
  font-size: 12px;
  color: var(--txt-dim);
  margin: 0 0 6px 2px;
}
.pj-input {
  width: 100%;
  height: 44px;
  border-radius: 12px;
  border: 1px solid var(--line);
  background: var(--bg-soft, var(--bg));
  color: var(--txt);
  font-size: 15px;
  padding: 0 14px;
  outline: none;
  margin-bottom: 14px;
}
.pj-input:focus {
  border-color: var(--accent);
}
.pj-btn {
  width: 100%;
  height: 46px;
  border: none;
  border-radius: 12px;
  background: var(--accent);
  color: #fff;
  font-size: 15px;
  font-weight: 600;
}
.pj-skip {
  width: 100%;
  background: none;
  border: none;
  color: var(--txt-dim);
  font-size: 12.5px;
  margin-top: 14px;
  text-decoration: underline;
}
.pj-confirm {
  font-size: 44px;
  font-weight: 700;
  letter-spacing: 0.35em;
  text-indent: 0.35em;
  color: var(--txt);
  background: var(--bg-soft, var(--bg));
  border: 1px solid var(--line);
  border-radius: 14px;
  padding: 18px 0;
  margin-bottom: 16px;
  font-variant-numeric: tabular-nums;
}
.pj-waiting {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  font-size: 13px;
  color: var(--txt-dim);
}
.pj-spin {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 2px solid var(--line);
  border-top-color: var(--accent);
  animation: pjspin 0.9s linear infinite;
}
@keyframes pjspin {
  to { transform: rotate(360deg); }
}
.pj-ok {
  font-size: 26px;
  font-weight: 700;
  color: var(--accent);
  margin-bottom: 6px;
}
.pj-err {
  font-size: 14px;
  line-height: 1.6;
  color: #e5645a;
  margin-bottom: 16px;
}
</style>
