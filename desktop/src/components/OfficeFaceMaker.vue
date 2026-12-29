<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { OfficeAvatar, OfficeSpecies } from '../lib/officeTypes'
import {
  AVATAR_STYLE_PRESETS, BEARD_OPTIONS, BEARD_SLIDERS, BLUSH_OPTIONS, BLUSH_SLIDERS,
  BODY_SLIDERS, BROW_OPTIONS, BROW_SLIDERS, EYE_OPTIONS, EYE_SLIDERS, FACE_OPTIONS, FACE_SLIDERS,
  GLASSES_OPTIONS, GLASSES_SLIDERS, HAIR_OPTIONS, HAIR_SLIDERS, HEADWEAR_OPTIONS, HEADWEAR_VALUES,
  MII_ACCENT_COLORS, MII_BLUSH_COLORS, MII_BROW_COLORS, MII_EYE_COLORS, MII_GLASSES_COLORS, MII_HAIR_COLORS,
  MII_MOUTH_COLORS, MII_PANTS_COLORS, MII_SHIRT_COLORS, MII_SKIN_TONES, MOLE_OPTIONS, MOLE_SLIDERS,
  MOUTH_OPTIONS, MOUTH_SLIDERS, NOSE_OPTIONS, NOSE_SLIDERS, OUTFIT_OPTIONS,
  defaultFaceParams, normalizeOfficeAvatar, randomFaceParams, randomHairParams,
  type SliderDef,
} from '../lib/officeAvatarParts'
import Icon from './Icon.vue'
import OfficePartThumb from './OfficePartThumb.vue'
import OfficeSliderRow from './OfficeSliderRow.vue'
import OfficeColorSwatches from './OfficeColorSwatches.vue'

type CatKey = 'face' | 'hair' | 'brows' | 'eyes' | 'nose' | 'mouth' | 'blush' | 'glasses' | 'beard' | 'body' | 'preset'

const CAT_TABS: Array<{ key: CatKey; label: string; dot: string }> = [
  { key: 'face', label: '脸型肤色', dot: '#f2bfa0' },
  { key: 'hair', label: '发型发色', dot: '#8b6b52' },
  { key: 'brows', label: '眉毛', dot: '#6b5548' },
  { key: 'eyes', label: '眼睛', dot: '#5b8def' },
  { key: 'nose', label: '鼻子', dot: '#e2a67e' },
  { key: 'mouth', label: '嘴巴', dot: '#e26d7a' },
  { key: 'blush', label: '腮红', dot: '#ff9eb5' },
  { key: 'glasses', label: '眼镜配饰', dot: '#556070' },
  { key: 'beard', label: '胡子与痣', dot: '#7a5c46' },
  { key: 'body', label: '体型服装', dot: '#4db6a3' },
  { key: 'preset', label: '灵感模板', dot: '#9b72cf' },
]

const SPECIES_CARDS: Array<{ key: OfficeSpecies; label: string }> = [
  { key: 'human', label: '人类同事' }, { key: 'robot', label: '机器人' }, { key: 'cat', label: '猫咪' },
  { key: 'dog', label: '柴犬' }, { key: 'penguin', label: '企鹅' }, { key: 'fox', label: '小狐狸' },
]

const props = withDefaults(defineProps<{
  avatar: OfficeAvatar
  initialTab?: string
}>(), { initialTab: 'face' })

const emit = defineEmits<{
  'update:avatar': [val: OfficeAvatar]
  tabChange: [key: CatKey]
}>()

const tab = ref<CatKey>((props.initialTab as CatKey) || 'face')
watch(() => props.initialTab, (t) => { if (t && CAT_TABS.some((c) => c.key === t)) tab.value = t as CatKey })
watch(tab, (k) => emit('tabChange', k))

const norm = computed(() => normalizeOfficeAvatar(props.avatar))
const isHuman = computed(() => (norm.value.species || 'human') === 'human')

function patch(p: Partial<OfficeAvatar>) {
  emit('update:avatar', { ...props.avatar, ...p })
}

function numVal(key: keyof OfficeAvatar, def: number): number {
  const v = (norm.value as Record<string, any>)[key]
  return typeof v === 'number' ? v : def
}

