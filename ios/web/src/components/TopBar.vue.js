/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/template-helpers.d.ts" />
/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/props-fallback.d.ts" />
import { computed, ref } from 'vue';
import { state, ui, toast, newConv, activeConv, saveStore } from '../lib/state';
import { openDrawer, apiHeaders, withToken } from '../lib/api';
// 顶部显示当前问答的主题（会话标题），模型名移到工具面板里
const title = computed(() => activeConv()?.title || '新对话');
const menu = ref(false);
const busy = ref(false);
function onNew() {
    if (state.streaming)
        state.abort?.abort();
    const ff = state.folderFilter;
    newConv(ff && ff !== '__ungrouped__' ? ff : undefined);
}
async function shareLink() {
    closeMenu();
    const conv = activeConv();
    if (!conv || !conv.messages.length) {
        toast('当前对话为空');
        return;
    }
    busy.value = true;
    try {
        const res = await fetch(withToken('/api/share'), {
            method: 'POST',
            headers: apiHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
                title: conv.title,
                messages: conv.messages
                    .filter((m) => !m.error && (m.content || '').trim())
                    .map((m) => ({ role: m.role, content: m.content })),
            }),
        });
        const j = await res.json();
        if (j?.ok) {
            const url = location.origin + '/s/' + j.id;
            try {
                await navigator.clipboard.writeText(url);
            }
            catch {
                /* 复制失败也把链接展示在 toast 里 */
            }
            toast('分享链接已复制：' + url, 6000);
        }
        else {
            toast(j?.error || '分享失败');
        }
    }
    catch (e) {
        toast('分享失败：' + (e.message || ''));
    }
    finally {
        busy.value = false;
    }
}
function buildTranscript() {
    const conv = activeConv();
    if (!conv || !conv.messages.length)
        return '';
    const lines = [`# ${conv.title}`, ''];
    for (const m of conv.messages) {
        if (m.error)
            continue;
        const who = m.role === 'user' ? '我' : 'AI';
        lines.push(`【${who}】`);
        lines.push(m.content || (m.images?.length ? '（图片）' : ''));
        lines.push('');
    }
    return lines.join('\n');
}
async function exportText() {
    closeMenu();
    const text = buildTranscript();
    if (!text) {
        toast('当前对话为空');
        return;
    }
    if (navigator.share) {
        try {
            await navigator.share({ title: activeConv()?.title || '对话', text });
            return;
        }
        catch {
            /* 用户取消则继续走下载 */
        }
    }
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = (activeConv()?.title || '对话') + '.txt';
    a.click();
    URL.revokeObjectURL(a.href);
    toast('已导出为文本文件');
}
async function exportImage() {
    closeMenu();
    const el = document.querySelector('#messages');
    if (!el) {
        toast('当前对话为空');
        return;
    }
    busy.value = true;
    toast('正在生成长图…');
    try {
        const { default: html2canvas } = await import('html2canvas');
        const canvas = await html2canvas(el, {
            backgroundColor: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#212121',
            scale: Math.min(2, window.devicePixelRatio || 1),
            useCORS: true,
        });
        const blob = await new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/png'));
        if (!blob)
            throw new Error('生成失败');
        const file = new File([blob], (activeConv()?.title || '对话') + '.png', { type: 'image/png' });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
            await navigator.share({ files: [file], title: activeConv()?.title });
            toast('已通过分享面板保存');
        }
        else {
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = file.name;
            a.click();
            URL.revokeObjectURL(a.href);
            toast('长图已保存');
        }
    }
    catch (e) {
        if (e?.name !== 'AbortError')
            toast('长图生成失败：' + (e.message || ''), 3600);
    }
    finally {
        busy.value = false;
    }
}
function renameConv() {
    closeMenu();
    const conv = activeConv();
    if (!conv)
        return;
    const name = window.prompt('重命名会话', conv.title || '');
    if (name === null)
        return;
    conv.title = name.trim().slice(0, 60) || conv.title;
    saveStore(true);
}
function closeMenu() {
    menu.value = false;
}
const __VLS_ctx = {};
let __VLS_components;
let __VLS_intrinsics;
let __VLS_directives;
void __VLS_ctx, __VLS_components, __VLS_intrinsics, __VLS_directives;
const __VLS_template = () => {
    __VLS_withDotValue(ui, {});
    __VLS_withDotValue(menu, {});
    void {};
    /** @type {__VLS_StyleScopedClasses['title-pill']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.header, __VLS_intrinsics.header)({
        id: "topbar",
        ...{ class: ({ scrolled: ui.value.topbarScrolled }) },
    });
    /** @type {__VLS_StyleScopedClasses['scrolled']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (__VLS_unwrap(openDrawer, {})) },
        ...{ class: "icon-btn" },
        'aria-label': "菜单",
    });
    /** @type {__VLS_StyleScopedClasses['icon-btn']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
        width: "21",
        height: "21",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        'stroke-width': "2",
        'stroke-linecap': "round",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M3 6h18M3 12h18M3 18h18",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (menu.value = !menu.value);
                // @ts-ignore
                [ui, openDrawer, menu, menu,];
            } },
        ...{ class: "model-pill title-pill" },
        title: (__VLS_unwrap(title, {})),
    });
    /** @type {__VLS_StyleScopedClasses['model-pill']} */ ;
    /** @type {__VLS_StyleScopedClasses['title-pill']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
    (__VLS_unwrap(title, {}));
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (onNew) },
        ...{ class: "icon-btn" },
        'aria-label': "新对话",
    });
    /** @type {__VLS_StyleScopedClasses['icon-btn']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
        width: "21",
        height: "21",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        'stroke-width': "2",
        'stroke-linecap': "round",
        'stroke-linejoin': "round",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M12 5v14M5 12h14",
    });
    let __VLS_0;
    /** @ts-ignore @type { | typeof __VLS_components.Teleport | typeof __VLS_components.Teleport} */
    Teleport;
    // @ts-ignore
    const __VLS_1 = __VLS_asFunctionalComponent1(__VLS_0, new __VLS_0({
        // @ts-ignore
        to: "body",
    }));
    const __VLS_2 = __VLS_1({
        to: "body",
    }, ...__VLS_functionalComponentArgsRest(__VLS_1));
    var __VLS_3;
    const { default: __VLS_5 } = __VLS_nonNull(__VLS_3.slots);
    if (menu.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ onClick: (closeMenu) },
            ...{ class: "tb-backdrop" },
        });
        /** @type {__VLS_StyleScopedClasses['tb-backdrop']} */ ;
    }
    if (menu.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "tb-menu" },
        });
        /** @type {__VLS_StyleScopedClasses['tb-menu']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (shareLink) },
            disabled: (__VLS_unwrap(busy, {})),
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
            d: "M13 4l7 7-7 7v-4C7 14 4 17 3 20c0-6 4-9 10-9V4z",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (exportText) },
            disabled: (__VLS_unwrap(busy, {})),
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
            d: "M12 3v12M8 11l4 4 4-4",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
            d: "M4 19h16",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (exportImage) },
            disabled: (__VLS_unwrap(busy, {})),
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
        __VLS_asFunctionalElement1(__VLS_intrinsics.circle)({
            cx: "9",
            cy: "10",
            r: "1.6",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
            d: "M4.5 17l4.5-4 3.5 3 3-2.5 4 3.5",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (renameConv) },
            disabled: (__VLS_unwrap(busy, {})),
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
            d: "M12 20h9",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
            d: "M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z",
        });
    }
    // @ts-ignore
    [menu, menu, title, title, busy, busy, busy, busy,];
    // @ts-ignore
    [];
    return {};
};
void [__VLS_template];
const __VLS_export = (await import('vue')).defineComponent({});
export default {};
