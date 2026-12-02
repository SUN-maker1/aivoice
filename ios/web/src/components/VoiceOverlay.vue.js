/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/template-helpers.d.ts" />
/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/props-fallback.d.ts" />
import { computed, onMounted, onUnmounted } from 'vue';
import { state, ui, toast } from '../lib/state';
import { closeVoice, beginHold, endHold } from '../lib/recorder';
import { stopSpeaking } from '../lib/tts';
const statusText = computed(() => ({ idle: '按住麦克风说话', listening: '正在听…', thinking: '思考中…', speaking: '正在回答…' }[ui.phase] || ''));
const modelName = computed(() => state.cfg.model || '语音模式');
function toggleSpeaker() {
    state.speakOn = !state.speakOn;
    if (!state.speakOn)
        stopSpeaking();
    toast(state.speakOn ? '已开启播报' : '已关闭播报');
}
function onKeydown(e) {
    if ((e.key === ' ' || e.key === 'Enter') && !e.repeat)
        beginHold(e);
}
function onKeyup(e) {
    if (e.key === ' ' || e.key === 'Enter')
        endHold();
}
onMounted(() => {
    window.addEventListener('pointerup', endHold);
    window.addEventListener('pointercancel', endHold);
});
onUnmounted(() => {
    window.removeEventListener('pointerup', endHold);
    window.removeEventListener('pointercancel', endHold);
});
const __VLS_ctx = {};
let __VLS_components;
let __VLS_intrinsics;
let __VLS_directives;
void __VLS_ctx, __VLS_components, __VLS_intrinsics, __VLS_directives;
const __VLS_template = () => {
    __VLS_withDotValue(ui, {});
    __VLS_withDotValue(state, {});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        id: "voice",
        ...{ class: ([{ show: ui.value.voiceOpen }, 'state-' + ui.value.phase]) },
    });
    /** @type {__VLS_StyleScopedClasses['show']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "voice-top" },
    });
    /** @type {__VLS_StyleScopedClasses['voice-top']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (__VLS_unwrap(closeVoice, {})) },
        ...{ class: "icon-btn" },
        'aria-label': "关闭",
    });
    /** @type {__VLS_StyleScopedClasses['icon-btn']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
        width: "20",
        height: "20",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        'stroke-width': "2",
        'stroke-linecap': "round",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M6 6l12 12M18 6L6 18",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "m" },
    });
    /** @type {__VLS_StyleScopedClasses['m']} */ ;
    (__VLS_unwrap(modelName, {}));
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (toggleSpeaker) },
        ...{ class: "icon-btn" },
        'aria-label': "播报开关",
    });
    /** @type {__VLS_StyleScopedClasses['icon-btn']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
        width: "20",
        height: "20",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        'stroke-width': "1.8",
        'stroke-linecap': "round",
        'stroke-linejoin': "round",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M11 5L6 9H3v6h3l5 4V5z",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M15.5 8.5a5 5 0 0 1 0 7",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M18.5 5.5a9 9 0 0 1 0 13",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "orb-wrap" },
        ...{ style: ({ '--lvl': ui.value.level.toFixed(3) }) },
    });
    /** @type {__VLS_StyleScopedClasses['orb-wrap']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "orb" },
    });
    /** @type {__VLS_StyleScopedClasses['orb']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "halo" },
    });
    /** @type {__VLS_StyleScopedClasses['halo']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "arc" },
    });
    /** @type {__VLS_StyleScopedClasses['arc']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "ring r1" },
    });
    /** @type {__VLS_StyleScopedClasses['ring']} */ ;
    /** @type {__VLS_StyleScopedClasses['r1']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "ring r2" },
    });
    /** @type {__VLS_StyleScopedClasses['ring']} */ ;
    /** @type {__VLS_StyleScopedClasses['r2']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "core" },
    });
    /** @type {__VLS_StyleScopedClasses['core']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "voice-status" },
    });
    /** @type {__VLS_StyleScopedClasses['voice-status']} */ ;
    (__VLS_unwrap(statusText, {}));
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "voice-text" },
        ...{ class: ({ dim: ui.value.voiceDim }) },
    });
    const __VLS_0 = __VLS_asFunctionalDirective(__VLS_directives.vShow, {});
    __VLS_0(__VLS_nonNull(null), { ...__VLS_directiveBindingRestFields, value: (ui.value.voiceText), }, ...__VLS_directiveHookArgsRest(__VLS_0));
    /** @type {__VLS_StyleScopedClasses['voice-text']} */ ;
    /** @type {__VLS_StyleScopedClasses['dim']} */ ;
    (ui.value.voiceText);
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "voice-bottom" },
    });
    /** @type {__VLS_StyleScopedClasses['voice-bottom']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onPointerdown: (...[$event]) => {
                void $event;
                return (__VLS_unwrap(beginHold, {})($event));
                // @ts-ignore
                [ui, ui, ui, ui, ui, ui, closeVoice, modelName, statusText, beginHold,];
            } },
        ...{ onKeydown: (onKeydown) },
        ...{ onKeyup: (onKeyup) },
        id: "voiceBtn",
        ...{ class: ({ holding: ui.value.holding, rec: ui.value.phase === 'listening' }) },
        'aria-label': "录音",
    });
    /** @type {__VLS_StyleScopedClasses['holding']} */ ;
    /** @type {__VLS_StyleScopedClasses['rec']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
        width: "28",
        height: "28",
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
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "voice-hint" },
    });
    /** @type {__VLS_StyleScopedClasses['voice-hint']} */ ;
    (state.value.realtimeMode ? '实时对话中：直接说话即可，回答可随时打断 · 点麦克风结束' : '按住说话，松开即发送 · 播报中按下可打断');
    // @ts-ignore
    [ui, ui, state,];
    return {};
};
void [__VLS_template];
const __VLS_export = (await import('vue')).defineComponent({});
export default {};
