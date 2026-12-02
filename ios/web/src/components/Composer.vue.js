/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/template-helpers.d.ts" />
/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/props-fallback.d.ts" />
import { computed, nextTick, ref, watch } from 'vue';
import { state, ui, activeConv, toast, WS_PERM_OPTS, wsPermLabel } from '../lib/state';
import { sendMessage, scrollToBottom } from '../lib/chat';
import { openToolSheet, openModelSheet, openWsSheet, saveModelMeta, setWsPerm } from '../lib/api';
import { openVoice, startVoiceTurn } from '../lib/recorder';
import { isTouch } from '../lib/state';
import { stopSpeaking } from '../lib/tts';
import { fmtTokens, messagesTokens } from '../lib/context';
import { activeModelMeta, activeModel, fmtCtx, THINK_INFO, THINK_LEVELS } from '../lib/models';
const text = ref('');
const ta = ref(null);
const modelName = computed(() => state.cfg.model || '未配置模型');
/* 上下文用量：历史消息 + 正在输入的这段，按字符类别粗估 token */
const ctxUsed = computed(() => {
    const conv = activeConv();
    const msgs = conv ? [...conv.messages] : [];
    const draft = text.value.trim();
    if (draft)
        msgs.push({ role: 'user', content: draft, ts: 0 });
    return messagesTokens(msgs, state.cfg.system_prompt || '');
});
const ctxLimit = computed(() => activeModelMeta().ctx || 128_000);
const ctxPct = computed(() => Math.min(1, ctxUsed.value / ctxLimit.value));
const ctxLeft = computed(() => Math.max(0, ctxLimit.value - ctxUsed.value));
/* 思考强度：ChatGPT 桌面版式渐变滑条，直接改当前模型的 meta.thinking（与「模型 ⋯」「工具面板」同一数据源） */
const thinkOpen = ref(false);
const thinkPill = ref(null);
const thinkPopStyle = ref({});
const thinkDragging = ref(false);
const thinkDraft = ref(0);
const thinkPend = ref(''); // 松手后、保存确认前的乐观档位：期间 UI 停在目标档，绝不弹回旧档
const thinkTrack = ref(null);
const thinkLevel = computed(() => activeModelMeta().thinking || 'auto');
const thinkShow = computed(() => thinkDragging.value ? THINK_LEVELS[thinkDraft.value] || 'auto' : thinkPend.value || thinkLevel.value);
const thinkShowIdx = computed(() => Math.max(0, THINK_LEVELS.indexOf(thinkShow.value)));
const thinkShowLabel = computed(() => THINK_INFO[thinkShow.value]?.label || '自动');
const thinkSuffix = computed(() => (thinkShow.value === 'auto' ? '' : '·' + (THINK_INFO[thinkShow.value]?.label || '')));
/* 圆钮位置：两端留出半个钮宽，保证不出界 */
const knobLeft = computed(() => `calc(14px + (100% - 28px) * ${thinkShowIdx.value / (THINK_LEVELS.length - 1)})`);
function toggleThink() {
    if (!thinkOpen.value) {
        const el = thinkPill.value;
        if (el) {
            const r = el.getBoundingClientRect();
            // 面板宽 250，对齐药丸左边且不超出屏幕；Teleport 到 body 后用 fixed 定位，不受 strip 滚动容器裁剪
            const left = Math.max(10, Math.min(r.left, window.innerWidth - 264));
            thinkPopStyle.value = { left: left + 'px', bottom: window.innerHeight - r.top + 8 + 'px' };
        }
    }
    thinkOpen.value = !thinkOpen.value;
}
function thinkPoint(e) {
    const el = thinkTrack.value;
    if (!el)
        return;
    const rect = el.getBoundingClientRect();
    const x = Math.min(Math.max(e.clientX - rect.left, 0), rect.width);
    const i = Math.round((x / rect.width) * (THINK_LEVELS.length - 1));
    if (thinkDraft.value !== i) {
        thinkDraft.value = i;
        navigator.vibrate?.(6);
    }
}
function thinkDown(e) {
    thinkTrack.value?.setPointerCapture?.(e.pointerId);
    // 先记当前显示档再置拖动态：thinkShow 依赖 thinkDraft，顺序反了会读到上一次的旧 draft
    thinkDraft.value = thinkShowIdx.value;
    thinkDragging.value = true;
    thinkPoint(e);
}
function thinkMove(e) {
    if (!thinkDragging.value)
        return;
    thinkPoint(e);
}
/** 提交档位：乐观 UI——立即停在目标档并保持到保存完成，失败才回退并提示 */
async function thinkCommit(i) {
    const level = THINK_LEVELS[i] || 'auto';
    if (level === (thinkPend.value || thinkLevel.value))
        return;
    const { provider, model } = activeModel();
    if (!provider || !model) {
        toast('先在「模型」里选好模型再设置思考强度');
        return;
    }
    thinkPend.value = level;
    try {
        await saveModelMeta(provider, model, { thinking: level });
        navigator.vibrate?.(10);
    }
    catch (e) {
        toast(e?.message || '保存失败，稍后再试');
    }
    finally {
        // 只清自己设的 pend：连续拖两档时，第一个请求完成不能冲掉第二个的乐观值
        if (thinkPend.value === level)
            thinkPend.value = '';
    }
}
async function thinkUp() {
    if (!thinkDragging.value)
        return;
    thinkDragging.value = false;
    thinkCommit(thinkDraft.value);
}
/** 点轨道下方的档位文字（关/自动/低/中/高）直接跳档 */
function thinkTapLevel(i) {
    thinkCommit(i);
}
const ctxOpen = ref(false);
// iOS 上 :active 有时不会自己恢复，用 JS 控制按压态并兜底清除
const chipDown = ref(false);
let chipTimer;
function chipPress() {
    chipDown.value = true;
    clearTimeout(chipTimer);
    chipTimer = setTimeout(() => (chipDown.value = false), 260);
}
function chipRelease() {
    clearTimeout(chipTimer);
    chipDown.value = false;
}
/** 把当前输入存进所属会话的草稿，切换会话时再取回来 */
function saveDraft() {
    if (!state.activeId)
        return;
    const t = text.value;
    const imgs = state.pendingImages.slice();
    const fls = state.pendingFiles.slice();
    if (!t && !imgs.length && !fls.length)
        delete state.drafts[state.activeId];
    else
        state.drafts[state.activeId] = { text: t, images: imgs, files: fls };
}
function loadDraft() {
    const d = state.activeId ? state.drafts[state.activeId] : undefined;
    text.value = d?.text || '';
    state.pendingImages = d?.images ? [...d.images] : [];
    state.pendingFiles = d?.files ? [...d.files] : [];
    nextTick(autoResize);
}
watch(() => state.activeId, (id, prev) => {
    // 先存旧的，再读新的
    if (prev) {
        const t = text.value;
        const imgs = state.pendingImages.slice();
        const fls = state.pendingFiles.slice();
        if (!t && !imgs.length && !fls.length)
            delete state.drafts[prev];
        else
            state.drafts[prev] = { text: t, images: imgs, files: fls };
    }
    loadDraft();
    void id;
});
watch([text, () => state.pendingImages.length, () => state.pendingFiles.length], () => saveDraft());
function autoResize() {
    const el = ta.value;
    if (!el)
        return;
    el.style.height = 'auto';
    el.style.height = Math.min(132, el.scrollHeight) + 'px';
}
watch(text, () => nextTick(autoResize));
function doSend() {
    if (state.streaming)
        return;
    const t = text.value.trim();
    const images = state.pendingImages.slice();
    const files = state.pendingFiles.slice();
    if (!t && !images.length && !files.length)
        return;
    text.value = '';
    state.pendingImages = [];
    state.pendingFiles = [];
    if (state.activeId)
        delete state.drafts[state.activeId];
    nextTick(autoResize);
    sendMessage(t, { images, files });
    // 手机端发完就收键盘：输入区回弹到原位，刚发的消息不会被输入框压住半截
    if (isTouch)
        ta.value?.blur();
}
function stop() {
    state.abort?.abort();
    stopSpeaking();
}
function onSendClick() {
    if (state.streaming)
        stop();
    else
        doSend();
}
function onFocus() {
    // 在历史消息里点输入框时，回到最新消息（带缓动），避免卡在半截
    ui.stick = true;
    scrollToBottom(true, true);
}
function onEnter(e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        if (isTouch)
            return;
        e.preventDefault();
        onSendClick();
    }
}
function removeImage(i) {
    state.pendingImages.splice(i, 1);
}
function removeFile(i) {
    state.pendingFiles.splice(i, 1);
}
function onMic() {
    openVoice();
    startVoiceTurn();
}
/* 输入区上方工具状态条：随时看清当前激活的工具 */
const searchLabel = computed(() => ({ auto: '·自动', on: '·开', off: '·关' })[state.searchMode] || '·自动');
function cycleSearch() {
    const order = ['auto', 'on', 'off'];
    state.searchMode = order[(order.indexOf(state.searchMode) + 1) % 3];
    localStorage.setItem('aivoice.search', state.searchMode);
}
/* 工作区：chip 显示当前会话绑定的文件夹；点击上拉工作区面板（一级工作区/二级对话） */
const wsName = computed(() => {
    const id = activeConv()?.ws;
    if (!id)
        return '';
    return state.workspaces.find((w) => w.id === id)?.name || activeConv()?.wsName || '已绑定';
});
function toggleRealtime() {
    state.realtimeMode = !state.realtimeMode;
    localStorage.setItem('aivoice.rt', state.realtimeMode ? '1' : '0');
}
/* 写入权限：跟随当前会话绑定的工作区（ask=默认 / auto=自动审核 / full=完全访问）。
   弹层 Teleport 到 body 用 fixed 定位——工具条是 overflow 滚动容器，absolute 弹层会被裁掉导致点不开/卡住 */
