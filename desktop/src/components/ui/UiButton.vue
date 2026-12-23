<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref } from 'vue'

/** 基础按钮：把「手感」收进一个组件，业务侧只传 props / slot。
 *  - 按压两段式：按下用 --dur-1 立刻缩到位；松手换 --ease-spring 带轻微过冲回弹
 *  - hover 背景从光标落点径向扩散（@property 注册 --hl-r，半径本身可过渡）
 *  - title 换成自绘提示：Teleport 到 body，不被任何卡片裁剪，带弹簧入场
 *
 *  外观走「公开变量覆盖内部默认」：业务只写 --ui-btn-h / -px / -radius / -max-w / -fs / -fw /
 *  -fg / -fg-hover / -bg / -bd、--ui-hl、--ui-press、--ui-label-display、--ui-open-rot，
 *  组件内部默认值一律放在 --_ 开头的私有变量里当兜底——这样业务覆盖永远生效，
 *  不用和组件选择器比优先级。 */
const props = withDefaults(
  defineProps<{
    variant?: 'ghost' | 'soft' | 'solid' | 'danger'
    shape?: 'pill' | 'icon' | 'circle'
    size?: 'sm' | 'md' | 'lg'
    /** 开关态：常亮的选中样式 */
    active?: boolean
    /** 展开态：箭头 / 图标跟着转（弹层开着） */
    open?: boolean
    disabled?: boolean
    tooltip?: string
    tipSide?: 'top' | 'bottom'
    /** 按压缩放，覆盖默认（胶囊 .96 / 图标 .92） */
    press?: number
    /** 挂载时播一次弹入（v-if 切换出来的按钮用） */
    enter?: boolean
    type?: 'button' | 'submit' | 'reset'
  }>(),
  { variant: 'ghost', shape: 'pill', size: 'md', tipSide: 'top', type: 'button' },
)

const el = ref<HTMLButtonElement | null>(null)
const tipEl = ref<HTMLElement | null>(null)
/** 父组件要拿真实 DOM 做定位（弹层锚点）时用：xxx.value?.el */
defineExpose({ el })

const iconOnly = computed(() => props.shape !== 'pill')

/* hover 高光：把光标落点写进 CSS 变量，径向渐变以它为圆心 */
function onMove(e: PointerEvent) {
  const b = el.value
  if (!b) return
  const r = b.getBoundingClientRect()
  b.style.setProperty('--mx', `${e.clientX - r.left}px`)
  b.style.setProperty('--my', `${e.clientY - r.top}px`)
}

/* 自绘提示：悬停 / 聚焦延迟出现，移开立刻收；位置贴着按钮，滚动 / 缩放时跟着走 */
const tipText = computed(() => (props.tooltip || '').trim())
const tipShow = ref(false)
const tipStyle = ref<Record<string, string>>({})
let tipTimer: number | undefined

function placeTip() {
  const b = el.value
  if (!b) return
  const r = b.getBoundingClientRect()
  const w = tipEl.value?.offsetWidth || 0
  const h = tipEl.value?.offsetHeight || 0
  const gap = 8
  const left = Math.max(gap, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - gap))
  const top = props.tipSide === 'bottom' ? r.bottom + gap : r.top - h - gap
  tipStyle.value = { left: `${Math.round(left)}px`, top: `${Math.round(Math.max(gap, top))}px` }
}
function showTip() {
  if (!tipText.value || props.disabled) return
  window.clearTimeout(tipTimer)
  tipTimer = window.setTimeout(() => {
    tipShow.value = true
    void nextTick(placeTip)
    window.addEventListener('scroll', placeTip, true)
    window.addEventListener('resize', placeTip)
  }, 380)
}
function hideTip() {
  window.clearTimeout(tipTimer)
  if (!tipShow.value) return
  tipShow.value = false
  window.removeEventListener('scroll', placeTip, true)
  window.removeEventListener('resize', placeTip)
}
onUnmounted(hideTip)
</script>

