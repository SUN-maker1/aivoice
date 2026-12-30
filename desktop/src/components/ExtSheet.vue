<script setup lang="ts">
import { t } from '../lib/i18n'
import { nextTick, onMounted, ref } from 'vue'
import { toast } from '../lib/state'
import { parseWatchPathsText, formatWatchPaths, hookEventShortLabel } from '../lib/hookWatch'
import {
  loadHooks, saveHookApi, toggleHookApi, deleteHookApi,
  loadCommands, saveCommandApi, toggleCommandApi, deleteCommandApi,
  type Hook, type SlashCommand,
} from '../lib/api'
import UiInput from './ui/UiInput.vue'
import UiTextarea from './ui/UiTextarea.vue'
import UiSelect from './ui/UiSelect.vue'
import UiSkeleton from './ui/UiSkeleton.vue'

/** 扩展管理：Hooks（工具前后挂脚本）+ 自定义斜杠命令。嵌在设置页「扩展」分区里。 */

const tab = ref<'hooks' | 'commands'>('hooks')
const hooks = ref<Hook[]>([])
const commands = ref<SlashCommand[]>([])
const loading = ref(false)
const hookFormOpen = ref(false)
const cmdFormOpen = ref(false)
const hookNameInput = ref<InstanceType<typeof UiInput> | null>(null)
const cmdNameInput = ref<InstanceType<typeof UiInput> | null>(null)

const hookForm = ref({ id: '', name: '', event: 'pre_tool' as Hook['event'], matcher: '*', command: '', timeout: 10, enabled: true })
const hookPathsText = ref('')
const cmdForm = ref({ id: '', name: '', desc: '', content: '', enabled: true })

async function refresh() {
  loading.value = true
  try {
    const [h, c] = await Promise.all([loadHooks(), loadCommands()])
    hooks.value = h
    commands.value = c
  } finally {
    loading.value = false
  }
}
onMounted(refresh)

function editHook(h?: Hook) {
  hookFormOpen.value = true
  hookForm.value = h
    ? { id: h.id, name: h.name, event: h.event, matcher: h.matcher, command: h.command, timeout: h.timeout, enabled: h.enabled }
    : { id: '', name: '', event: 'pre_tool', matcher: '*', command: '', timeout: 10, enabled: true }
  hookPathsText.value = formatWatchPaths(h?.paths)
  nextTick(() => hookNameInput.value?.focus())
}
function editCmd(c?: SlashCommand) {
  cmdFormOpen.value = true
  cmdForm.value = c
    ? { id: c.id, name: c.name, desc: c.desc, content: c.content, enabled: c.enabled }
    : { id: '', name: '', desc: '', content: '', enabled: true }
  nextTick(() => cmdNameInput.value?.focus())
}
function closeHookForm() { hookFormOpen.value = false }
function closeCmdForm() { cmdFormOpen.value = false }

async function saveHook() {
  const f = hookForm.value
  if (!f.name.trim() || !f.command.trim()) { toast(t('名称和命令都要填')); return }
  const r = await saveHookApi({ ...f, id: f.id || undefined, ...(f.event === 'file_changed' ? { paths: parseWatchPathsText(hookPathsText.value) } : {}) })
  if (!r.ok) { toast(r.error || t('保存失败')); return }
  toast(t('钩子已保存'))
  closeHookForm()
  await refresh()
}
async function saveCmd() {
  const f = cmdForm.value
  if (!f.name.trim() || !f.content.trim()) { toast(t('名称和提示词都要填')); return }
  const r = await saveCommandApi({ ...f, id: f.id || undefined })
  if (!r.ok) { toast(r.error || t('保存失败')); return }
  toast(t('命令已保存'))
  closeCmdForm()
  await refresh()
}

async function toggleHook(h: Hook) {
  const r = await toggleHookApi(h.id)
  if (r.ok) await refresh()
}
async function delHook(h: Hook) {
  if (!window.confirm(t('删除钩子「{name}」？', { name: h.name }))) return
  await deleteHookApi(h.id)
  await refresh()
}
async function toggleCmd(c: SlashCommand) {
  const r = await toggleCommandApi(c.id)
  if (r.ok) await refresh()
}
async function delCmd(c: SlashCommand) {
  if (!window.confirm(t('删除命令 /{name}？', { name: c.name }))) return
  await deleteCommandApi(c.id)
  await refresh()
}
</script>

