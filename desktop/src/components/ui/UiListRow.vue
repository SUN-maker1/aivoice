<script setup lang="ts">
/** 列表行：侧栏对话、工具列表、模型列表共用的行骨架（原来 .conv-item / .tool-row / .model-row 各写一套）。
 *  - 四个槽：#icon 图标 · 默认槽 主内容 · #trailing 行尾（状态 / 时间 / 转圈）· #actions 操作按钮
 *  - hover / 选中 / 按下三态统一；hoverActions 时操作区悬浮在行右端、hover 才淡入，行尾同时让位
 *  - as='button' 渲染成真正的 button（整行可点）；默认 div（行内还有按钮，不能按钮套按钮）
 *  - size：sm 侧栏 30px 高 · md 模型行 42px · lg 工具行（图标带 36px 底板）
 *
 *  外观走公开变量：--ui-row-pad / -gap / -h / -radius / -fs / -fw / -fg / -bg / -bg-hover / -bg-active /
 *  -cursor / -acts-bg / -ico / -ico-radius / -ico-bg。业务在根节点上用 class 或 style 覆盖即可。 */
withDefaults(
  defineProps<{
    as?: 'div' | 'button'
    size?: 'sm' | 'md' | 'lg'
    /** 选中态（带底色） */
    active?: boolean
    /** 选中态用强调色（模型列表的「当前模型」），默认中性灰 */
    tone?: 'neutral' | 'accent'
    /** 开关态：行尾文字变强调色（工具列表的「开 / 关」） */
    on?: boolean
    /** 操作区 hover 才出现 */
    hoverActions?: boolean
    /** 按压缩放；false = 不缩（行本身不可点、只是容器时用） */
    press?: number | false
    disabled?: boolean
  }>(),
  { as: 'div', size: 'md', tone: 'neutral', press: 0.985 },
)
</script>

<template>
  <component
    :is="as"
    class="ui-row"
    :class="[
      `z-${size}`,
      { act: active, 'tone-accent': tone === 'accent', on, 'has-acts': hoverActions, 'no-press': press === false },
    ]"
    :type="as === 'button' ? 'button' : undefined"
    :disabled="as === 'button' ? disabled : undefined"
    :style="typeof press === 'number' ? { '--ui-row-press': press } : undefined"
  >
    <span v-if="$slots.icon" class="ui-row-ico"><slot name="icon" /></span>
    <span class="ui-row-main"><slot /></span>
    <span v-if="$slots.trailing" class="ui-row-tail"><slot name="trailing" /></span>
    <span v-if="$slots.actions" class="ui-row-acts"><slot name="actions" /></span>
  </component>
</template>

<style scoped>
.ui-row {
  --_pad: 0 7px;
  --_gap: 8px;
  --_h: 42px;
  --_radius: 11px;
  --_fs: 14px;
  --_fw: 400;
  --_fg: var(--txt);
  --_press: 0.985;
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--ui-row-gap, var(--_gap));
  min-width: 0;
  min-height: var(--ui-row-h, var(--_h));
  padding: var(--ui-row-pad, var(--_pad));
  border-radius: var(--ui-row-radius, var(--_radius));
  color: var(--ui-row-fg, var(--_fg));
  font-size: var(--ui-row-fs, var(--_fs));
  font-weight: var(--ui-row-fw, var(--_fw));
  text-align: left;
  cursor: var(--ui-row-cursor, pointer);
  user-select: none;
  transition:
    background-color var(--dur-2) var(--ease-out),
    color var(--dur-1) var(--ease-out),
    transform var(--dur-2) var(--ease-spring);
}
.z-sm {
  --_pad: 0 6px 0 10px;
  --_gap: 6px;
  --_h: 30px;
  --_radius: var(--radius-s);
  --_fs: 13.5px;
}
.z-lg {
  --_pad: 13px 10px;
  --_gap: 13px;
  --_h: 0;
  --_radius: 14px;
  --_fs: 15px;
}

/* ---- 四个槽 ---- */
.ui-row-ico {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: inherit;
  flex: none;
}
.z-lg .ui-row-ico {
  width: var(--ui-row-ico, 36px);
  height: var(--ui-row-ico, 36px);
  border-radius: var(--ui-row-ico-radius, 11px);
  background: var(--ui-row-ico-bg, var(--surface-2));
  color: var(--txt);
}
.ui-row-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;
}
.ui-row-tail {
  flex: none;
  display: flex;
  align-items: center;
  gap: inherit;
  color: var(--txt-dim);
  transition: opacity var(--dur-1) var(--ease-out);
}
.ui-row.on .ui-row-tail {
  color: var(--accent);
}
.ui-row-acts {
  flex: none;
  display: flex;
  align-items: center;
  gap: 1px;
}
/* hover 才出现的操作：绝对定位悬浮在行右端，渐变压住文字尾巴，不把标题挤短 */
.ui-row.has-acts .ui-row-acts {
  position: absolute;
  right: 4px;
  top: 50%;
  transform: translateY(-50%);
  padding-left: 22px;
  background: linear-gradient(to right, transparent, var(--ui-row-acts-bg, var(--bg-soft)) 32%);
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--dur-1) var(--ease-out);
}
.ui-row.has-acts:hover .ui-row-acts,
.ui-row.has-acts:focus-within .ui-row-acts {
  opacity: 1;
  pointer-events: auto;
}
.ui-row.has-acts:hover .ui-row-tail {
  opacity: 0;
}

/* ---- 三态 ---- */
@media (hover: hover) {
  .ui-row:hover {
    background: var(--ui-row-bg-hover, rgba(var(--w-rgb), 0.06));
  }
}
.ui-row.act {
  background: var(--ui-row-bg-active, rgba(var(--w-rgb), 0.11));
}
.ui-row.act.tone-accent {
  background: rgba(var(--accent-rgb), 0.09);
}
.ui-row:active {
  transform: scale(var(--ui-row-press, var(--_press)));
  transition-duration: var(--dur-1);
  transition-timing-function: var(--ease-press);
}
.ui-row.no-press:active {
  transform: none;
}
.ui-row:focus-visible {
  outline: 2px solid rgba(var(--accent-rgb), 0.75);
  outline-offset: -2px;
}
.ui-row:disabled {
  opacity: 0.45;
  cursor: default;
}
</style>