function setSlider(key: keyof OfficeAvatar, val: number) {
  patch({ [key]: val } as Partial<OfficeAvatar>)
}

function resetSliders(list: SliderDef[]) {
  const p: Record<string, number> = {}
  for (const s of list) p[s.key as string] = s.def
  patch(p as Partial<OfficeAvatar>)
}

function applyFaceShape(i: number) {
  patch({ face: i })
}

function isFaceShapeOn(i: number): boolean {
  return norm.value.face === i
}

function setSpecies(key: OfficeSpecies) {
  patch({ species: key, robot: key === 'robot' })
}

function onRandomFace() {
  if (!isHuman.value) setSpecies('human')
  patch(randomFaceParams())
}

function onRandomHair() {
  if (!isHuman.value) setSpecies('human')
  patch(randomHairParams())
}

function onResetFace() {
  patch(defaultFaceParams())
}

function applyStylePreset(p: (typeof AVATAR_STYLE_PRESETS)[number]) {
  emit('update:avatar', normalizeOfficeAvatar({ ...props.avatar, ...p.patch }))
}

function randomAll() {
  const style = AVATAR_STYLE_PRESETS[Math.floor(Math.random() * AVATAR_STYLE_PRESETS.length)]!
  emit('update:avatar', normalizeOfficeAvatar({ ...props.avatar, ...style.patch, ...randomFaceParams() }))
}

// 灵感模板 3D 头像异步批量生成（避免一次性阻塞）
const presetImgs = ref<string[]>([])
let imgSeq = 0
async function loadPresetImgs() {
  const my = ++imgSeq
  try {
    const m = await import('../lib/officePortrait3D')
    if (my !== imgSeq) return
    const out: string[] = []
    const normPatches = AVATAR_STYLE_PRESETS.map((p) => normalizeOfficeAvatar({ ...props.avatar, ...p.patch }))
    await Promise.all(normPatches.map((np) => m.ensureRigAssetsForAvatar(np, 'idle').catch(() => undefined)))
    for (const np of normPatches) {
      out.push(m.get3DPortraitUrl(np, 'head'))
    }
    if (my === imgSeq) presetImgs.value = out
  } catch { /* ignore */ }
}
watch(tab, (t) => { if (t === 'preset' && !presetImgs.value.length) void loadPresetImgs() }, { immediate: true })

onBeforeUnmount(() => { imgSeq++ })
</script>

