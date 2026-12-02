/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/template-helpers.d.ts" />
/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/props-fallback.d.ts" />
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { activeConv, state } from '../lib/state';
/**
 * 右侧问答导航条（WorkBuddy 式）：
 * - 每一轮「提问」在屏幕右缘生成一条小横杠，当前浏览到的那轮加长并点亮
 * - 点击横杠区 → 问答列表从右侧丝滑滑出，点选任意一轮直接平滑跳到该轮提问开头
 * - 问答少于 2 轮时不显示（没什么可导航的）
 */
const messages = computed(() => activeConv()?.messages || []);
const turns = computed(() => {
    const out = [];
    messages.value.forEach((m, i) => {
        if (m.role === 'user')
            out.push({ i, text: (m.content || '').replace(/\s+/g, ' ').trim() });
    });
    return out;
});
const open = ref(false);
const active = ref(0);
const dense = computed(() => turns.value.length > 14);
let sc = null;
let raf = 0;
function userEls() {
    return Array.from(document.querySelectorAll('#messages > .msg.user'));
}
function measure() {
    if (!sc)
        return;
    const els = userEls();
    if (!els.length)
        return;
    const threshold = sc.getBoundingClientRect().top + Math.min(150, sc.clientHeight * 0.28);
    let idx = 0;
    els.forEach((el, k) => {
        if (el.getBoundingClientRect().top <= threshold)
            idx = k;
    });
    active.value = idx;
}
function onScroll() {
    if (raf)
        return;
    raf = requestAnimationFrame(() => {
        raf = 0;
        measure();
    });
}
function toggle() {
    open.value = !open.value;
    navigator.vibrate?.(6);
}
function jump(k) {
    const els = userEls();
    const el = els[Math.min(k, els.length - 1)];
    if (!el || !sc)
        return;
    const top = sc.scrollTop + el.getBoundingClientRect().top - sc.getBoundingClientRect().top - 10;
    sc.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    open.value = false;
    navigator.vibrate?.(8);
    // 闪一下高亮，让用户看清落在哪一轮
    el.classList.remove('qa-flash');
    void el.offsetWidth;
    el.classList.add('qa-flash');
    setTimeout(() => el.classList.remove('qa-flash'), 1300);
}
watch(() => state.activeId, () => {
    open.value = false;
    nextTick(measure);
});
watch(() => messages.value.length, () => nextTick(measure));
onMounted(() => {
    sc = document.getElementById('scroller');
    sc?.addEventListener('scroll', onScroll, { passive: true });
    nextTick(measure);
});
onBeforeUnmount(() => {
    sc?.removeEventListener('scroll', onScroll);
    if (raf)
        cancelAnimationFrame(raf);
});
const __VLS_ctx = {};
let __VLS_components;
let __VLS_intrinsics;
let __VLS_directives;
void __VLS_ctx, __VLS_components, __VLS_intrinsics, __VLS_directives;
const __VLS_template = () => {
    __VLS_withDotValue(turns, {});
    __VLS_withDotValue(open, {});
    __VLS_withDotValue(active, {});
    void {};
    /** @type {__VLS_StyleScopedClasses['qa-bar']} */ ;
    /** @type {__VLS_StyleScopedClasses['qa-rail']} */ ;
    /** @type {__VLS_StyleScopedClasses['qa-bar-btn']} */ ;
    /** @type {__VLS_StyleScopedClasses['qa-rail']} */ ;
    /** @type {__VLS_StyleScopedClasses['dense']} */ ;
    /** @type {__VLS_StyleScopedClasses['qa-bar']} */ ;
    /** @type {__VLS_StyleScopedClasses['qa-rail']} */ ;
    /** @type {__VLS_StyleScopedClasses['dense']} */ ;
    /** @type {__VLS_StyleScopedClasses['qa-bar']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    /** @type {__VLS_StyleScopedClasses['qa-head']} */ ;
    /** @type {__VLS_StyleScopedClasses['qa-item']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    /** @type {__VLS_StyleScopedClasses['qa-item']} */ ;
    /** @type {__VLS_StyleScopedClasses['qa-item']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    /** @type {__VLS_StyleScopedClasses['no']} */ ;
    /** @type {__VLS_StyleScopedClasses['qa-item']} */ ;
    if (turns.value.length >= 2) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "qa-rail-wrap" },
        });
        /** @type {__VLS_StyleScopedClasses['qa-rail-wrap']} */ ;
        if (open.value) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!(turns.value.length >= 2))
                            throw 0;
                        if (!(open.value))
                            throw 0;
                        return (open.value = false);
                        // @ts-ignore
                        [turns, open, open,];
                    } },
                ...{ class: "qa-backdrop" },
            });
            /** @type {__VLS_StyleScopedClasses['qa-backdrop']} */ ;
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "qa-rail" },
            ...{ class: ({ dense: __VLS_unwrap(dense, {}) }) },
        });
        /** @type {__VLS_StyleScopedClasses['qa-rail']} */ ;
        /** @type {__VLS_StyleScopedClasses['dense']} */ ;
        const __VLS_0 = __VLS_tryAsConstant((turns.value));
        for (const [t, k] of __VLS_vFor(__VLS_nonNull(__VLS_0))) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (toggle) },
                key: (t.i),
                ...{ class: "qa-bar-btn" },
                'aria-label': (`第 ${k + 1} 轮问答`),
                title: (t.text.slice(0, 60)),
            });
            /** @type {__VLS_StyleScopedClasses['qa-bar-btn']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.i)({
                ...{ class: "qa-bar" },
                ...{ class: ({ on: k === active.value }) },
            });
            /** @type {__VLS_StyleScopedClasses['qa-bar']} */ ;
            /** @type {__VLS_StyleScopedClasses['on']} */ ;
            // @ts-ignore
            [turns, dense, active,];
        }
        let __VLS_1;
        /** @ts-ignore @type { | typeof __VLS_components.transition | typeof __VLS_components.Transition | typeof __VLS_components.transition | typeof __VLS_components.Transition} */
        transition;
        // @ts-ignore
        const __VLS_2 = __VLS_asFunctionalComponent1(__VLS_1, new __VLS_1({
            // @ts-ignore
            name: "qa-pop",
        }));
        const __VLS_3 = __VLS_2({
            name: "qa-pop",
        }, ...__VLS_functionalComponentArgsRest(__VLS_2));
        var __VLS_4;
        const { default: __VLS_6 } = __VLS_nonNull(__VLS_4.slots);
        if (open.value) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "qa-panel" },
            });
            /** @type {__VLS_StyleScopedClasses['qa-panel']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "qa-head" },
            });
            /** @type {__VLS_StyleScopedClasses['qa-head']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
            (turns.value.length);
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "qa-list" },
            });
            /** @type {__VLS_StyleScopedClasses['qa-list']} */ ;
            const __VLS_7 = __VLS_tryAsConstant((turns.value));
            for (const [t, k] of __VLS_vFor(__VLS_nonNull(__VLS_7))) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                    ...{ onClick: (...[$event]) => {
                            void $event;
                            if (!(turns.value.length >= 2))
                                throw 0;
                            if (!(open.value))
                                throw 0;
                            return (jump(k));
                            // @ts-ignore
                            [turns, turns, open,];
                        } },
                    key: (t.i),
                    ...{ class: "qa-item" },
                    ...{ class: ({ on: k === active.value }) },
                });
                /** @type {__VLS_StyleScopedClasses['qa-item']} */ ;
                /** @type {__VLS_StyleScopedClasses['on']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "no" },
                });
                /** @type {__VLS_StyleScopedClasses['no']} */ ;
                (k + 1);
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "q" },
                });
                /** @type {__VLS_StyleScopedClasses['q']} */ ;
                (t.text || '（图片/文件消息）');
                // @ts-ignore
                [active,];
            }
        }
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
