<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { mdToHtml } from '../lib/md'
import { fetchDeliverableContent } from '../lib/officeApi'
import { toast } from '../lib/state'
import Icon from './Icon.vue'

const props = defineProps<{ taskId: string; index: number; name: string }>()
const emit = defineEmits<{ close: [] }>()

const loading = ref(true)
const err = ref('')
const content = ref('')
const fileName = ref(props.name)
const path = ref('')
const mode = ref<'preview' | 'text'>('text')

const isHtml = computed(() => fileName.value.toLowerCase().endsWith('.html') || props.name.includes('HTML') || props.name.includes('预览'))
const mdHtml = computed(() => {
  if (isHtml.value) return ''
  try { return mdToHtml(content.value) } catch { return '' }
})

onMounted(async () => {
  try {
    const r = await fetchDeliverableContent(props.taskId, props.index)
    content.value = r.content
    fileName.value = r.name || fileName.value
    path.value = r.path || ''
    mode.value = isHtml.value ? 'preview' : 'text'
  } catch (e: any) {
    err.value = e?.message || '读取失败'
  } finally {
    loading.value = false
  }
})

function download() {
  const blob = new Blob([content.value], { type: isHtml.value ? 'text/html;charset=utf-8' : 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName.value || 'deliverable.txt'
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 3000)
}

async function copyText() {
  try { await navigator.clipboard.writeText(content.value); toast('已复制全文', { kind: 'success' }) } catch { toast('复制失败', { kind: 'error' }) }
}
</script>

<template>
  <Teleport to="body">
  <div class="oam-mask" @mousedown.self="emit('close')">
    <div class="oam-card">
      <header class="oam-head">
        <div class="oam-title">
          <Icon :name="isHtml ? 'globe' : 'file'" :size="17" />
          <div><b>{{ fileName }}</b><small v-if="path">{{ path }}</small></div>
        </div>
        <div class="oam-actions">
          <button v-if="isHtml" class="oam-btn" :class="{ on: mode === 'preview' }" @click="mode = 'preview'">实时预览</button>
          <button class="oam-btn" :class="{ on: mode === 'text' }" @click="mode = 'text'">{{ isHtml ? '源代码' : '阅读模式' }}</button>
          <button v-if="!isHtml" class="oam-btn" @click="copyText">复制</button>
          <button class="oam-btn primary" @click="download"><Icon name="download" :size="13" /> 下载</button>
          <button class="oam-x" @click="emit('close')"><Icon name="close" :size="15" /></button>
        </div>
      </header>
      <div class="oam-body">
        <div v-if="loading" class="oam-tip">正在从收发台取回产物…</div>
        <div v-else-if="err" class="oam-tip err">{{ err }}</div>
        <iframe v-else-if="isHtml && mode === 'preview'" class="oam-frame" sandbox="allow-scripts" :srcdoc="content" />
        <div v-else-if="!isHtml" class="oam-md md" v-html="mdHtml" />
        <pre v-else class="oam-pre">{{ content }}</pre>
      </div>
    </div>
  </div>
  </Teleport>
</template>

<style scoped>
.oam-mask {
  position: fixed; inset: 0; z-index: 3100;
  display: flex; align-items: center; justify-content: center;
  background: rgba(8, 10, 20, 0.66);
}
.oam-card {
  width: min(1080px, 94vw); height: min(780px, 90vh);
  display: flex; flex-direction: column;
  border-radius: 18px; overflow: hidden;
  background: var(--bg); border: 1px solid var(--line);
  box-shadow: 0 28px 80px rgba(0, 0, 0, 0.45);
  color: var(--txt);
}
.oam-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 13px 18px; border-bottom: 1px solid var(--line); }
.oam-title { display: flex; align-items: center; gap: 10px; min-width: 0; }
.oam-title b { display: block; font-size: 14px; }
.oam-title small { display: block; font-size: 10.5px; color: var(--txt-dim); max-width: 440px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-top: 2px; }
.oam-actions { display: flex; align-items: center; gap: 6px; }
.oam-btn {
  display: inline-flex; align-items: center; gap: 5px; padding: 6px 11px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--surface); color: var(--txt-dim); font-size: 11.5px; cursor: pointer;
}
.oam-btn.on { border-color: var(--accent); color: var(--txt); background: rgba(var(--accent-rgb), 0.1); }
.oam-btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.oam-x { width: 30px; height: 30px; border-radius: 8px; border: none; background: transparent; color: var(--txt-dim); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.oam-x:hover { background: var(--surface); color: var(--txt); }
.oam-body { flex: 1; min-height: 0; overflow: auto; position: relative; background: var(--bg); }
.oam-tip { padding: 50px 20px; text-align: center; color: var(--txt-dim); font-size: 13px; }
.oam-tip.err { color: #e76f51; }
.oam-frame { width: 100%; height: 100%; border: none; background: #fff; }
.oam-md { padding: 26px 38px 40px; max-width: 880px; margin: 0 auto; }
.oam-pre { margin: 0; padding: 22px 28px; font-family: var(--font-mono); font-size: 12.5px; line-height: 1.65; white-space: pre-wrap; word-break: break-word; }
</style>
