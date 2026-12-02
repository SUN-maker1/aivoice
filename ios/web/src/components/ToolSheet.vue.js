/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/template-helpers.d.ts" />
/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/props-fallback.d.ts" />
import { computed } from 'vue';
import { state, ui, toast } from '../lib/state';
import { closeToolSheet, openModelSheet, openKbSheet, openFsSheet } from '../lib/api';
import { pickImages } from '../lib/images';
import { pickFiles } from '../lib/files';
import { useSheetDrag } from '../lib/sheetDrag';
import { activeModelMeta, fmtCtx } from '../lib/models';
const MODES = ['auto', 'on', 'off'];
const LABELS = { auto: '自动', on: '开', off: '关' };
const HINTS = {
    auto: '按问题自动判断是否需要搜索',
    on: '每次回答前都会先搜索',
    off: '不联网，只用模型自带知识',
};
const modelName = computed(() => state.cfg.model || '未配置');
const modelCtx = computed(() => fmtCtx(activeModelMeta().ctx));
function cycleSearch() {
    const i = MODES.indexOf(state.searchMode);
    state.searchMode = MODES[(i + 1) % 3];
    localStorage.setItem('aivoice.search', state.searchMode);
}
function toggleImageGen() {
    state.imageGen = !state.imageGen;
    if (state.imageGen)
        state.toolsMode = false;
    toast(state.imageGen ? '下一条消息将直接生图' : '已退出生图');
}
function toggleTools() {
    state.toolsMode = !state.toolsMode;
    if (state.toolsMode)
        state.imageGen = false;
    toast(state.toolsMode ? '工具调用已开启：模型自动决定搜索/生图' : '工具调用已关闭');
}
function toggleRealtime() {
    state.realtimeMode = !state.realtimeMode;
    localStorage.setItem('aivoice.rt', state.realtimeMode ? '1' : '0');
    toast(state.realtimeMode ? '实时语音已开启：进入语音面板即全双工对话' : '实时语音已关闭，恢复按住说话');
}
function cycleVoiceLen() {
    state.voiceLen = state.voiceLen === 'detail' ? 'short' : 'detail';
    localStorage.setItem('aivoice.voicelen', state.voiceLen);
    toast(state.voiceLen === 'detail' ? '语音回答：详细（约400字内）' : '语音回答：简短（约120字内）');
}
function toggleStreamAsr() {
    state.streamAsr = !state.streamAsr;
    localStorage.setItem('aivoice.sasr', state.streamAsr ? '1' : '0');
    toast(state.streamAsr ? '流式识别已开启：按住说话实时出字' : '流式识别已关闭');
}
function camera() {
    closeToolSheet();
    pickImages(true);
}
function gallery() {
    closeToolSheet();
    pickImages(false);
}
function files() {
    closeToolSheet();
    pickFiles();
}
function toKb() {
    closeToolSheet();
    openKbSheet();
}
function toFs() {
    closeToolSheet();
    openFsSheet();
}
function toModel() {
    closeToolSheet();
    openModelSheet();
}
function sheetEl() {
    return document.getElementById('toolSheet');
}
const { down: onHeadDown } = useSheetDrag(sheetEl, closeToolSheet);
const __VLS_ctx = {};
let __VLS_components;
let __VLS_intrinsics;
let __VLS_directives;
void __VLS_ctx, __VLS_components, __VLS_intrinsics, __VLS_directives;
const __VLS_template = () => {
    __VLS_withDotValue(ui, {});
    __VLS_withDotValue(state, {});
    __VLS_withDotValue(HINTS, {});
    __VLS_withDotValue(LABELS, {});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        id: "toolSheet",
        ...{ class: "sheet" },
        ...{ class: ({ open: ui.value.toolSheet }) },
        inert: (!ui.value.toolSheet),
    });
    /** @type {__VLS_StyleScopedClasses['sheet']} */ ;
    /** @type {__VLS_StyleScopedClasses['open']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ onPointerdown: (__VLS_unwrap(onHeadDown, {})) },
        ...{ class: "sheet-head" },
    });
    /** @type {__VLS_StyleScopedClasses['sheet-head']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (__VLS_unwrap(closeToolSheet, {})) },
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
    __VLS_asFunctionalElement1(__VLS_intrinsics.h2, __VLS_intrinsics.h2)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ style: {} },
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "tool-list" },
    });
    /** @type {__VLS_StyleScopedClasses['tool-list']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (cycleSearch) },
        ...{ class: "tool-row" },
        ...{ class: ({ on: state.value.searchMode !== 'off' }) },
    });
    /** @type {__VLS_StyleScopedClasses['tool-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "ico" },
    });
    /** @type {__VLS_StyleScopedClasses['ico']} */ ;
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
    __VLS_asFunctionalElement1(__VLS_intrinsics.circle)({
        cx: "12",
        cy: "12",
        r: "9",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M3 12h18M12 3a15 15 0 0 1 0 18a15 15 0 0 1 0-18z",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "txt" },
    });
    /** @type {__VLS_StyleScopedClasses['txt']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
    (HINTS.value[state.value.searchMode]);
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "state" },
    });
    /** @type {__VLS_StyleScopedClasses['state']} */ ;
    (LABELS.value[state.value.searchMode]);
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (toggleImageGen) },
        ...{ class: "tool-row" },
        ...{ class: ({ on: state.value.imageGen }) },
    });
    /** @type {__VLS_StyleScopedClasses['tool-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "ico" },
    });
    /** @type {__VLS_StyleScopedClasses['ico']} */ ;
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
    __VLS_asFunctionalElement1(__VLS_intrinsics.rect)({
        x: "3",
        y: "5",
        width: "18",
        height: "14",
        rx: "3",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.circle)({
        cx: "9",
        cy: "10",
        r: "1.8",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M4.5 17l4.5-4 3.5 3 3-2.5 4 3.5",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "txt" },
    });
    /** @type {__VLS_StyleScopedClasses['txt']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "state" },
    });
    /** @type {__VLS_StyleScopedClasses['state']} */ ;
    (state.value.imageGen ? '开' : '关');
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (toggleTools) },
        ...{ class: "tool-row" },
        ...{ class: ({ on: state.value.toolsMode }) },
    });
    /** @type {__VLS_StyleScopedClasses['tool-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "ico" },
    });
    /** @type {__VLS_StyleScopedClasses['ico']} */ ;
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
        d: "M14.7 6.3a4.5 4.5 0 0 0-6 5.6L3 17.6V21h3.4l5.7-5.7a4.5 4.5 0 0 0 5.6-6l-3 3-2.4-2.4z",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "txt" },
    });
    /** @type {__VLS_StyleScopedClasses['txt']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "state" },
    });
    /** @type {__VLS_StyleScopedClasses['state']} */ ;
    (state.value.toolsMode ? '开' : '关');
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (toggleRealtime) },
        ...{ class: "tool-row" },
        ...{ class: ({ on: state.value.realtimeMode }) },
    });
    /** @type {__VLS_StyleScopedClasses['tool-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "ico" },
    });
    /** @type {__VLS_StyleScopedClasses['ico']} */ ;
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
        d: "M12 3a9 9 0 0 1 9 9M12 7a5 5 0 0 1 5 5M12 11.5a.5.5 0 1 0 0 1 .5.5 0 0 0 0-1z",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M12 3a9 9 0 0 0 9 9",
        transform: "rotate(180 12 12)",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.circle)({
        cx: "12",
        cy: "12",
        r: "1.2",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "txt" },
    });
    /** @type {__VLS_StyleScopedClasses['txt']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "state" },
    });
    /** @type {__VLS_StyleScopedClasses['state']} */ ;
    (state.value.realtimeMode ? '开' : '关');
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (toggleStreamAsr) },
        ...{ class: "tool-row" },
        ...{ class: ({ on: state.value.streamAsr }) },
    });
    /** @type {__VLS_StyleScopedClasses['tool-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "ico" },
    });
    /** @type {__VLS_StyleScopedClasses['ico']} */ ;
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
        d: "M13 3l-2 7h4l-6 11 1.5-8H7z",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "txt" },
    });
    /** @type {__VLS_StyleScopedClasses['txt']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "state" },
    });
    /** @type {__VLS_StyleScopedClasses['state']} */ ;
    (state.value.streamAsr ? '开' : '关');
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (cycleVoiceLen) },
        ...{ class: "tool-row" },
    });
    /** @type {__VLS_StyleScopedClasses['tool-row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "ico" },
    });
    /** @type {__VLS_StyleScopedClasses['ico']} */ ;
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
        d: "M4 12h16M4 8h10M4 16h7",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "txt" },
    });
    /** @type {__VLS_StyleScopedClasses['txt']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
    (state.value.voiceLen === 'detail' ? '详细：先结论后展开（约400字内）' : '简短：一两句给结论（约120字内）');
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "state" },
    });
    /** @type {__VLS_StyleScopedClasses['state']} */ ;
    (state.value.voiceLen === 'detail' ? '详细' : '简短');
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (toKb) },
        ...{ class: "tool-row" },
    });
    /** @type {__VLS_StyleScopedClasses['tool-row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "ico" },
    });
    /** @type {__VLS_StyleScopedClasses['ico']} */ ;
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
        d: "M4 19.5A2.5 2.5 0 0 1 6.5 17H20V4H6.5A2.5 2.5 0 0 0 4 6.5z",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M8 7.5h8M8 11.5h6",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "txt" },
    });
    /** @type {__VLS_StyleScopedClasses['txt']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (toFs) },
        ...{ class: "tool-row" },
    });
    /** @type {__VLS_StyleScopedClasses['tool-row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "ico" },
    });
    /** @type {__VLS_StyleScopedClasses['ico']} */ ;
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
    __VLS_asFunctionalElement1(__VLS_intrinsics.rect)({
        x: "3",
        y: "4",
        width: "18",
        height: "16",
        rx: "3",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M3 15l4.5-4.5L11 14l3-3 7 6",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.circle)({
        cx: "8.5",
        cy: "8.5",
        r: "1.6",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "txt" },
    });
    /** @type {__VLS_StyleScopedClasses['txt']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (camera) },
        ...{ class: "tool-row" },
    });
    /** @type {__VLS_StyleScopedClasses['tool-row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "ico" },
    });
    /** @type {__VLS_StyleScopedClasses['ico']} */ ;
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
        d: "M3 8.5A2.5 2.5 0 0 1 5.5 6h1.7l1.2-2h6.2l1.2 2h1.7A2.5 2.5 0 0 1 20 8.5v9A2.5 2.5 0 0 1 17.5 20h-11A2.5 2.5 0 0 1 4 17.5z",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.circle)({
        cx: "12",
        cy: "13",
        r: "3.4",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "txt" },
    });
    /** @type {__VLS_StyleScopedClasses['txt']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (gallery) },
        ...{ class: "tool-row" },
    });
    /** @type {__VLS_StyleScopedClasses['tool-row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "ico" },
    });
    /** @type {__VLS_StyleScopedClasses['ico']} */ ;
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
    __VLS_asFunctionalElement1(__VLS_intrinsics.rect)({
        x: "3",
        y: "4",
        width: "18",
        height: "16",
        rx: "3",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.circle)({
        cx: "8.5",
        cy: "9.5",
        r: "1.6",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M4 17l5-4.5 4 3.5 3-2.5 4 3.5",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "txt" },
    });
    /** @type {__VLS_StyleScopedClasses['txt']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (files) },
        ...{ class: "tool-row" },
    });
    /** @type {__VLS_StyleScopedClasses['tool-row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "ico" },
    });
    /** @type {__VLS_StyleScopedClasses['ico']} */ ;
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
        d: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M14 3v5h5",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M9 13h6M9 17h6",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "txt" },
    });
    /** @type {__VLS_StyleScopedClasses['txt']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (toModel) },
        ...{ class: "tool-row" },
    });
    /** @type {__VLS_StyleScopedClasses['tool-row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "ico" },
    });
    /** @type {__VLS_StyleScopedClasses['ico']} */ ;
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
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "txt" },
    });
    /** @type {__VLS_StyleScopedClasses['txt']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
    (__VLS_unwrap(modelCtx, {}));
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "state" },
        ...{ style: {} },
    });
    /** @type {__VLS_StyleScopedClasses['state']} */ ;
    (__VLS_unwrap(modelName, {}));
    // @ts-ignore
    [ui, ui, onHeadDown, closeToolSheet, state, state, state, state, state, state, state, state, state, state, state, state, state, HINTS, LABELS, modelCtx, modelName,];
    return {};
};
void [__VLS_template];
const __VLS_export = (await import('vue')).defineComponent({});
export default {};
