/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/template-helpers.d.ts" />
/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/props-fallback.d.ts" />
import { computed, ref, watch, onUnmounted } from 'vue';
import { mdToHtml, createStreamMarkdownRenderer, escapeHtml, extractCodeBlocks } from '../lib/md';
import { speak } from '../lib/tts';
import { toast, activeConv } from '../lib/state';
import { openCodeViewer } from '../lib/api';
const { defineProps, defineEmits, withDefaults, } = {};
const props = withDefaults(defineProps(), {
    branchCount: 0,
    branchActive: -1,
    branchPreviews: () => [],
    canRegen: false,
});
const emit = defineEmits();
const renderStream = createStreamMarkdownRenderer();
const html = computed(() => props.content ? (props.streaming ? renderStream(props.content) : mdToHtml(props.content)) : '');
const hasText = computed(() => !!props.content.trim());
/** 只有“还在思考、还没开始回答”时自动展开，正文一出就收起来，不挤占版面 */
const reasoningOpen = computed(() => !!props.streaming && !hasText.value);
const menu = ref(false);
const pressing = ref(false);
let holdTimer = null;
let closeHandler = null;
let startX = 0;
let startY = 0;
function openMenu() {
    menu.value = true;
    pressing.value = false;
    closeHandler = (ev) => {
        if (!ev.target?.closest?.('.msg-menu')) {
            menu.value = false;
            if (closeHandler)
                window.removeEventListener('pointerdown', closeHandler);
        }
    };
    setTimeout(() => {
        if (closeHandler)
            window.addEventListener('pointerdown', closeHandler);
    }, 0);
}
function onDown(e) {
    startX = e.clientX;
    startY = e.clientY;
    pressing.value = true;
    if (holdTimer)
        clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
        // 长按成立：给一下震动反馈（支持的设备）
        navigator.vibrate?.(8);
        openMenu();
    }, 480);
}
/** 手指一移动就取消长按——否则滚屏时会在半路弹出菜单 */
function onMove(e) {
    if (!pressing.value)
        return;
    if (Math.abs(e.clientX - startX) > 8 || Math.abs(e.clientY - startY) > 8) {
        if (holdTimer)
            clearTimeout(holdTimer);
        holdTimer = null;
        pressing.value = false;
    }
}
function onUp() {
    if (holdTimer)
        clearTimeout(holdTimer);
    holdTimer = null;
    pressing.value = false;
}
onUnmounted(() => {
    if (holdTimer)
        clearTimeout(holdTimer);
    if (closeHandler)
        window.removeEventListener('pointerdown', closeHandler);
    document.removeEventListener('pointerdown', onDocDown, true);
});
async function copy() {
    menu.value = false;
    try {
        await navigator.clipboard.writeText(props.content);
        toast('已复制');
    }
    catch {
        toast('复制失败');
    }
}
async function shareIt() {
    menu.value = false;
    try {
        if (navigator.share) {
            await navigator.share({ text: props.content });
        }
        else {
            await navigator.clipboard.writeText(props.content);
            toast('此设备不支持分享面板，已复制全文');
        }
    }
    catch {
        /* 用户取消分享不算错误 */
    }
}
function speakIt() {
    menu.value = false;
    speak(props.content);
}
function edit() {
    menu.value = false;
    if (typeof props.index === 'number')
        emit('edit', props.index, props.content, props.images);
}
function regen() {
    menu.value = false;
    emit('regenerate');
}
/* 工作区文件条目：点开代码阅读器，直接看 AI 改完的文件 */
function openWsFile(path) {
    const ws = activeConv()?.ws;
    if (!ws) {
        toast('这个对话没有绑定工作区');
        return;
    }
    void openCodeViewer(ws, path);
}
/* ---------------- Artifacts 预览（HTML 代码块渲染） ---------------- */
const htmlBlocks = computed(() => extractCodeBlocks(props.content || '').filter((b) => b.lang.toLowerCase() === 'html' || /<html[\s>]|<!doctype/i.test(b.code)));
const previewing = ref(false);
const previewIdx = ref(0);
const previewSrc = ref('');
const refreshKey = ref(0);
let previewTimer = null;
function openPreview() {
    previewIdx.value = 0;
    previewSrc.value = htmlBlocks.value[0]?.code || '';
    refreshKey.value++;
    previewing.value = true;
}
function switchBlock(i) {
    previewIdx.value = i;
    previewSrc.value = htmlBlocks.value[i]?.code || '';
    refreshKey.value++;
}
function refreshPreview() {
    previewSrc.value = htmlBlocks.value[previewIdx.value]?.code || '';
    refreshKey.value++;
}
function closePreview() {
    previewing.value = false;
}
watch(() => props.content, () => {
    if (!previewing.value)
        return;
    if (previewTimer)
        clearTimeout(previewTimer);
    // 生成中节流刷新，避免 iframe 每帧重载闪烁
    previewTimer = setTimeout(() => {
        previewSrc.value = htmlBlocks.value[previewIdx.value]?.code || '';
    }, 900);
});
/* ---------------- 版本切换器（多版本回答，回答下方 ‹ n/m ›，GPT 式） ---------------- */
const railExpanded = ref(false);
function toggleRail() {
    railExpanded.value = !railExpanded.value;
    if (railExpanded.value)
        navigator.vibrate?.(8);
}
function pickBranch(idx) {
    railExpanded.value = false;
    navigator.vibrate?.(8);
    emit('switchBranch', idx);
}
function onDocDown(e) {
    if (!e.target?.closest?.('.ver-wrap'))
        railExpanded.value = false;
}
watch(railExpanded, (v) => {
    if (v)
        document.addEventListener('pointerdown', onDocDown, true);
    else
        document.removeEventListener('pointerdown', onDocDown, true);
});
const sourcesHtml = computed(() => {
    const list = props.sources || [];
    if (!list.length)
        return '';
    const items = list
        .map((s) => `<li><b>[${s.index}]</b><span><a href="${escapeHtml(s.url)}" target="_blank" rel="noopener">${escapeHtml(s.title)}</a><span class="meta">${escapeHtml([s.site, s.date].filter(Boolean).join(' · '))}</span></span></li>`)
        .join('');
    return `<details class="sources"><summary>引用 ${list.length} 篇资料</summary><ol>${items}</ol></details>`;
});
/* ---------------- 用量与费用（回答下方的小字） ---------------- */
function fmtTok(n) {
    const v = Number(n || 0);
    return v >= 1000 ? (v / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(v);
}
function fmtCost(c) {
    return c >= 1 ? c.toFixed(2) : c >= 0.01 ? c.toFixed(3) : c.toFixed(4);
}
const usageTitle = computed(() => {
    const u = props.usage;
    if (!u)
        return '';
    const parts = [u.model ? `模型 ${u.model}` : '', u.cached ? `缓存命中 ${u.cached} tokens` : '', u.price_source ? `单价来源：${u.price_source}` : ''];
    return parts.filter(Boolean).join(' · ');
});
const __VLS_defaults = {
    branchCount: 0,
    branchActive: -1,
    branchPreviews: () => [],
    canRegen: false,
};
void __VLS_defaults;
const __VLS_ctx = {
    ...{},
    ...{},
    ...{},
    ...{},
};
let __VLS_components;
let __VLS_intrinsics;
let __VLS_directives;
void __VLS_ctx, __VLS_components, __VLS_intrinsics, __VLS_directives;
const __VLS_template = () => {
    __VLS_withDotValue(menu, {});
    __VLS_withDotValue(hasText, {});
    __VLS_withDotValue(html, {});
    __VLS_withDotValue(htmlBlocks, {});
    __VLS_withDotValue(sourcesHtml, {});
    __VLS_withDotValue(railExpanded, {});
    __VLS_withDotValue(previewing, {});
    __VLS_withDotValue(previewIdx, {});
    __VLS_withDotValue(previewSrc, {});
    void {};
    /** @type {__VLS_StyleScopedClasses['msg']} */ ;
    /** @type {__VLS_StyleScopedClasses['pressing']} */ ;
    /** @type {__VLS_StyleScopedClasses['msg']} */ ;
    /** @type {__VLS_StyleScopedClasses['bubble']} */ ;
    /** @type {__VLS_StyleScopedClasses['msg']} */ ;
    /** @type {__VLS_StyleScopedClasses['md']} */ ;
    /** @type {__VLS_StyleScopedClasses['msg']} */ ;
    /** @type {__VLS_StyleScopedClasses['msg-menu']} */ ;
    /** @type {__VLS_StyleScopedClasses['msg-menu']} */ ;
    /** @type {__VLS_StyleScopedClasses['msg-menu']} */ ;
    /** @type {__VLS_StyleScopedClasses['ai-imgs']} */ ;
    /** @type {__VLS_StyleScopedClasses['ws-file']} */ ;
    /** @type {__VLS_StyleScopedClasses['wf-badge']} */ ;
    /** @type {__VLS_StyleScopedClasses['pv-open']} */ ;
    /** @type {__VLS_StyleScopedClasses['pv-tabs']} */ ;
    /** @type {__VLS_StyleScopedClasses['pv-tabs']} */ ;
    /** @type {__VLS_StyleScopedClasses['pv-tabs']} */ ;
    /** @type {__VLS_StyleScopedClasses['pv-btn']} */ ;
    /** @type {__VLS_StyleScopedClasses['ver-btn']} */ ;
    /** @type {__VLS_StyleScopedClasses['ver-btn']} */ ;
    /** @type {__VLS_StyleScopedClasses['ver-count']} */ ;
    /** @type {__VLS_StyleScopedClasses['bp-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    /** @type {__VLS_StyleScopedClasses['bp-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    /** @type {__VLS_StyleScopedClasses['bp-txt']} */ ;
    /** @type {__VLS_StyleScopedClasses['bp-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    /** @type {__VLS_StyleScopedClasses['bp-arrow']} */ ;
    /** @type {__VLS_StyleScopedClasses['pv-enter-active']} */ ;
    /** @type {__VLS_StyleScopedClasses['pv-sheet']} */ ;
    /** @type {__VLS_StyleScopedClasses['pv-leave-active']} */ ;
    /** @type {__VLS_StyleScopedClasses['pv-sheet']} */ ;
    /** @type {__VLS_StyleScopedClasses['pv-enter-from']} */ ;
    /** @type {__VLS_StyleScopedClasses['pv-sheet']} */ ;
    /** @type {__VLS_StyleScopedClasses['pv-leave-to']} */ ;
    /** @type {__VLS_StyleScopedClasses['pv-sheet']} */ ;
    /** @type {__VLS_StyleScopedClasses['reasoning']} */ ;
    /** @type {__VLS_StyleScopedClasses['reasoning']} */ ;
    /** @type {__VLS_StyleScopedClasses['reasoning']} */ ;
    /** @type {__VLS_StyleScopedClasses['reasoning']} */ ;
    if (__VLS_ctx.role === 'user') {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ onPointerdown: (onDown) },
            ...{ onPointermove: (onMove) },
            ...{ onPointerup: (onUp) },
            ...{ onPointercancel: (onUp) },
            ...{ onPointerleave: (onUp) },
            ...{ onContextmenu: (openMenu) },
            ...{ class: "msg user" },
            ...{ class: ({ pressing: __VLS_unwrap(pressing, {}) }) },
        });
        /** @type {__VLS_StyleScopedClasses['msg']} */ ;
        /** @type {__VLS_StyleScopedClasses['user']} */ ;
        /** @type {__VLS_StyleScopedClasses['pressing']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "bubble" },
        });
        /** @type {__VLS_StyleScopedClasses['bubble']} */ ;
        if (__VLS_ctx.files && __VLS_ctx.files.length) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "file-chips" },
            });
            /** @type {__VLS_StyleScopedClasses['file-chips']} */ ;
            const __VLS_0 = __VLS_tryAsConstant((__VLS_ctx.files));
            for (const [f, i] of __VLS_vFor(__VLS_nonNull(__VLS_0))) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    key: (i),
                    ...{ class: "file-chip" },
                });
                /** @type {__VLS_StyleScopedClasses['file-chip']} */ ;
                (f.name);
                (f.chars);
                // @ts-ignore
                [role, pressing, files, files, files,];
            }
        }
        if (__VLS_ctx.images && __VLS_ctx.images.length) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "ub-imgs" },
            });
            /** @type {__VLS_StyleScopedClasses['ub-imgs']} */ ;
            const __VLS_1 = __VLS_tryAsConstant((__VLS_ctx.images));
            for (const [u, i] of __VLS_vFor(__VLS_nonNull(__VLS_1))) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.img)({
                    key: (i),
                    src: (u),
                    alt: "",
                });
                // @ts-ignore
                [images, images, images,];
            }
        }
        if (__VLS_ctx.content) {
            (__VLS_ctx.content);
        }
        if (menu.value) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "msg-menu user-menu" },
            });
            /** @type {__VLS_StyleScopedClasses['msg-menu']} */ ;
            /** @type {__VLS_StyleScopedClasses['user-menu']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (edit) },
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                width: "15",
                height: "15",
                viewBox: "0 0 24 24",
                fill: "none",
                stroke: "currentColor",
                'stroke-width': "1.9",
                'stroke-linecap': "round",
                'stroke-linejoin': "round",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M12 20h9",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (copy) },
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                width: "15",
                height: "15",
                viewBox: "0 0 24 24",
                fill: "none",
                stroke: "currentColor",
                'stroke-width': "1.8",
                'stroke-linecap': "round",
                'stroke-linejoin': "round",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.rect)({
                x: "9",
                y: "9",
                width: "12",
                height: "12",
                rx: "2",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M5 15V5a2 2 0 0 1 2-2h10",
            });
        }
    }
    else {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ onPointerdown: (onDown) },
            ...{ onPointermove: (onMove) },
            ...{ onPointerup: (onUp) },
            ...{ onPointercancel: (onUp) },
            ...{ onPointerleave: (onUp) },
            ...{ onContextmenu: (openMenu) },
            ...{ class: "msg assistant" },
            ...{ class: ({ pressing: __VLS_unwrap(pressing, {}) }) },
        });
        /** @type {__VLS_StyleScopedClasses['msg']} */ ;
        /** @type {__VLS_StyleScopedClasses['assistant']} */ ;
        /** @type {__VLS_StyleScopedClasses['pressing']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "assistant-body" },
        });
        /** @type {__VLS_StyleScopedClasses['assistant-body']} */ ;
        if (__VLS_ctx.note) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "search-line" },
            });
            /** @type {__VLS_StyleScopedClasses['search-line']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({
                ...{ class: "spin" },
            });
            /** @type {__VLS_StyleScopedClasses['spin']} */ ;
            (__VLS_ctx.note);
        }
        if (__VLS_ctx.thinking) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "dots" },
            });
            /** @type {__VLS_StyleScopedClasses['dots']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({});
        }
        if (__VLS_ctx.reasoning) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.details, __VLS_intrinsics.details)({
                ...{ class: "reasoning" },
                open: (__VLS_unwrap(reasoningOpen, {})),
            });
            /** @type {__VLS_StyleScopedClasses['reasoning']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.summary, __VLS_intrinsics.summary)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                width: "13",
                height: "13",
                viewBox: "0 0 24 24",
                fill: "none",
                stroke: "currentColor",
                'stroke-width': "1.8",
                'stroke-linecap': "round",
                'stroke-linejoin': "round",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M12 3a6 6 0 0 0-3.6 10.8c.5.4.8 1 .8 1.6V17h5.6v-1.6c0-.6.3-1.2.8-1.6A6 6 0 0 0 12 3z",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M10 20h4",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            (__VLS_ctx.streaming && !hasText.value ? '正在思考…' : '思考过程');
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "r-count" },
            });
            /** @type {__VLS_StyleScopedClasses['r-count']} */ ;
            (__VLS_ctx.reasoning.length);
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "r-body" },
            });
            /** @type {__VLS_StyleScopedClasses['r-body']} */ ;
            (__VLS_ctx.reasoning);
        }
        if (html.value) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "md" },
            });
            const __VLS_2 = __VLS_asFunctionalDirective(__VLS_directives.vHtml, {});
            __VLS_2(__VLS_nonNull(null), { ...__VLS_directiveBindingRestFields, value: (html.value), }, ...__VLS_directiveHookArgsRest(__VLS_2));
            /** @type {__VLS_StyleScopedClasses['md']} */ ;
        }
        if (__VLS_ctx.streaming && hasText.value) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "caret" },
            });
            /** @type {__VLS_StyleScopedClasses['caret']} */ ;
        }
        if (__VLS_ctx.images && __VLS_ctx.images.length) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "ub-imgs ai-imgs" },
            });
            /** @type {__VLS_StyleScopedClasses['ub-imgs']} */ ;
            /** @type {__VLS_StyleScopedClasses['ai-imgs']} */ ;
            const __VLS_3 = __VLS_tryAsConstant((__VLS_ctx.images));
            for (const [u, i] of __VLS_vFor(__VLS_nonNull(__VLS_3))) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.img)({
                    key: (i),
                    src: (u),
                    alt: "生成的图片",
                });
                // @ts-ignore
                [pressing, images, images, images, content, content, menu, note, note, thinking, reasoning, reasoning, reasoning, reasoningOpen, streaming, streaming, hasText, hasText, html, html,];
            }
        }
        if (__VLS_ctx.wsFiles && __VLS_ctx.wsFiles.length) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "ws-files" },
            });
            /** @type {__VLS_StyleScopedClasses['ws-files']} */ ;
            const __VLS_4 = __VLS_tryAsConstant((__VLS_ctx.wsFiles));
            for (const [f] of __VLS_vFor(__VLS_nonNull(__VLS_4))) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                    ...{ onClick: (...[$event]) => {
                            void $event;
                            if (!!(__VLS_ctx.role === 'user'))
                                throw 0;
                            if (!(__VLS_ctx.wsFiles && __VLS_ctx.wsFiles.length))
                                throw 0;
                            return (openWsFile(f.path));
                            // @ts-ignore
                            [wsFiles, wsFiles, wsFiles,];
                        } },
                    key: (f.path),
                    ...{ class: "ws-file" },
                });
                /** @type {__VLS_StyleScopedClasses['ws-file']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "wf-badge" },
                    ...{ class: ({ w: f.written }) },
                });
                /** @type {__VLS_StyleScopedClasses['wf-badge']} */ ;
                /** @type {__VLS_StyleScopedClasses['w']} */ ;
                (f.written ? '改' : '读');
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "wf-path" },
                });
                /** @type {__VLS_StyleScopedClasses['wf-path']} */ ;
                (f.path);
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "wf-go" },
                });
                /** @type {__VLS_StyleScopedClasses['wf-go']} */ ;
                // @ts-ignore
                [];
            }
        }
        if (__VLS_ctx.actions && hasText.value) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "msg-actions" },
            });
            /** @type {__VLS_StyleScopedClasses['msg-actions']} */ ;
            if (htmlBlocks.value.length) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                    ...{ onClick: (openPreview) },
                    ...{ class: "pv-open" },
                    'aria-label': "预览",
                });
                /** @type {__VLS_StyleScopedClasses['pv-open']} */ ;
            }
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (speakIt) },
                ...{ class: "speak" },
                'aria-label': "朗读",
            });
            /** @type {__VLS_StyleScopedClasses['speak']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                width: "16",
                height: "16",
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
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (copy) },
                ...{ class: "copy" },
                'aria-label': "复制",
            });
            /** @type {__VLS_StyleScopedClasses['copy']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                width: "15",
                height: "15",
                viewBox: "0 0 24 24",
                fill: "none",
                stroke: "currentColor",
                'stroke-width': "1.8",
                'stroke-linecap': "round",
                'stroke-linejoin': "round",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.rect)({
                x: "9",
                y: "9",
                width: "12",
                height: "12",
                rx: "2",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M5 15V5a2 2 0 0 1 2-2h10",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (regen) },
                ...{ class: "regen" },
                'aria-label': "重新生成",
            });
            /** @type {__VLS_StyleScopedClasses['regen']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                width: "15",
                height: "15",
                viewBox: "0 0 24 24",
                fill: "none",
                stroke: "currentColor",
                'stroke-width': "1.9",
                'stroke-linecap': "round",
                'stroke-linejoin': "round",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M20 12a8 8 0 1 1-2.4-5.7",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M20 5v5h-5",
            });
        }
        if (__VLS_ctx.usage && !__VLS_ctx.streaming) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "usage-line" },
                title: (__VLS_unwrap(usageTitle, {})),
            });
            /** @type {__VLS_StyleScopedClasses['usage-line']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            (fmtTok(__VLS_ctx.usage.prompt));
            (fmtTok(__VLS_ctx.usage.completion));
            if (__VLS_ctx.usage.cost != null) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
                (fmtCost(__VLS_ctx.usage.cost));
            }
            else {
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            }
        }
        if (sourcesHtml.value) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "src-holder" },
            });
            const __VLS_5 = __VLS_asFunctionalDirective(__VLS_directives.vHtml, {});
            __VLS_5(__VLS_nonNull(null), { ...__VLS_directiveBindingRestFields, value: (sourcesHtml.value), }, ...__VLS_directiveHookArgsRest(__VLS_5));
            /** @type {__VLS_StyleScopedClasses['src-holder']} */ ;
        }
        if (__VLS_ctx.error) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "err-note" },
            });
            /** @type {__VLS_StyleScopedClasses['err-note']} */ ;
            (__VLS_ctx.error);
        }
        if (__VLS_ctx.branchCount > 1) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "ver-wrap" },
            });
            /** @type {__VLS_StyleScopedClasses['ver-wrap']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "ver-nav" },
            });
            /** @type {__VLS_StyleScopedClasses['ver-nav']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!!(__VLS_ctx.role === 'user'))
                            throw 0;
                        if (!(__VLS_ctx.branchCount > 1))
                            throw 0;
                        return (pickBranch(__VLS_ctx.branchActive - 1));
                        // @ts-ignore
                        [streaming, hasText, actions, htmlBlocks, usage, usage, usage, usage, usage, usageTitle, sourcesHtml, sourcesHtml, error, error, branchCount, branchActive,];
                    } },
                ...{ class: "ver-btn" },
                disabled: (__VLS_ctx.branchActive <= 0),
                'aria-label': "上一版本",
            });
            /** @type {__VLS_StyleScopedClasses['ver-btn']} */ ;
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
                d: "M15 18l-6-6 6-6",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (toggleRail) },
                ...{ class: "ver-count" },
                'aria-label': "版本列表",
            });
            /** @type {__VLS_StyleScopedClasses['ver-count']} */ ;
            (__VLS_ctx.branchActive + 1);
            (__VLS_ctx.branchCount);
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!!(__VLS_ctx.role === 'user'))
                            throw 0;
                        if (!(__VLS_ctx.branchCount > 1))
                            throw 0;
                        return (pickBranch(__VLS_ctx.branchActive + 1));
                        // @ts-ignore
                        [branchCount, branchActive, branchActive, branchActive,];
                    } },
                ...{ class: "ver-btn" },
                disabled: (__VLS_ctx.branchActive >= __VLS_ctx.branchCount - 1),
                'aria-label': "下一版本",
            });
            /** @type {__VLS_StyleScopedClasses['ver-btn']} */ ;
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
                d: "M9 6l6 6-6 6",
            });
            let __VLS_6;
            /** @ts-ignore @type { | typeof __VLS_components.Transition | typeof __VLS_components.Transition} */
            Transition;
            // @ts-ignore
            const __VLS_7 = __VLS_asFunctionalComponent1(__VLS_6, new __VLS_6({
                // @ts-ignore
                name: "bp",
            }));
            const __VLS_8 = __VLS_7({
                name: "bp",
            }, ...__VLS_functionalComponentArgsRest(__VLS_7));
            var __VLS_9;
            const { default: __VLS_11 } = __VLS_nonNull(__VLS_9.slots);
            if (railExpanded.value) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ onPointerdown: () => { } },
                    ...{ class: "branch-panel" },
                });
                /** @type {__VLS_StyleScopedClasses['branch-panel']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ class: "bp-list" },
                });
                /** @type {__VLS_StyleScopedClasses['bp-list']} */ ;
                const __VLS_12 = __VLS_tryAsConstant((__VLS_ctx.branchCount));
                for (const [n] of __VLS_vFor(__VLS_nonNull(__VLS_12))) {
                    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                        ...{ onClick: (...[$event]) => {
                                void $event;
                                if (!!(__VLS_ctx.role === 'user'))
                                    throw 0;
                                if (!(__VLS_ctx.branchCount > 1))
                                    throw 0;
                                if (!(railExpanded.value))
                                    throw 0;
                                return (pickBranch(n - 1));
                                // @ts-ignore
                                [branchCount, branchCount, branchActive, railExpanded,];
                            } },
                        key: (n),
                        ...{ class: "bp-row" },
                        ...{ class: ({ on: n - 1 === __VLS_ctx.branchActive }) },
                    });
                    /** @type {__VLS_StyleScopedClasses['bp-row']} */ ;
                    /** @type {__VLS_StyleScopedClasses['on']} */ ;
                    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                        ...{ class: "bp-txt" },
                    });
                    /** @type {__VLS_StyleScopedClasses['bp-txt']} */ ;
                    (__VLS_ctx.branchPreviews[n - 1] || '（空）');
                    __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                        ...{ class: "bp-arrow" },
                        width: "13",
                        height: "13",
                        viewBox: "0 0 24 24",
                        fill: "none",
                        stroke: "currentColor",
                        'stroke-width': "2",
                        'stroke-linecap': "round",
                        'stroke-linejoin': "round",
                    });
                    /** @type {__VLS_StyleScopedClasses['bp-arrow']} */ ;
                    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                        d: "M9 6l6 6-6 6",
                    });
                    // @ts-ignore
                    [branchActive, branchPreviews,];
                }
                if (__VLS_ctx.canRegen) {
                    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                        ...{ onClick: (...[$event]) => {
                                void $event;
                                if (!!(__VLS_ctx.role === 'user'))
                                    throw 0;
                                if (!(__VLS_ctx.branchCount > 1))
                                    throw 0;
                                if (!(railExpanded.value))
                                    throw 0;
                                if (!(__VLS_ctx.canRegen))
                                    throw 0;
                                __VLS_unwrap(emit, {})('regenerate');
                                railExpanded.value = false;
                                // @ts-ignore
                                [railExpanded, canRegen, emit,];
                            } },
                        ...{ class: "bp-row bp-regen" },
                    });
                    /** @type {__VLS_StyleScopedClasses['bp-row']} */ ;
                    /** @type {__VLS_StyleScopedClasses['bp-regen']} */ ;
                    __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                        ...{ class: "bp-arrow" },
                        width: "13",
                        height: "13",
                        viewBox: "0 0 24 24",
                        fill: "none",
                        stroke: "currentColor",
                        'stroke-width': "2",
                        'stroke-linecap': "round",
                        'stroke-linejoin': "round",
                    });
                    /** @type {__VLS_StyleScopedClasses['bp-arrow']} */ ;
                    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                        d: "M20 12a8 8 0 1 1-2.4-5.7",
                    });
                    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                        d: "M20 5v5h-5",
                    });
                    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                        ...{ class: "bp-txt" },
                    });
                    /** @type {__VLS_StyleScopedClasses['bp-txt']} */ ;
                }
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ class: "bp-hint" },
                });
                /** @type {__VLS_StyleScopedClasses['bp-hint']} */ ;
            }
            // @ts-ignore
            [];
        }
        if (menu.value) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "msg-menu" },
            });
            /** @type {__VLS_StyleScopedClasses['msg-menu']} */ ;
            if (htmlBlocks.value.length) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                    ...{ onClick: (openPreview) },
                });
                __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                    width: "15",
                    height: "15",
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
                __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                    d: "M10 9l5 3-5 3z",
                });
            }
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (speakIt) },
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                width: "15",
                height: "15",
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
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (copy) },
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                width: "15",
                height: "15",
                viewBox: "0 0 24 24",
                fill: "none",
                stroke: "currentColor",
                'stroke-width': "1.8",
                'stroke-linecap': "round",
                'stroke-linejoin': "round",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.rect)({
                x: "9",
                y: "9",
                width: "12",
                height: "12",
                rx: "2",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M5 15V5a2 2 0 0 1 2-2h10",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (shareIt) },
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                width: "15",
                height: "15",
                viewBox: "0 0 24 24",
                fill: "none",
                stroke: "currentColor",
                'stroke-width': "1.8",
                'stroke-linecap': "round",
                'stroke-linejoin': "round",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M12 15V4M8 7l4-4 4 4",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (regen) },
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                width: "15",
                height: "15",
                viewBox: "0 0 24 24",
                fill: "none",
                stroke: "currentColor",
                'stroke-width': "1.9",
                'stroke-linecap': "round",
                'stroke-linejoin': "round",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M20 12a8 8 0 1 1-2.4-5.7",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M20 5v5h-5",
            });
        }
    }
    let __VLS_13;
    /** @ts-ignore @type { | typeof __VLS_components.Teleport | typeof __VLS_components.Teleport} */
    Teleport;
    // @ts-ignore
    const __VLS_14 = __VLS_asFunctionalComponent1(__VLS_13, new __VLS_13({
        // @ts-ignore
        to: "body",
    }));
    const __VLS_15 = __VLS_14({
        to: "body",
    }, ...__VLS_functionalComponentArgsRest(__VLS_14));
    var __VLS_16;
    const { default: __VLS_18 } = __VLS_nonNull(__VLS_16.slots);
    let __VLS_19;
    /** @ts-ignore @type { | typeof __VLS_components.Transition | typeof __VLS_components.Transition} */
    Transition;
    // @ts-ignore
    const __VLS_20 = __VLS_asFunctionalComponent1(__VLS_19, new __VLS_19({
        // @ts-ignore
        name: "pv",
    }));
    const __VLS_21 = __VLS_20({
        name: "pv",
    }, ...__VLS_functionalComponentArgsRest(__VLS_20));
    var __VLS_22;
    const { default: __VLS_24 } = __VLS_nonNull(__VLS_22.slots);
    if (previewing.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ onClick: (closePreview) },
            ...{ class: "pv-overlay" },
        });
        /** @type {__VLS_StyleScopedClasses['pv-overlay']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "pv-sheet" },
        });
        /** @type {__VLS_StyleScopedClasses['pv-sheet']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "pv-handle" },
        });
        /** @type {__VLS_StyleScopedClasses['pv-handle']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "pv-head" },
        });
        /** @type {__VLS_StyleScopedClasses['pv-head']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "pv-t" },
        });
        /** @type {__VLS_StyleScopedClasses['pv-t']} */ ;
        if (htmlBlocks.value.length > 1) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "pv-tabs" },
            });
            /** @type {__VLS_StyleScopedClasses['pv-tabs']} */ ;
            const __VLS_25 = __VLS_tryAsConstant((htmlBlocks.value));
            for (const [_, i] of __VLS_vFor(__VLS_nonNull(__VLS_25))) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                    ...{ onClick: (...[$event]) => {
                            void $event;
                            if (!(previewing.value))
                                throw 0;
                            if (!(htmlBlocks.value.length > 1))
                                throw 0;
                            return (switchBlock(i));
                            // @ts-ignore
                            [menu, htmlBlocks, htmlBlocks, htmlBlocks, previewing,];
                        } },
                    key: (i),
                    ...{ class: ({ on: previewIdx.value === i }) },
                });
                /** @type {__VLS_StyleScopedClasses['on']} */ ;
                (i + 1);
                // @ts-ignore
                [previewIdx,];
            }
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (refreshPreview) },
            ...{ class: "pv-btn" },
        });
        /** @type {__VLS_StyleScopedClasses['pv-btn']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (closePreview) },
            ...{ class: "pv-btn close" },
        });
        /** @type {__VLS_StyleScopedClasses['pv-btn']} */ ;
        /** @type {__VLS_StyleScopedClasses['close']} */ ;
        if (previewSrc.value) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.iframe, __VLS_intrinsics.iframe)({
                key: (__VLS_unwrap(refreshKey, {})),
                ...{ class: "pv-frame" },
                srcdoc: (previewSrc.value),
                sandbox: "allow-scripts allow-modals allow-forms allow-popups",
            });
            /** @type {__VLS_StyleScopedClasses['pv-frame']} */ ;
        }
    }
    // @ts-ignore
    [previewSrc, previewSrc, refreshKey,];
    // @ts-ignore
    [];
    // @ts-ignore
    [];
    return {};
};
void [__VLS_template];
const __VLS_export = (await import('vue')).defineComponent({
    __typeEmits: {},
    __defaults: __VLS_defaults,
    __typeProps: {},
});
export default {};