<template>
  <div class="es">
    <p class="es-lead">{{ t('把你自己的脚本和常用提示词接进来，让助手按你的规矩干活。改动即时生效，不用重启。') }}</p>

    <div class="es-tabs">
      <button :class="{ on: tab === 'hooks' }" @click="tab = 'hooks'">{{ t('Hooks 钩子') }}</button>
      <button :class="{ on: tab === 'commands' }" @click="tab = 'commands'">{{ t('斜杠命令') }}</button>
    </div>

    <!-- Hooks -->
    <template v-if="tab === 'hooks'">
      <div class="es-card">
        <div class="es-card-head">
          <div>
            <div class="es-card-title">{{ t('工具调用钩子') }}</div>
            <div class="es-card-sub">{{ t('在 AI 每次调用工具前 / 后跑你的脚本。pre 钩子返回') }} <code>{"block":true,"reason":"…"}</code> {{ t('可拦下这次调用。') }}</div>
          </div>
          <button class="mini-btn" @click="editHook()">{{ t('+ 新建钩子') }}</button>
        </div>

        <div v-if="hookFormOpen" class="es-form" @keydown.esc="closeHookForm">
          <div class="es-row">
            <label>{{ t('名称') }}</label>
            <UiInput ref="hookNameInput" v-model="hookForm.name" :placeholder="t('如：写完自动格式化')" />
          </div>
          <div class="es-row">
            <label>{{ t('时机') }}</label>
            <UiSelect v-model="hookForm.event" style="padding-right: 28px">
              <option value="pre_tool">{{ t('调用前（可拦截）') }}</option>
              <option value="post_tool">{{ t('调用后（记录 / 副作用）') }}</option>
              <option value="file_changed">{{ t('文件被修改时（FileChanged 外部监听）') }}</option>
            </UiSelect>
          </div>
          <div class="es-row">
            <label>{{ hookForm.event === 'file_changed' ? t('匹配文件') : t('匹配工具') }}</label>
            <UiInput v-model="hookForm.matcher" :placeholder="hookForm.event === 'file_changed' ? '*.ts,*.vue 或 src/config.json' : t('* 或 ws_write_file,ws_edit_file')" />
            <span class="es-hint">{{ hookForm.event === 'file_changed' ? t('文件名或相对路径 glob；逗号或 | 分隔；* 表示全部') : t('逗号分隔；* 表示全部；支持 mcp__ 前缀') }}</span>
          </div>
          <div v-if="hookForm.event === 'file_changed'" class="es-row">
            <label>{{ t('监听范围（可选）') }}</label>
            <UiTextarea v-model="hookPathsText" rows="2" :placeholder="t('默认监听所有工作区；可填 src, package.json（逗号或换行分隔）')" style="--ui-textarea-min-h: 0" />
            <span class="es-hint">{{ t('自动忽略 .git / node_modules / 临时文件；AI 自身工具写入不会触发，外部程序或手动改动才会触发') }}</span>
          </div>
          <div class="es-row">
            <label>{{ t('命令') }}</label>
            <UiTextarea v-model="hookForm.command" rows="3" placeholder='python C:\myhooks\lint.py' style="--ui-textarea-min-h: 0" />
            <span class="es-hint">{{ hookForm.event === 'file_changed' ? t('通过 stdin 传 JSON（file_path / files / ws_root）；stdout 文本或 JSON additionalContext 会附进下一轮对话') : t('上下文通过环境变量 AIVOICE_HOOK 传入（JSON）') }}</span>
          </div>
          <div class="es-row">
            <label>{{ t('超时（秒）') }}</label>
            <UiInput v-model.number="hookForm.timeout" type="number" min="1" max="60" />
          </div>
          <div class="es-form-actions">
            <button class="mini-btn primary" @click="saveHook">{{ t('保存') }}</button>
            <button class="mini-btn" @click="closeHookForm">{{ t('取消') }}</button>
          </div>
        </div>

        <div v-if="loading" class="es-empty"><UiSkeleton :lines="3" :widths="[92, 70, 55]" /></div>
        <div v-else-if="!hooks.length" class="es-empty">{{ t('还没有钩子。点「新建钩子」加一个。') }}</div>
        <div v-for="h in hooks" :key="h.id" class="es-item" :class="{ off: !h.enabled }">
          <div class="es-item-main">
            <div class="es-item-title">
              <span class="es-dot" :class="h.event"></span>
              {{ h.name }}
              <em>{{ t(hookEventShortLabel(h.event)) }}</em>
            </div>
            <div class="es-item-meta">{{ t('匹配') }} <code>{{ h.matcher }}</code> · <code class="es-cmd">{{ h.command }}</code></div>
          </div>
          <button class="mini-btn" @click="toggleHook(h)">{{ h.enabled ? t('停用') : t('启用') }}</button>
          <button class="mini-btn" @click="editHook(h)">{{ t('编辑') }}</button>
          <button class="mini-btn danger" @click="delHook(h)">{{ t('删除') }}</button>
        </div>
      </div>
    </template>

    <!-- 斜杠命令 -->
    <template v-else>
      <div class="es-card">
        <div class="es-card-head">
          <div>
            <div class="es-card-title">{{ t('自定义命令') }}</div>
            <div class="es-card-sub">{{ t('输入') }} <code>{{ t('/命令名 参数') }}</code> {{ t('展开成一整段提示词。') }}<code>$ARGUMENTS</code> {{ t('= 全部参数，') }}<code>$1 $2</code> {{ t('= 第 n 个参数。') }}</div>
          </div>
          <button class="mini-btn" @click="editCmd()">{{ t('+ 新建命令') }}</button>
        </div>

        <div v-if="cmdFormOpen" class="es-form" @keydown.esc="closeCmdForm">
          <div class="es-row">
            <label>{{ t('命令名') }}</label>
            <UiInput ref="cmdNameInput" v-model="cmdForm.name" :placeholder="t('review（输入时带 /）')" />
          </div>
          <div class="es-row">
            <label>{{ t('说明') }}</label>
            <UiInput v-model="cmdForm.desc" :placeholder="t('一句话说明这个命令干什么')" />
          </div>
          <div class="es-row">
            <label>{{ t('提示词') }}</label>
            <UiTextarea v-model="cmdForm.content" rows="6" :placeholder="t('请审查这段代码：$ARGUMENTS\n重点检查：错误处理、边界条件、命名。')" style="--ui-textarea-min-h: 0" />
          </div>
          <div class="es-form-actions">
            <button class="mini-btn primary" @click="saveCmd">{{ t('保存') }}</button>
            <button class="mini-btn" @click="closeCmdForm">{{ t('取消') }}</button>
          </div>
        </div>

        <div v-if="loading" class="es-empty"><UiSkeleton :lines="3" :widths="[92, 70, 55]" /></div>
        <div v-else-if="!commands.length" class="es-empty">{{ t('还没有自定义命令。试试建一个') }} <code>/review</code>。</div>
        <div v-for="c in commands" :key="c.id" class="es-item" :class="{ off: !c.enabled }">
          <div class="es-item-main">
            <div class="es-item-title"><code class="es-slash">/{{ c.name }}</code> <span>{{ c.desc }}</span></div>
            <div class="es-item-meta es-pre">{{ c.content.slice(0, 160) }}{{ c.content.length > 160 ? '…' : '' }}</div>
          </div>
          <button class="mini-btn" @click="toggleCmd(c)">{{ c.enabled ? t('停用') : t('启用') }}</button>
          <button class="mini-btn" @click="editCmd(c)">{{ t('编辑') }}</button>
          <button class="mini-btn danger" @click="delCmd(c)">{{ t('删除') }}</button>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.es { display: flex; flex-direction: column; gap: 14px; }