<template>
  <div class="ofm-root">
    <!-- 顶部操作条 -->
    <div class="ofm-topbar">
      <div class="ofm-top-title"><Icon name="sparkle" :size="14" /> 人森捏脸工坊 <small>官方 3D 发型与部件 · 实时 3D 预览</small></div>
      <div class="ofm-top-btns">
        <button type="button" title="只随机五官细节，保留发型与服装" @click="onRandomFace"><Icon name="refresh" :size="11" /> 随机五官</button>
        <button type="button" title="随机发型、发色、五官与服装全套" @click="randomAll">随机整套</button>
      </div>
    </div>

    <!-- 11 大分类网格 -->
    <nav class="ofm-cats" aria-label="捏脸分类">
      <button
        v-for="c in CAT_TABS" :key="c.key" type="button"
        class="ofm-cat" :class="{ on: tab === c.key }"
        @click="tab = c.key"
      >
        <i :style="{ background: c.dot }"></i>{{ c.label }}
      </button>
    </nav>

    <div class="ofm-body">
      <!-- 1. 脸型肤色 -->
      <div v-if="tab === 'face'" class="ofm-pane">
        <section class="ofm-sec">
          <div class="ofm-sec-head"><b>脸型基础轮廓（{{ FACE_OPTIONS.length }} 款 3D 头型）</b><span>选定后可用下方滑杆微调比例</span></div>
          <div class="ofm-grid g4">
            <button v-for="(label, i) in FACE_OPTIONS" :key="label" type="button" class="ofm-card" :class="{ on: isFaceShapeOn(i) }" @click="applyFaceShape(i)">
              <OfficePartThumb part="face3d" :value="i" :avatar="norm" :size="64" />
              <small>{{ label }}</small>
            </button>
          </div>
        </section>
        <OfficeColorSwatches label="肤色（12 色人森色板 + 自定义）" :colors="MII_SKIN_TONES" :value="norm.skin" @change="(c) => patch({ skin: c })" />
        <section class="ofm-sec">
          <div class="ofm-sec-head"><b>头型比例微调</b><button type="button" class="ofm-link-btn" @click="resetSliders(FACE_SLIDERS)">重置本组</button></div>
          <div class="ofm-sliders">
            <OfficeSliderRow v-for="s in FACE_SLIDERS" :key="s.key" :spec="s" :value="numVal(s.key, s.def)" @change="(v) => setSlider(s.key, v)" />
          </div>
        </section>
      </div>

      <!-- 2. 发型发色 -->
      <div v-else-if="tab === 'hair'" class="ofm-pane">
        <section class="ofm-sec">
          <div class="ofm-sec-head">
            <b>3D 发型（{{ HAIR_OPTIONS.length }} 款官方立体造型）</b>
            <button type="button" class="ofm-link-btn" @click="onRandomHair">随机发型发色</button>
          </div>
          <div v-if="!isHuman" class="ofm-tip-line">当前为萌宠/机器人形态，发型仅对人类生效；可先切到「体型服装」换人类形态。</div>
          <div class="ofm-grid g4">
            <button v-for="(label, i) in HAIR_OPTIONS" :key="label" type="button" class="ofm-card" :class="{ on: norm.hair === i }" @click="patch({ hair: i })">
              <OfficePartThumb part="hair3d" :value="i" :avatar="norm" :size="68" />
              <small>{{ label }}</small>
            </button>
          </div>
        </section>
        <OfficeColorSwatches label="发色" :colors="MII_HAIR_COLORS" :value="norm.hairColor" @change="(c) => patch({ hairColor: c })" />
        <div class="ofm-sliders">
          <OfficeSliderRow v-for="s in HAIR_SLIDERS" :key="s.key" :spec="s" :value="numVal(s.key, s.def)" @change="(v) => setSlider(s.key, v)" />
        </div>
      </div>

      <!-- 3. 眉毛 -->
      <div v-else-if="tab === 'brows'" class="ofm-pane">
        <section class="ofm-sec">
          <div class="ofm-sec-head"><b>眉形（{{ BROW_OPTIONS.length }} 款）</b><span>{{ BROW_OPTIONS[norm.brows ?? 1] }}</span></div>
          <div class="ofm-grid g4">
            <button v-for="(label, i) in BROW_OPTIONS" :key="label" type="button" class="ofm-card" :class="{ on: (norm.brows ?? 1) === i }" @click="patch({ brows: i })">
              <OfficePartThumb part="brows" :value="i" :avatar="norm" :size="58" />
              <small>{{ label }}</small>
            </button>
          </div>
        </section>
        <OfficeColorSwatches label="眉色" :colors="MII_BROW_COLORS.filter(Boolean)" allow-inherit inherit-label="跟随发色" :value="norm.browColor" @change="(c) => patch({ browColor: c })" />
        <div class="ofm-sec-head"><b>眉部细调（5 项）</b><button type="button" class="ofm-link-btn" @click="resetSliders(BROW_SLIDERS)">重置</button></div>
        <div class="ofm-sliders">
          <OfficeSliderRow v-for="s in BROW_SLIDERS" :key="s.key" :spec="s" :value="numVal(s.key, s.def)" @change="(v) => setSlider(s.key, v)" />
        </div>
      </div>

      <!-- 4. 眼睛 -->
      <div v-else-if="tab === 'eyes'" class="ofm-pane">
        <section class="ofm-sec">
          <div class="ofm-sec-head"><b>眼型（{{ EYE_OPTIONS.length }} 款自然人类眼型）</b><span>{{ EYE_OPTIONS[norm.eyes ?? 0] }}</span></div>
          <div class="ofm-grid g4">
            <button v-for="(label, i) in EYE_OPTIONS" :key="label" type="button" class="ofm-card" :class="{ on: (norm.eyes ?? 0) === i }" @click="patch({ eyes: i })">
              <OfficePartThumb part="eyes" :value="i" :avatar="norm" :size="56" />
              <small>{{ label }}</small>
            </button>
          </div>
        </section>
        <OfficeColorSwatches label="瞳孔颜色" :colors="MII_EYE_COLORS" :value="norm.eyeColor" @change="(c) => patch({ eyeColor: c })" />
        <div class="ofm-sec-head"><b>眼部细调（6 项）</b><button type="button" class="ofm-link-btn" @click="resetSliders(EYE_SLIDERS)">重置</button></div>
        <div class="ofm-sliders">
          <OfficeSliderRow v-for="s in EYE_SLIDERS" :key="s.key" :spec="s" :value="numVal(s.key, s.def)" @change="(v) => setSlider(s.key, v)" />
        </div>
      </div>

      <!-- 5. 鼻子 -->
      <div v-else-if="tab === 'nose'" class="ofm-pane">
        <section class="ofm-sec">
          <div class="ofm-sec-head"><b>鼻型（{{ NOSE_OPTIONS.length }} 款）</b><span>{{ NOSE_OPTIONS[norm.nose ?? 0] }}</span></div>
          <div class="ofm-grid g5">
            <button v-for="(label, i) in NOSE_OPTIONS" :key="label" type="button" class="ofm-card" :class="{ on: (norm.nose ?? 0) === i }" @click="patch({ nose: i })">
              <OfficePartThumb part="nose" :value="i" :avatar="norm" :size="52" />
              <small>{{ label }}</small>
            </button>
          </div>
        </section>
        <div class="ofm-sec-head"><b>鼻部细调</b><button type="button" class="ofm-link-btn" @click="resetSliders(NOSE_SLIDERS)">重置</button></div>
        <div class="ofm-sliders">
          <OfficeSliderRow v-for="s in NOSE_SLIDERS" :key="s.key" :spec="s" :value="numVal(s.key, s.def)" @change="(v) => setSlider(s.key, v)" />
        </div>
      </div>

      <!-- 6. 嘴巴 -->
      <div v-else-if="tab === 'mouth'" class="ofm-pane">
        <section class="ofm-sec">
          <div class="ofm-sec-head"><b>嘴型（{{ MOUTH_OPTIONS.length }} 款）</b><span>{{ MOUTH_OPTIONS[norm.mouth ?? 0] }}</span></div>
          <div class="ofm-grid g5">
            <button v-for="(label, i) in MOUTH_OPTIONS" :key="label" type="button" class="ofm-card" :class="{ on: (norm.mouth ?? 0) === i }" @click="patch({ mouth: i })">
              <OfficePartThumb part="mouth" :value="i" :avatar="norm" :size="52" />
              <small>{{ label }}</small>
            </button>
          </div>
        </section>
        <OfficeColorSwatches label="唇彩颜色" :colors="MII_MOUTH_COLORS" :value="norm.mouthColor" @change="(c) => patch({ mouthColor: c })" />
        <div class="ofm-sec-head"><b>嘴部细调</b><button type="button" class="ofm-link-btn" @click="resetSliders(MOUTH_SLIDERS)">重置</button></div>
        <div class="ofm-sliders">
          <OfficeSliderRow v-for="s in MOUTH_SLIDERS" :key="s.key" :spec="s" :value="numVal(s.key, s.def)" @change="(v) => setSlider(s.key, v)" />
        </div>
      </div>

      <!-- 7. 腮红 -->
      <div v-else-if="tab === 'blush'" class="ofm-pane">
        <section class="ofm-sec">
          <div class="ofm-sec-head"><b>腮红样式</b></div>
          <div class="ofm-grid g4">
            <button v-for="(label, i) in BLUSH_OPTIONS" :key="label" type="button" class="ofm-card" :class="{ on: (norm.blush ?? 1) === i }" @click="patch({ blush: i })">
              <OfficePartThumb part="blush" :value="i" :avatar="norm" :size="56" />
              <small>{{ label }}</small>
            </button>
          </div>
        </section>
        <OfficeColorSwatches label="腮红色调" :colors="MII_BLUSH_COLORS" :value="norm.blushColor" @change="(c) => patch({ blushColor: c })" />
        <div class="ofm-sliders">
          <OfficeSliderRow v-for="s in BLUSH_SLIDERS" :key="s.key" :spec="s" :value="numVal(s.key, s.def)" @change="(v) => setSlider(s.key, v)" />
        </div>
      </div>

      <!-- 8. 眼镜与头饰 -->
      <div v-else-if="tab === 'glasses'" class="ofm-pane">
        <section class="ofm-sec">
          <div class="ofm-sec-head"><b>眼镜框（{{ GLASSES_OPTIONS.length }} 款 · 官方 3D 镜框）</b><span>{{ GLASSES_OPTIONS[norm.glasses ?? 0] }}</span></div>
          <div class="ofm-grid g4">
            <button v-for="(label, i) in GLASSES_OPTIONS" :key="label" type="button" class="ofm-card" :class="{ on: (norm.glasses ?? 0) === i }" @click="patch({ glasses: i })">
              <OfficePartThumb part="glasses" :value="i" :avatar="norm" :size="58" />
              <small>{{ label }}</small>
            </button>
          </div>
        </section>
        <OfficeColorSwatches label="镜框颜色" :colors="MII_GLASSES_COLORS" :value="norm.glassesColor" @change="(c) => patch({ glassesColor: c })" />
        <div class="ofm-sliders">
          <OfficeSliderRow v-for="s in GLASSES_SLIDERS" :key="s.key" :spec="s" :value="numVal(s.key, s.def)" @change="(v) => setSlider(s.key, v)" />
        </div>
        <section class="ofm-sec">
          <div class="ofm-sec-head"><b>耳机与发饰（可与眼镜同时佩戴）</b></div>
          <div class="ofm-grid g5">
            <button v-for="(label, idx) in HEADWEAR_OPTIONS" :key="label" type="button" class="ofm-card" :class="{ on: norm.accessory === HEADWEAR_VALUES[idx] }" @click="patch({ accessory: HEADWEAR_VALUES[idx]! })">
              <OfficePartThumb part="accessory" :value="HEADWEAR_VALUES[idx]!" :avatar="norm" :size="52" />
              <small>{{ label }}</small>
            </button>
          </div>
        </section>
      </div>

      <!-- 9. 胡子与痣 -->
      <div v-else-if="tab === 'beard'" class="ofm-pane">
        <section class="ofm-sec">
          <div class="ofm-sec-head"><b>胡子造型（6 款）</b><span>{{ BEARD_OPTIONS[norm.beard ?? 0] }}</span></div>
          <div class="ofm-grid g3">
            <button v-for="(label, i) in BEARD_OPTIONS" :key="label" type="button" class="ofm-card" :class="{ on: (norm.beard ?? 0) === i }" @click="patch({ beard: i })">
              <OfficePartThumb part="beard" :value="i" :avatar="norm" :size="54" />
              <small>{{ label }}</small>
            </button>
          </div>
        </section>
        <OfficeColorSwatches label="胡子颜色" :colors="MII_HAIR_COLORS.slice(0, 10)" allow-inherit inherit-label="跟随发色" :value="norm.beardColor" @change="(c) => patch({ beardColor: c })" />
        <div class="ofm-sliders">
          <OfficeSliderRow v-for="s in BEARD_SLIDERS" :key="s.key" :spec="s" :value="numVal(s.key, s.def)" @change="(v) => setSlider(s.key, v)" />
        </div>
        <section class="ofm-sec">
          <div class="ofm-sec-head"><b>痣与定位（4 种 + XY 精确定位）</b><span>{{ MOLE_OPTIONS[norm.mole ?? 0] }}</span></div>
          <div class="ofm-grid g4">
            <button v-for="(label, i) in MOLE_OPTIONS" :key="label" type="button" class="ofm-card" :class="{ on: (norm.mole ?? 0) === i }" @click="patch({ mole: i })">
              <OfficePartThumb part="mole" :value="i" :avatar="norm" :size="52" />
              <small>{{ label }}</small>
            </button>
          </div>
        </section>
        <div class="ofm-sliders">
          <OfficeSliderRow v-for="s in MOLE_SLIDERS" :key="s.key" :spec="s" :value="numVal(s.key, s.def)" @change="(v) => setSlider(s.key, v)" />
        </div>
      </div>

      <!-- 10. 体型与服装 -->
      <div v-else-if="tab === 'body'" class="ofm-pane">
        <section class="ofm-sec">
          <div class="ofm-sec-head"><b>物种形态（人类支持全部五官捏脸）</b></div>
          <div class="ofm-species-row">
            <button v-for="sp in SPECIES_CARDS" :key="sp.key" type="button" :class="{ on: norm.species === sp.key }" @click="setSpecies(sp.key)">{{ sp.label }}</button>
          </div>
        </section>
        <div v-if="isHuman" class="ofm-sec">
          <div class="ofm-sec-head"><b>身体版型（官方骨骼体型）</b></div>
          <div class="ofm-species-row" style="grid-template-columns: repeat(2, minmax(0, 1fr))">
            <button type="button" :class="{ on: (norm.bodyType ?? 0) === 0 }" @click="patch({ bodyType: 0 })">直筒利落体型</button>
            <button type="button" :class="{ on: norm.bodyType === 1 }" @click="patch({ bodyType: 1, outfit: norm.outfit === 7 ? 7 : norm.outfit })">柔美裙装/裙裤体型</button>
          </div>
        </div>
        <div v-if="isHuman" class="ofm-sec">
          <div class="ofm-sec-head"><b>3D 服装款式（8 套）</b><span>{{ OUTFIT_OPTIONS[norm.outfit ?? 0] }}</span></div>
          <div class="ofm-grid g4">
            <button v-for="(label, i) in OUTFIT_OPTIONS" :key="label" type="button" class="ofm-card" :class="{ on: norm.outfit === i }" @click="patch({ outfit: i })">
              <OfficePartThumb part="outfit3d" :value="i" :avatar="norm" :size="62" />
              <small>{{ label }}</small>
            </button>
          </div>
        </div>
        <div class="ofm-sec-head"><b>体型比例滑杆</b><button type="button" class="ofm-link-btn" @click="resetSliders(BODY_SLIDERS)">重置</button></div>
        <div class="ofm-sliders">
          <OfficeSliderRow v-for="s in BODY_SLIDERS" :key="s.key" :spec="s" :value="numVal(s.key, s.def)" @change="(v) => setSlider(s.key, v)" />
        </div>
        <OfficeColorSwatches label="上衣 / 机身主色" :colors="MII_SHIRT_COLORS" :value="norm.shirt" @change="(c) => patch({ shirt: c })" />
        <OfficeColorSwatches label="点缀 / 领带 / 发饰色" :colors="MII_ACCENT_COLORS" :value="norm.accent" @change="(c) => patch({ accent: c })" />
        <OfficeColorSwatches v-if="isHuman" label="裤装颜色" :colors="MII_PANTS_COLORS" :value="norm.pantsColor" @change="(c) => patch({ pantsColor: c })" />
      </div>

      <!-- 11. 灵感模板 -->
      <div v-else class="ofm-pane">
        <div class="ofm-tip-line">一键套用成套的人森风角色搭配（含脸型、五官、发型、配色与服装），应用后仍可任意微调。</div>
        <div class="ofm-preset-grid">
          <button v-for="(p, i) in AVATAR_STYLE_PRESETS" :key="p.label" type="button" class="ofm-preset-card" @click="applyStylePreset(p)">
            <img v-if="presetImgs[i]" :src="presetImgs[i]" :alt="p.label" />
            <div class="ofm-preset-txt"><b>{{ p.label }}</b><small>{{ p.sub }}</small></div>
          </button>
        </div>
        <div class="ofm-reset-row">
          <button type="button" class="ofm-ghost-btn" @click="onResetFace">还原标准五官</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ofm-root { display: flex; flex-direction: column; gap: 10px; }