<template>
  <button
    ref="el"
    class="ui-btn"
    :class="[`v-${variant}`, `s-${shape}`, `z-${size}`, { 'is-active': active, 'is-open': open, 'is-enter': enter }]"
    :style="press != null ? { '--ui-press': press } : undefined"
    :type="type"
    :disabled="disabled"
    :aria-expanded="open || undefined"
    @pointermove="onMove"
    @pointerenter="showTip"
    @pointerleave="hideTip"
    @focus="showTip"
    @blur="hideTip"
    @click="hideTip"
  >
    <span class="ui-btn-hl" aria-hidden="true"></span>
    <span v-if="$slots.icon" class="ui-btn-ico"><slot name="icon" /></span>
    <span v-if="$slots.default" :class="iconOnly ? 'ui-btn-ico' : 'ui-btn-label'"><slot /></span>
    <span v-if="$slots.trailing" class="ui-btn-tail"><slot name="trailing" /></span>
    <Teleport to="body">
      <Transition name="ui-tip">
        <div v-if="tipShow" ref="tipEl" class="ui-tip" :class="`side-${tipSide}`" :style="tipStyle" role="tooltip">{{ tipText }}</div>
      </Transition>
    </Teleport>
  </button>
</template>

<style scoped>
/* 注册成可过渡的自定义属性：高光半径从 0 长到满，扩散才有动画而不是瞬切 */
@property --hl-r {
  syntax: '<length>';
  inherits: false;
  initial-value: 0px;
}

.ui-btn {
  /* 私有默认：业务永远不要覆盖 --_ 开头的变量，要改就改对应的 --ui-btn-* 公开变量 */
  --_h: 28px;
  --_px: 9px;
  --_fs: 12.5px;
  --_radius: 8px;
  --_fg: var(--txt-dim);
  --_fg-hover: var(--txt);
  --_bg: transparent;
  --_bd: transparent;
  --_hl: rgba(var(--w-rgb), 0.09);
  --_press: var(--press-pill, 0.96);
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 0;
  height: var(--ui-btn-h, var(--_h));
  max-width: var(--ui-btn-max-w, none);
  /* 高光层自己有 border-radius: inherit，父级不需要 overflow:hidden。
     之前父级裁切 + line-height:1 会把「代码 / 完全访问」这类中文字的上缘削掉一截。 */
  padding: 1px var(--ui-btn-px, var(--_px));
  border: 1px solid var(--ui-btn-bd, var(--_bd));
  border-radius: var(--ui-btn-radius, var(--_radius));
  background: var(--ui-btn-bg, var(--_bg));
  color: var(--ui-btn-fg, var(--_fg));
  font-size: var(--ui-btn-fs, var(--_fs));
  font-weight: var(--ui-btn-fw, 400);
  line-height: 1.25;
  white-space: nowrap;
  overflow: visible;
  isolation: isolate; /* 让 z-index:-1 的高光垫在内容下面、按钮底色上面 */
  transition:
    transform var(--dur-2) var(--ease-spring),
    color var(--dur-1) var(--ease-out),
    background-color var(--dur-2) var(--ease-out),
    border-color var(--dur-2) var(--ease-out),
    box-shadow var(--dur-2) var(--ease-out);
}

/* ---- 尺寸 ---- */
.z-sm {
  --_h: 24px;
  --_px: 7px;
  --_fs: 12px;
}
.z-md {
  --_h: 28px;
  --_px: 9px;
  --_fs: 12.5px;
}
.z-lg {
  --_h: 32px;
  --_px: 11px;
  --_fs: 13px;
}

/* ---- 形状 ---- */
.s-icon,
.s-circle {
  --_px: 0;
  --_press: var(--press-icon, 0.92);
  width: var(--ui-btn-h, var(--_h));
  flex: none;
}
.s-circle {
  --_radius: 50%;
}
.s-icon.z-sm,
.s-circle.z-sm {
  --_h: 26px;
}
.s-icon.z-md,
.s-circle.z-md {
  --_h: 30px;
}
.s-icon.z-lg,
.s-circle.z-lg {
  --_h: 34px;
}

/* ---- 变体 ---- */
.v-soft {
  --_bg: rgba(var(--w-rgb), 0.03);
  --_bd: var(--line);
}
.v-solid {
  --_bg: var(--btn-bg);
  --_fg: var(--btn-fg);
  --_fg-hover: var(--btn-fg);
  --_hl: color-mix(in srgb, var(--btn-fg) 14%, transparent);
}
.v-danger {
  --_bg: var(--danger);
  --_fg: #fff;
  --_fg-hover: #fff;
  --_hl: rgba(255, 255, 255, 0.18);
  box-shadow: 0 0 0 4px rgba(var(--danger-rgb), 0.16);
}