.es-lead { margin: 0; color: var(--txt-dim); font-size: 12px; line-height: 1.6; }
.es-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line); }
.es-tabs button { padding: 8px 14px; color: var(--txt-dim); font-size: 13px; border-bottom: 2px solid transparent; }
.es-tabs button.on { color: var(--accent); border-bottom-color: var(--accent); font-weight: 500; }
.es-card { border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
.es-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 14px 16px; border-bottom: 1px solid var(--line); }
.es-card-title { font-size: 14px; font-weight: 500; color: var(--txt); }
.es-card-sub { margin-top: 4px; font-size: 11.5px; color: var(--txt-dim); line-height: 1.6; }
.es-card-sub code, .es-item-meta code { font-family: var(--font-mono, monospace); color: var(--accent); font-size: 11px; }
.es-form { padding: 14px 16px; background: rgba(var(--w-rgb), .03); border-bottom: 1px solid var(--line); display: flex; flex-direction: column; gap: 10px; }
.es-row { display: flex; flex-direction: column; gap: 5px; }
.es-row label { font-size: 12px; color: var(--txt-dim); }
.es-row input, .es-row select, .es-row textarea { width: 100%; padding: 8px 10px; border: 1px solid var(--line); border-radius: 7px; background: var(--bg); color: var(--txt); font: inherit; font-size: 12.5px; }
.es-row textarea { resize: vertical; font-family: var(--font-mono, monospace); }
.es-hint { font-size: 11px; color: var(--txt-dim); }
.es-form-actions { display: flex; gap: 8px; }
.es-empty { padding: 24px; text-align: center; color: var(--txt-dim); font-size: 12px; }
.es-item { display: flex; align-items: center; gap: 8px; padding: 11px 16px; border-bottom: 1px solid var(--line); }
.es-item:last-child { border-bottom: 0; }
.es-item.off { opacity: .55; }
.es-item-main { flex: 1; min-width: 0; }
.es-item-title { display: flex; align-items: center; gap: 7px; font-size: 13px; font-weight: 500; color: var(--txt); }
.es-item-title em { font-style: normal; font-size: 10.5px; font-weight: 400; color: var(--txt-dim); padding: 2px 6px; border: 1px solid var(--line); border-radius: 4px; }
.es-item-title span { font-weight: 400; color: var(--txt-dim); font-size: 12px; }
.es-item-meta { margin-top: 4px; font-size: 11px; color: var(--txt-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.es-item-meta.es-pre { font-family: var(--font-mono, monospace); }
.es-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--accent); flex: none; }
.es-dot.post_tool { background: #98c379; }
.es-dot.file_changed { background: #e5c07b; }
.es-slash { font-family: var(--font-mono, monospace); color: var(--accent); }
.es-cmd { font-family: var(--font-mono, monospace); font-size: 10.5px; }
</style>