.ofm-topbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.ofm-top-title { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 700; color: var(--txt); }
.ofm-top-title svg { color: var(--accent); }
.ofm-top-title small { font-size: 10.5px; color: var(--txt-dim); font-weight: 500; margin-left: 4px; }
.ofm-top-btns { display: inline-flex; gap: 6px; }
.ofm-top-btns button {
  display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 9px;
  border-radius: 7px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 11px; cursor: pointer;
}
.ofm-top-btns button:first-child { border-color: rgba(var(--accent-rgb), 0.35); color: var(--accent); font-weight: 600; background: rgba(var(--accent-rgb), 0.07); }

.ofm-cats { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 6px; }
.ofm-cat {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  padding: 7px 4px; border-radius: 10px; border: 1.5px solid var(--line);
  background: var(--surface); color: var(--txt-dim); font-size: 11.5px; font-weight: 500; cursor: pointer; white-space: nowrap;
}
.ofm-cat i { width: 7px; height: 7px; border-radius: 50%; flex: none; }
.ofm-cat:hover { border-color: var(--line-strong); color: var(--txt); }
.ofm-cat.on { border-color: var(--accent); background: rgba(var(--accent-rgb), 0.12); color: var(--accent); font-weight: 700; box-shadow: 0 2px 8px rgba(var(--accent-rgb), 0.14); }