const permOpen = ref(false);
const permPill = ref(null);
const permPopStyle = ref({});
const wsPerm = computed(() => {
    const id = activeConv()?.ws;
    if (!id)
        return 'ask';
    return state.workspaces.find((w) => w.id === id)?.perm || 'ask';
});
function togglePerm() {
    if (!permOpen.value) {
        const el = permPill.value;
        if (el) {
            const r = el.getBoundingClientRect();
            const left = Math.max(10, Math.min(r.left, window.innerWidth - 262));
            permPopStyle.value = { left: left + 'px', bottom: window.innerHeight - r.top + 8 + 'px' };
        }
    }
    permOpen.value = !permOpen.value;
}
async function pickPerm(v) {
    permOpen.value = false;
    const id = activeConv()?.ws;
    if (!id)
        return;
    try {
        await setWsPerm(id, v);
        toast('写入权限：' + (WS_PERM_OPTS.find((o) => o.v === v)?.n || v));
    }
    catch (e) {
        toast(e?.message || '设置失败');
    }
}
const __VLS_ctx = {};
let __VLS_components;
let __VLS_intrinsics;
let __VLS_directives;
void __VLS_ctx, __VLS_components, __VLS_intrinsics, __VLS_directives;
const __VLS_template = () => {
    __VLS_withDotValue(ui, {});
    __VLS_withDotValue(state, {});
    __VLS_withDotValue(ctxOpen, {});
    __VLS_withDotValue(wsName, {});
    __VLS_withDotValue(wsPerm, {});
    __VLS_withDotValue(thinkShow, {});
    __VLS_withDotValue(text, {});
    __VLS_withDotValue(thinkOpen, {});
    __VLS_withDotValue(THINK_INFO, {});
    __VLS_withDotValue(permOpen, {});
    void {};
    /** @type {__VLS_StyleScopedClasses['model-chip']} */ ;
    /** @type {__VLS_StyleScopedClasses['model-chip']} */ ;
    /** @type {__VLS_StyleScopedClasses['model-chip']} */ ;
    /** @type {__VLS_StyleScopedClasses['model-chip']} */ ;
    /** @type {__VLS_StyleScopedClasses['tools-strip']} */ ;
    /** @type {__VLS_StyleScopedClasses['ts-pill']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    /** @type {__VLS_StyleScopedClasses['ts-pill']} */ ;
    /** @type {__VLS_StyleScopedClasses['model-chip']} */ ;
    /** @type {__VLS_StyleScopedClasses['model-chip']} */ ;
    /** @type {__VLS_StyleScopedClasses['ctx-pop-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['perm-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['perm-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['perm-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['cur']} */ ;
    /** @type {__VLS_StyleScopedClasses['pr-dot']} */ ;
    /** @type {__VLS_StyleScopedClasses['pr-txt']} */ ;
    /** @type {__VLS_StyleScopedClasses['pr-txt']} */ ;
    /** @type {__VLS_StyleScopedClasses['ctx-pop']} */ ;
    /** @type {__VLS_StyleScopedClasses['ctx-chip']} */ ;
    /** @type {__VLS_StyleScopedClasses['ctx-bar']} */ ;
    /** @type {__VLS_StyleScopedClasses['ctx-chip']} */ ;
    /** @type {__VLS_StyleScopedClasses['ctx-chip']} */ ;
    /** @type {__VLS_StyleScopedClasses['warn']} */ ;
    /** @type {__VLS_StyleScopedClasses['ctx-bar']} */ ;
    /** @type {__VLS_StyleScopedClasses['ctx-chip']} */ ;
    /** @type {__VLS_StyleScopedClasses['ctx-chip']} */ ;
    /** @type {__VLS_StyleScopedClasses['danger']} */ ;
    /** @type {__VLS_StyleScopedClasses['ctx-bar']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-fill']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-track']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-fill']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-track']} */ ;
    /** @type {__VLS_StyleScopedClasses['lv-off']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-fill']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-track']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-fill']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-track']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-fill']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-track']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-fill']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-track']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-fill']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-track']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-track']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-track']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-track']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-track']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-fill']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-track']} */ ;
    /** @type {__VLS_StyleScopedClasses['dragging']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-knob']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-scale']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-scale']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-fill']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-fill']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-fill']} */ ;
    /** @type {__VLS_StyleScopedClasses['think-track']} */ ;
    /** @type {__VLS_StyleScopedClasses['sp']} */ ;
    /** @type {__VLS_StyleScopedClasses['file-chip-att']} */ ;
    /** @type {__VLS_StyleScopedClasses['file-chip-att']} */ ;
    /** @type {__VLS_StyleScopedClasses['gen-status']} */ ;
    /** @type {__VLS_StyleScopedClasses['gen-status']} */ ;
    /** @type {__VLS_StyleScopedClasses['gen-status']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.footer, __VLS_intrinsics.footer)({
        id: "composer",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (__VLS_unwrap(scrollToBottom, {})(true, true));
                // @ts-ignore
                [scrollToBottom,];
            } },
        type: "button",
        id: "jumpLatest",
        ...{ class: ({ show: ui.value.jumpLatest }) },
        'aria-label': "回到最新消息",
        'aria-hidden': (!ui.value.jumpLatest),
        tabindex: (ui.value.jumpLatest ? 0 : -1),
    });
    /** @type {__VLS_StyleScopedClasses['show']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
        width: "15",
        height: "15",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        'stroke-width': "2.2",
        'stroke-linecap': "round",
        'stroke-linejoin': "round",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M12 5v14M5 12l7 7 7-7",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
    if (state.value.pendingFiles.length) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            id: "fileBar",
        });
        const __VLS_0 = __VLS_tryAsConstant((state.value.pendingFiles));
        for (const [f, i] of __VLS_vFor(__VLS_nonNull(__VLS_0))) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                key: (f.name + i),
                ...{ class: "file-chip-att" },
            });
            /** @type {__VLS_StyleScopedClasses['file-chip-att']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "fc-name" },
            });
            /** @type {__VLS_StyleScopedClasses['fc-name']} */ ;
            (f.name);
            (f.chars);
            (f.truncated ? '（截断）' : '');
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        __VLS_withDotValue(state, {});
                        if (!(state.value.pendingFiles.length))
                            throw 0;
                        return (removeFile(i));
                        // @ts-ignore
                        [ui, ui, ui, state, state,];
                    } },
                'aria-label': "移除",
            });
            // @ts-ignore
            [];
        }
    }
    if (state.value.streaming) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "gen-status" },
        });
        /** @type {__VLS_StyleScopedClasses['gen-status']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({});
        __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({});
        __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({});
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
    }
    if (state.value.pendingImages.length) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            id: "attachBar",
        });
        const __VLS_1 = __VLS_tryAsConstant((state.value.pendingImages));
        for (const [src, i] of __VLS_vFor(__VLS_nonNull(__VLS_1))) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                key: (i),
                ...{ class: "thumb" },
            });
            /** @type {__VLS_StyleScopedClasses['thumb']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.img)({
                src: (src),
                alt: "",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        __VLS_withDotValue(state, {});
                        if (!(state.value.pendingImages.length))
                            throw 0;
                        return (removeImage(i));
                        // @ts-ignore
                        [state, state, state,];
                    } },
                'aria-label': "移除",
            });
            // @ts-ignore
            [];
        }
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "model-row" },
    });
    /** @type {__VLS_StyleScopedClasses['model-row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onPointerdown: (chipPress) },
        ...{ onPointerup: (chipRelease) },
        ...{ onPointercancel: (chipRelease) },
        ...{ onPointerleave: (chipRelease) },
        ...{ onClick: (...[$event]) => {
                void $event;
                __VLS_unwrap(openModelSheet, {})();
                chipRelease();
                // @ts-ignore
                [openModelSheet,];
            } },
        ...{ class: "model-chip" },
        ...{ class: ({ down: __VLS_unwrap(chipDown, {}) }) },
        title: (__VLS_unwrap(modelName, {})),
    });
    /** @type {__VLS_StyleScopedClasses['model-chip']} */ ;
    /** @type {__VLS_StyleScopedClasses['down']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
        width: "13",
        height: "13",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        'stroke-width': "2",
        'stroke-linecap': "round",
        'stroke-linejoin': "round",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.rect)({
        x: "3",
        y: "7",
        width: "18",
        height: "12",
        rx: "3",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M8 3.5v3.5M16 3.5v3.5M7.5 13h.01M12 13h.01M16.5 13h.01",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
    (__VLS_unwrap(modelName, {}));
    __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
        ...{ class: "chev" },
        width: "11",
        height: "11",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        'stroke-width': "2.6",
        'stroke-linecap': "round",
        'stroke-linejoin': "round",
    });
    /** @type {__VLS_StyleScopedClasses['chev']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M6 9l6 6 6-6",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "ctx-wrap" },
    });
    /** @type {__VLS_StyleScopedClasses['ctx-wrap']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (ctxOpen.value = !ctxOpen.value);
                // @ts-ignore
                [chipDown, modelName, modelName, ctxOpen, ctxOpen,];
            } },
        ...{ class: "ctx-chip" },
        ...{ class: ({ warn: __VLS_unwrap(ctxPct, {}) >= 0.7 && __VLS_unwrap(ctxPct, {}) < 0.9, danger: __VLS_unwrap(ctxPct, {}) >= 0.9 }) },
        title: (`上下文约 ${__VLS_unwrap(fmtTokens, {})(__VLS_unwrap(ctxUsed, {}))} / ${__VLS_unwrap(fmtCtx, {})(__VLS_unwrap(ctxLimit, {}))} tokens`),
    });
    /** @type {__VLS_StyleScopedClasses['ctx-chip']} */ ;
    /** @type {__VLS_StyleScopedClasses['warn']} */ ;
    /** @type {__VLS_StyleScopedClasses['danger']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "ctx-bar" },
    });
    /** @type {__VLS_StyleScopedClasses['ctx-bar']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({
        ...{ style: ({ width: Math.max(3, __VLS_unwrap(ctxPct, {}) * 100) + '%' }) },
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "ctx-num" },
    });
    /** @type {__VLS_StyleScopedClasses['ctx-num']} */ ;
    (__VLS_unwrap(fmtTokens, {})(__VLS_unwrap(ctxUsed, {})));
    (__VLS_unwrap(fmtCtx, {})(__VLS_unwrap(ctxLimit, {})));
    if (ctxOpen.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    if (!(ctxOpen.value))
                        throw 0;
                    return (ctxOpen.value = false);
                    // @ts-ignore
                    [ctxOpen, ctxOpen, ctxPct, ctxPct, ctxPct, ctxPct, fmtTokens, fmtTokens, ctxUsed, ctxUsed, fmtCtx, fmtCtx, ctxLimit, ctxLimit,];
                } },
            ...{ class: "ctx-backdrop" },
        });
        /** @type {__VLS_StyleScopedClasses['ctx-backdrop']} */ ;
    }
    if (ctxOpen.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "ctx-pop" },
        });
        /** @type {__VLS_StyleScopedClasses['ctx-pop']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "ctx-pop-title" },
        });
        /** @type {__VLS_StyleScopedClasses['ctx-pop-title']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "ctx-pop-row" },
        });
        /** @type {__VLS_StyleScopedClasses['ctx-pop-row']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
        __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
        (__VLS_unwrap(fmtTokens, {})(__VLS_unwrap(ctxUsed, {})));
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "ctx-pop-row" },
        });
        /** @type {__VLS_StyleScopedClasses['ctx-pop-row']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
        __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
        (__VLS_unwrap(fmtCtx, {})(__VLS_unwrap(ctxLimit, {})));
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "ctx-pop-row" },
        });
        /** @type {__VLS_StyleScopedClasses['ctx-pop-row']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
        __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
        (__VLS_unwrap(fmtTokens, {})(__VLS_unwrap(ctxLeft, {})));
        __VLS_asFunctionalElement1(__VLS_intrinsics.p, __VLS_intrinsics.p)({});
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "tools-strip" },
    });
    /** @type {__VLS_StyleScopedClasses['tools-strip']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (__VLS_unwrap(openWsSheet, {})) },
        ...{ class: "ts-pill" },
        ...{ class: ({ on: !!wsName.value }) },
    });
    /** @type {__VLS_StyleScopedClasses['ts-pill']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    (wsName.value ? '·' + wsName.value : '');
    if (wsName.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (togglePerm) },
            ref: "permPill",
            ...{ class: "ts-pill" },
            ...{ class: ({ on: wsPerm.value !== 'ask' }) },
        });
        /** @type {__VLS_StyleScopedClasses['ts-pill']} */ ;
        /** @type {__VLS_StyleScopedClasses['on']} */ ;
        (__VLS_unwrap(wsPermLabel, {})(wsPerm.value));
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (cycleSearch) },
        ...{ class: "ts-pill" },
        ...{ class: ({ on: state.value.searchMode === 'on', dim: state.value.searchMode === 'off' }) },
    });
    /** @type {__VLS_StyleScopedClasses['ts-pill']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    /** @type {__VLS_StyleScopedClasses['dim']} */ ;
    (__VLS_unwrap(searchLabel, {}));
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (toggleThink) },
        ref: "thinkPill",
        ...{ class: "ts-pill" },
        ...{ class: ({ on: thinkShow.value !== 'auto' }) },
    });
    /** @type {__VLS_StyleScopedClasses['ts-pill']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    (__VLS_unwrap(thinkSuffix, {}));
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                __VLS_withDotValue(state, {});
                return (state.value.toolsMode = !state.value.toolsMode);
                // @ts-ignore
                [state, state, state, state, ctxOpen, fmtTokens, fmtTokens, ctxUsed, fmtCtx, ctxLimit, ctxLeft, openWsSheet, wsName, wsName, wsName, wsName, wsPerm, wsPerm, wsPermLabel, searchLabel, thinkShow, thinkSuffix,];
            } },
        ...{ class: "ts-pill" },
        ...{ class: ({ on: state.value.toolsMode }) },
    });
    /** @type {__VLS_StyleScopedClasses['ts-pill']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    (state.value.toolsMode ? '·开' : '');
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (toggleRealtime) },
        ...{ class: "ts-pill" },
        ...{ class: ({ on: state.value.realtimeMode }) },
    });
    /** @type {__VLS_StyleScopedClasses['ts-pill']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    (state.value.realtimeMode ? '·开' : '');
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "composer-inner" },
    });
    /** @type {__VLS_StyleScopedClasses['composer-inner']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (__VLS_unwrap(openToolSheet, {})) },
        id: "btnTools",
        ...{ class: ({ open: ui.value.toolSheet }) },
        'aria-label': "更多工具",
    });
    /** @type {__VLS_StyleScopedClasses['open']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
        width: "23",
        height: "23",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        'stroke-width': "1.9",
        'stroke-linecap': "round",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M12 5v14M5 12h14",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.textarea, __VLS_intrinsics.textarea)({
        ...{ onInput: (autoResize) },
        ...{ onKeydown: (onEnter) },
        ...{ onFocus: (onFocus) },
        ref: "ta",
        id: "input",
        value: (text.value),
        rows: "1",
        placeholder: "给 AI 发消息…",
        autocomplete: "off",
        autocorrect: "off",
        autocapitalize: "off",
        spellcheck: "false",
    });
    if (!state.value.streaming && !text.value.trim() && !state.value.pendingImages.length) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (onMic) },
            id: "btnMic",
            'aria-label': "语音",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
            width: "22",
            height: "22",
            viewBox: "0 0 24 24",
            fill: "none",
            stroke: "currentColor",
            'stroke-width': "1.9",
            'stroke-linecap': "round",
            'stroke-linejoin': "round",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
            d: "M12 2.5a3.3 3.3 0 0 0-3.3 3.3v6a3.3 3.3 0 0 0 6.6 0v-6A3.3 3.3 0 0 0 12 2.5z",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
            d: "M19 11a7 7 0 0 1-14 0M12 18.2V21.5",
        });
    }
    else {
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (onSendClick) },
            id: "btnSend",
            ...{ class: ({ stopping: state.value.streaming }) },
            'aria-label': (state.value.streaming ? '停止生成' : '发送'),
        });
        /** @type {__VLS_StyleScopedClasses['stopping']} */ ;
        if (state.value.streaming) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                width: "16",
                height: "16",
                viewBox: "0 0 24 24",
                fill: "currentColor",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.rect)({
                x: "6",
                y: "6",
                width: "12",
                height: "12",
                rx: "2",
            });
        }
        else {
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                width: "19",
                height: "19",
                viewBox: "0 0 24 24",
                fill: "none",
                stroke: "currentColor",
                'stroke-width': "2.8",
                'stroke-linecap': "round",
                'stroke-linejoin': "round",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M12 19V5M5 12l7-7 7 7",
            });
        }
    }
    let __VLS_2;
    /** @ts-ignore @type { | typeof __VLS_components.Teleport | typeof __VLS_components.Teleport} */
    Teleport;
    // @ts-ignore
    const __VLS_3 = __VLS_asFunctionalComponent1(__VLS_2, new __VLS_2({
        // @ts-ignore
        to: "body",
    }));
    const __VLS_4 = __VLS_3({
        to: "body",
    }, ...__VLS_functionalComponentArgsRest(__VLS_3));
    var __VLS_5;
    const { default: __VLS_7 } = __VLS_nonNull(__VLS_5.slots);
    if (thinkOpen.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    if (!(thinkOpen.value))
                        throw 0;
                    return (thinkOpen.value = false);
                    // @ts-ignore
                    [ui, state, state, state, state, state, state, state, state, state, openToolSheet, text, text, thinkOpen, thinkOpen,];
                } },
            ...{ class: "think-backdrop" },
        });
        /** @type {__VLS_StyleScopedClasses['think-backdrop']} */ ;
    }
    if (thinkOpen.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "think-pop" },
            ...{ style: (__VLS_unwrap(thinkPopStyle, {})) },
        });
        /** @type {__VLS_StyleScopedClasses['think-pop']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "think-head" },
        });
        /** @type {__VLS_StyleScopedClasses['think-head']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "think-t" },
        });
        /** @type {__VLS_StyleScopedClasses['think-t']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({
            ...{ class: "think-cur" },
        });
        /** @type {__VLS_StyleScopedClasses['think-cur']} */ ;
        (__VLS_unwrap(thinkShowLabel, {}));
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ onPointerdown: (thinkDown) },
            ...{ onPointermove: (thinkMove) },
            ...{ onPointerup: (thinkUp) },
            ...{ onPointercancel: (thinkUp) },
            ref: "thinkTrack",
            ...{ class: "think-track" },
            ...{ class: (['lv-' + thinkShow.value, { dragging: __VLS_unwrap(thinkDragging, {}) }]) },
        });
        /** @type {__VLS_StyleScopedClasses['think-track']} */ ;
        /** @type {__VLS_StyleScopedClasses['dragging']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "think-fill" },
            ...{ style: ({ width: __VLS_unwrap(knobLeft, {}) }) },
        });
        /** @type {__VLS_StyleScopedClasses['think-fill']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({
            ...{ class: "sp s1" },
        });
        /** @type {__VLS_StyleScopedClasses['sp']} */ ;
        /** @type {__VLS_StyleScopedClasses['s1']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({
            ...{ class: "sp s2" },
        });
        /** @type {__VLS_StyleScopedClasses['sp']} */ ;
        /** @type {__VLS_StyleScopedClasses['s2']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({
            ...{ class: "sp s3" },
        });
        /** @type {__VLS_StyleScopedClasses['sp']} */ ;
        /** @type {__VLS_StyleScopedClasses['s3']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "think-knob" },
            ...{ style: ({ left: __VLS_unwrap(knobLeft, {}) }) },
        });
        /** @type {__VLS_StyleScopedClasses['think-knob']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "think-scale" },
        });
        /** @type {__VLS_StyleScopedClasses['think-scale']} */ ;
        const __VLS_8 = __VLS_tryAsConstant((__VLS_unwrap(THINK_LEVELS, {})));
        for (const [lv, i] of __VLS_vFor(__VLS_nonNull(__VLS_8))) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!(thinkOpen.value))
                            throw 0;
                        return (thinkTapLevel(i));
                        // @ts-ignore
                        [thinkShow, thinkOpen, thinkPopStyle, thinkShowLabel, thinkDragging, knobLeft, knobLeft, THINK_LEVELS,];
                    } },
                key: (lv),
                ...{ class: ({ on: lv === thinkShow.value }) },
            });
            /** @type {__VLS_StyleScopedClasses['on']} */ ;
            (THINK_INFO.value[lv].label);
            // @ts-ignore
            [thinkShow, THINK_INFO,];
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.p, __VLS_intrinsics.p)({
            ...{ class: "think-hint" },
        });
        /** @type {__VLS_StyleScopedClasses['think-hint']} */ ;
        (THINK_INFO.value[thinkShow.value]?.hint);
    }
    // @ts-ignore
    [thinkShow, THINK_INFO,];
    let __VLS_9;
    /** @ts-ignore @type { | typeof __VLS_components.Teleport | typeof __VLS_components.Teleport} */
    Teleport;
    // @ts-ignore
    const __VLS_10 = __VLS_asFunctionalComponent1(__VLS_9, new __VLS_9({
        // @ts-ignore
        to: "body",
    }));
    const __VLS_11 = __VLS_10({
        to: "body",
    }, ...__VLS_functionalComponentArgsRest(__VLS_10));
    var __VLS_12;
    const { default: __VLS_14 } = __VLS_nonNull(__VLS_12.slots);
    if (permOpen.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    if (!(permOpen.value))
                        throw 0;
                    return (permOpen.value = false);
                    // @ts-ignore
                    [permOpen, permOpen,];
                } },
            ...{ class: "perm-backdrop" },
        });
        /** @type {__VLS_StyleScopedClasses['perm-backdrop']} */ ;
    }
    if (permOpen.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "perm-pop" },
            ...{ style: (__VLS_unwrap(permPopStyle, {})) },
        });
        /** @type {__VLS_StyleScopedClasses['perm-pop']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "perm-pop-title" },
        });
        /** @type {__VLS_StyleScopedClasses['perm-pop-title']} */ ;
        (wsName.value);
        const __VLS_15 = __VLS_tryAsConstant((__VLS_unwrap(WS_PERM_OPTS, {})));
        for (const [p] of __VLS_vFor(__VLS_nonNull(__VLS_15))) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!(permOpen.value))
                            throw 0;
                        return (pickPerm(p.v));
                        // @ts-ignore
                        [wsName, permOpen, permPopStyle, WS_PERM_OPTS,];
                    } },
                key: (p.v),
                ...{ class: "perm-row" },
                ...{ class: ({ cur: wsPerm.value === p.v }) },
            });
            /** @type {__VLS_StyleScopedClasses['perm-row']} */ ;
            /** @type {__VLS_StyleScopedClasses['cur']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "pr-dot" },
            });
            /** @type {__VLS_StyleScopedClasses['pr-dot']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "pr-txt" },
            });
            /** @type {__VLS_StyleScopedClasses['pr-txt']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
            (p.n);
            __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
            (p.d);
            // @ts-ignore
            [wsPerm,];
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.p, __VLS_intrinsics.p)({
            ...{ class: "perm-note" },
        });
        /** @type {__VLS_StyleScopedClasses['perm-note']} */ ;
    }
    // @ts-ignore
    [];
    // @ts-ignore
    [];
    return {};
};
void [__VLS_template];
const __VLS_export = (await import('vue')).defineComponent({});
export default {};
