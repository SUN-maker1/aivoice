/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/template-helpers.d.ts" />
/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/props-fallback.d.ts" />
import { computed } from 'vue';
import { highlightLines, langOf } from '../lib/codehl';
const { defineProps, withDefaults, } = {};
const props = withDefaults(defineProps(), { maxH: 220, maxLines: 200 });
const lang = computed(() => langOf(props.path || ''));
const langLabel = computed(() => (lang.value === 'txt' ? '纯文本' : lang.value.toUpperCase()));
const baseName = computed(() => (props.path || '').split('/').pop() || props.path || '预览');
const CAP = props.maxLines;
const all = computed(() => highlightLines(props.text, lang.value));
const rows = computed(() => (all.value.length > CAP ? all.value.slice(0, CAP) : all.value));
const cut = computed(() => all.value.length > CAP);
const total = computed(() => all.value.length);
const EXT_COLOR = {
    ts: '#519aba', tsx: '#519aba', js: '#cbcb41', jsx: '#cbcb41', mjs: '#cbcb41', cjs: '#cbcb41',
    json: '#cbcb41', vue: '#41b883', html: '#e37933', htm: '#e37933', xml: '#e37933', svg: '#a074c4',
    css: '#519aba', scss: '#c6538c', less: '#519aba', py: '#3572a5', md: '#519aba', sh: '#89e051',
    bat: '#89e051', c: '#8c8c8c', h: '#8c8c8c', cpp: '#f34b7d', java: '#b07219', go: '#00add8',
    rs: '#dea584', swift: '#f05138', yml: '#cb171e', yaml: '#cb171e', sql: '#e38c00', txt: '#6e7681',
};
const dotColor = computed(() => EXT_COLOR[(baseName.value.split('.').pop() || '').toLowerCase()] || '#6e7681');
const __VLS_defaults = { maxH: 220, maxLines: 200 };
void __VLS_defaults;
const __VLS_ctx = {
    ...{},
    ...{},
    ...{},
};
let __VLS_components;
let __VLS_intrinsics;
let __VLS_directives;
void __VLS_ctx, __VLS_components, __VLS_intrinsics, __VLS_directives;
const __VLS_template = () => {
    __VLS_withDotValue(cut, {});
    __VLS_withDotValue(rows, {});
    void {};
    /** @type {__VLS_StyleScopedClasses['cb-head']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "cb-root" },
        ...{ style: ({ '--cb-maxh': __VLS_ctx.maxH + 'px' }) },
    });
    /** @type {__VLS_StyleScopedClasses['cb-root']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "cb-head" },
    });
    /** @type {__VLS_StyleScopedClasses['cb-head']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "cb-dot" },
        ...{ style: ({ background: __VLS_unwrap(dotColor, {}) }) },
    });
    /** @type {__VLS_StyleScopedClasses['cb-dot']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
    (__VLS_unwrap(baseName, {}));
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "cb-meta" },
    });
    /** @type {__VLS_StyleScopedClasses['cb-meta']} */ ;
    (__VLS_unwrap(langLabel, {}));
    (__VLS_unwrap(total, {}));
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "cb-body" },
    });
    /** @type {__VLS_StyleScopedClasses['cb-body']} */ ;
    const __VLS_0 = __VLS_tryAsConstant((rows.value));
    for (const [h, i] of __VLS_vFor(__VLS_nonNull(__VLS_0))) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            key: (i),
            ...{ class: "cb-line" },
        });
        /** @type {__VLS_StyleScopedClasses['cb-line']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "cb-ln" },
        });
        /** @type {__VLS_StyleScopedClasses['cb-ln']} */ ;
        (i + 1);
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "cb-lc" },
        });
        const __VLS_1 = __VLS_asFunctionalDirective(__VLS_directives.vHtml, {});
        __VLS_1(__VLS_nonNull(null), { ...__VLS_directiveBindingRestFields, value: (h || ' '), }, ...__VLS_directiveHookArgsRest(__VLS_1));
        /** @type {__VLS_StyleScopedClasses['cb-lc']} */ ;
        // @ts-ignore
        [maxH, dotColor, baseName, langLabel, total, rows,];
    }
    if (cut.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "cb-cut" },
        });
        /** @type {__VLS_StyleScopedClasses['cb-cut']} */ ;
        (rows.value.length);
    }
    // @ts-ignore
    [rows, cut,];
    return {};
};
void [__VLS_template];
const __VLS_export = (await import('vue')).defineComponent({
    __defaults: __VLS_defaults,
    __typeProps: {},
});
export default {};