.ofm-body { min-height: 360px; }
.ofm-pane { display: flex; flex-direction: column; gap: 12px; }
.ofm-sec { display: flex; flex-direction: column; gap: 8px; }
.ofm-sec-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.ofm-sec-head b { font-size: 12px; font-weight: 600; color: var(--txt); }
.ofm-sec-head span { font-size: 11px; color: var(--txt-dim); }
.ofm-link-btn { border: none; background: transparent; color: var(--accent); font-size: 11px; cursor: pointer; padding: 2px 4px; font-weight: 600; }
.ofm-link-btn:hover { text-decoration: underline; }
.ofm-tip-line { font-size: 11.5px; color: var(--txt-dim); line-height: 1.5; padding: 7px 10px; border-radius: 9px; background: var(--surface); border: 1px solid var(--line); }

.ofm-grid { display: grid; gap: 7px; }
.ofm-grid.g3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.ofm-grid.g4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.ofm-grid.g5 { grid-template-columns: repeat(5, minmax(0, 1fr)); }
.ofm-card {
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px;
  padding: 7px 4px 6px; border-radius: 11px;
  border: 1.5px solid var(--line); background: var(--surface); color: var(--txt-dim);
  cursor: pointer; transition: border-color 0.12s, background 0.12s, transform 0.1s;
}
.ofm-card:hover { transform: translateY(-1px); border-color: var(--line-strong); background: var(--surface-2); }
.ofm-card.on { border-color: var(--accent); background: rgba(var(--accent-rgb), 0.1); color: var(--txt); box-shadow: 0 0 0 2px rgba(var(--accent-rgb), 0.16); }
.ofm-card small { font-size: 10.5px; line-height: 1.2; text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }

.ofm-sliders { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px; }
.ofm-species-row { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 6px; }
.ofm-species-row button { padding: 7px 4px; border-radius: 9px; border: 1px solid var(--line); background: var(--surface); color: var(--txt-dim); font-size: 11px; cursor: pointer; }
.ofm-species-row button.on { border-color: var(--accent); color: var(--accent); background: rgba(var(--accent-rgb), 0.1); font-weight: 600; }

.ofm-preset-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 9px; }
.ofm-preset-card {
  display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 12px;
  border: 1.5px solid var(--line); background: var(--surface); cursor: pointer; text-align: left; transition: border-color 0.12s, transform 0.1s;
}
.ofm-preset-card:hover { border-color: var(--accent); transform: translateY(-1px); }
.ofm-preset-card img { width: 54px; height: 54px; border-radius: 50%; background: radial-gradient(circle, #f6f1ea, #e2d9cb); flex: none; object-fit: contain; }
.ofm-preset-txt { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.ofm-preset-txt b { font-size: 12.5px; color: var(--txt); }
.ofm-preset-txt small { font-size: 10.5px; color: var(--txt-dim); line-height: 1.35; }
.ofm-reset-row { display: flex; justify-content: flex-end; }
.ofm-ghost-btn { padding: 6px 12px; border-radius: 8px; border: 1px solid var(--line); background: var(--surface); color: var(--txt-dim); font-size: 11.5px; cursor: pointer; }

@media (max-width: 760px) {
  .ofm-cats { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .ofm-sliders, .ofm-preset-grid { grid-template-columns: 1fr; }
}
</style>
