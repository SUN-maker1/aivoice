/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/template-helpers.d.ts" />
/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/props-fallback.d.ts" />
import { ref, watch } from 'vue';
import { ui, toast } from '../lib/state';
import { editAndResend } from '../lib/chat';
const text = ref('');
const ta = ref(null);
watch(() => ui.editIndex, (i) => {
    if (i >= 0) {
        text.value = ui.editText;
        setTimeout(() => {
            ta.value?.focus();
            autoResize();
        }, 300);
    }
});
function autoResize() {
    const el = ta.value;
    if (!el)
        return;
    el.style.height = 'auto';
    el.style.height = Math.min(160, el.scrollHeight) + 'px';
}
function close() {
    ui.editIndex = -1;
    ui.editText = '';
    ui.scrim = ui.drawer || ui.settings || ui.modelSheet || ui.toolSheet;
}
function submit() {
    const t = text.value.trim();
    if (!t) {
        toast('内容不能为空');
        return;
    }
    const i = ui.editIndex;
    const imgs = ui.editImages?.length ? ui.editImages : undefined;
    close();
    editAndResend(i, t, imgs);
}
const __VLS_ctx = {};
let __VLS_components;
let __VLS_intrinsics;
let __VLS_directives;
void __VLS_ctx, __VLS_components, __VLS_intrinsics, __VLS_directives;
const __VLS_template = () => {
    __VLS_withDotValue(ui, {});
    void {};
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        id: "editSheet",
        ...{ class: "sheet" },
        ...{ class: ({ open: ui.value.editIndex >= 0 }) },
        inert: (ui.value.editIndex < 0),
    });
    /** @type {__VLS_StyleScopedClasses['sheet']} */ ;
    /** @type {__VLS_StyleScopedClasses['open']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "sheet-head" },
    });
    /** @type {__VLS_StyleScopedClasses['sheet-head']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (close) },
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
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (submit) },
        ...{ class: "save" },
    });
    /** @type {__VLS_StyleScopedClasses['save']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "sheet-body" },
    });
    /** @type {__VLS_StyleScopedClasses['sheet-body']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.textarea, __VLS_intrinsics.textarea)({
        ...{ onInput: (autoResize) },
        ref: "ta",
        value: (__VLS_unwrap(text, {})),
        rows: "3",
    });
    // @ts-ignore
    [ui, ui, text,];
    return {};
};
void [__VLS_template];
const __VLS_export = (await import('vue')).defineComponent({});
export default {};
