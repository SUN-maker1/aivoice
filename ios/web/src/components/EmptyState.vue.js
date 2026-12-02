/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/template-helpers.d.ts" />
/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/props-fallback.d.ts" />
import { sendMessage } from '../lib/chat';
const chips = ['帮我安排今天的工作', '用三句话解释量子纠缠', '练习一段英语口语对话'];
const __VLS_ctx = {};
let __VLS_components;
let __VLS_intrinsics;
let __VLS_directives;
void __VLS_ctx, __VLS_components, __VLS_intrinsics, __VLS_directives;
const __VLS_template = () => {
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        id: "empty",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "logo" },
    });
    /** @type {__VLS_StyleScopedClasses['logo']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
        width: "34",
        height: "34",
        viewBox: "0 0 24 24",
        fill: "currentColor",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M12 2.2l2 6.3 6.3 2-6.3 2-2 6.3-2-6.3-6.3-2 6.3-2z",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.h1, __VLS_intrinsics.h1)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.p, __VLS_intrinsics.p)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "chips" },
    });
    /** @type {__VLS_StyleScopedClasses['chips']} */ ;
    const __VLS_0 = __VLS_tryAsConstant((__VLS_unwrap(chips, {})));
    for (const [c] of __VLS_vFor(__VLS_nonNull(__VLS_0))) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (__VLS_unwrap(sendMessage, {})(c));
                    // @ts-ignore
                    [chips, sendMessage,];
                } },
            key: (c),
            ...{ class: "chip" },
        });
        /** @type {__VLS_StyleScopedClasses['chip']} */ ;
        (c);
        // @ts-ignore
        [];
    }
    // @ts-ignore
    [];
    return {};
};
void [__VLS_template];
const __VLS_export = (await import('vue')).defineComponent({});
export default {};