/* ---- 状态 ---- */
.ui-btn.is-active {
  --_fg: var(--accent-text);
  --_bg: rgba(var(--accent-rgb), 0.12);
  --_hl: rgba(var(--accent-rgb), 0.16);
}
.ui-btn.is-open {
  --_fg: var(--accent-text);
  --_hl: rgba(var(--accent-rgb), 0.14);
}
.ui-btn.is-open .ui-btn-ico {
  transform: rotate(var(--ui-open-rot, 0deg));
}
.ui-btn.is-open .ui-btn-tail {
  transform: rotate(180deg);
}
.ui-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.ui-btn:focus-visible {
  outline: 2px solid rgba(var(--accent-rgb), 0.65);
  outline-offset: 1px;
}
.ui-btn.is-enter {
  /* 只回填不保留：fill-mode 用 forwards 会把 transform 钉死，按压就没了 */
  animation: ui-pop var(--dur-2) var(--ease-spring) backwards;
}
@keyframes ui-pop {
  from {
    transform: scale(0.78);
    opacity: 0.5;
  }
}

/* ---- 按压两段式：按下立刻缩，松手走弹簧回弹 ---- */
.ui-btn:active:not(:disabled) {
  transform: scale(var(--ui-press, var(--_press)));
  transition-duration: var(--dur-1);
  transition-timing-function: var(--ease-press);
}

/* ---- hover 高光：从光标落点径向扩散 ---- */
.ui-btn-hl {
  position: absolute;
  inset: 0;
  z-index: -1;
  border-radius: inherit;
  pointer-events: none;
  opacity: 0;
  background: radial-gradient(
    circle var(--hl-r) at var(--mx, 50%) var(--my, 50%),
    var(--ui-hl, var(--_hl)) 0%,
    var(--ui-hl, var(--_hl)) 30%,
    transparent 100%
  );
  transition:
    opacity var(--dur-1) linear,
    --hl-r var(--dur-3) var(--ease-out);
}
@media (hover: hover) {
  .ui-btn:hover:not(:disabled) {
    color: var(--ui-btn-fg-hover, var(--_fg-hover));
  }
  .ui-btn:hover:not(:disabled) .ui-btn-hl {
    opacity: 1;
    --hl-r: 140px;
  }
}
.ui-btn:active:not(:disabled) .ui-btn-hl {
  opacity: 1;
  --hl-r: 200px;
}

/* ---- 内容 ---- */
.ui-btn-ico {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  transition: transform var(--dur-3) var(--ease-spring);
}
.ui-btn-label {
  display: var(--ui-label-display, inline-flex);
  align-items: center;
  gap: 5px;
  min-width: 0;
  overflow: visible;
}
.ui-btn-tail {
  display: inline-flex;
  align-items: center;
  flex: none;
  color: var(--txt-faint);
  transition: transform var(--dur-2) var(--ease-spring);
}

/* ---- 自绘提示 ---- */
.ui-tip {
  position: fixed;
  z-index: var(--z-menu, 300);
  max-width: 320px;
  padding: 6px 10px;
  border-radius: 8px;
  background: rgba(30, 30, 32, 0.96);
  color: #f5f5f7;
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-line;
  overflow-wrap: anywhere;
  box-shadow:
    0 8px 24px rgba(0, 0, 0, 0.3),
    0 0 0 1px rgba(255, 255, 255, 0.07);
  pointer-events: none;
  --ui-tip-y: 4px;
  transform-origin: 50% 100%;
}
.ui-tip.side-bottom {
  --ui-tip-y: -4px;
  transform-origin: 50% 0%;
}
.ui-tip-enter-active {
  transition:
    opacity var(--dur-1) linear,
    transform var(--dur-2) var(--ease-spring);
}
.ui-tip-leave-active {
  transition:
    opacity var(--dur-1) linear,
    transform var(--dur-1) var(--ease-out);
}
.ui-tip-enter-from,
.ui-tip-leave-to {
  opacity: 0;
  transform: translateY(var(--ui-tip-y)) scale(0.92);
}
</style>
