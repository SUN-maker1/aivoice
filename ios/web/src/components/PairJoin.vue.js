/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/template-helpers.d.ts" />
/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/props-fallback.d.ts" />
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { deviceLabel } from '../lib/api';
/**
 * 扫码配对全屏页：电脑端二维码带 ?join=加入码 时接管首屏。
 * 手机填名字 → 显示 4 位确认码 → 电脑端核对一致后点「允许」→ 拿到设备令牌进入。
 * 全程不接触主口令：设备令牌由服务端在批准那一刻签发，电脑端可随时吊销。
 */
const joinCode = ref('');
const name = ref('');
const platform = navigator.platform || '';
const step = ref('name');
const confirm = ref('');
const errMsg = ref('');
const reqId = ref('');
const hasToken = ref(!!localStorage.getItem('aivoice.token'));
let timer = null;
onMounted(() => {
    joinCode.value = sessionStorage.getItem('aivoice.joinCode') || '';
    name.value = deviceLabel();
    // 只弹一次：刷新/回退不再进配对页
    sessionStorage.removeItem('aivoice.joinCode');
});
async function submit() {
    step.value = 'wait';
    try {
        const res = await fetch('/api/pair/join', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: joinCode.value, name: name.value.trim() || '手机', platform }),
        });
        const j = await res.json().catch(() => null);
        if (!j?.ok) {
            errMsg.value = j?.error || '连接失败';
            step.value = 'error';
            return;
        }
        reqId.value = j.req_id;
        confirm.value = j.confirm;
        void poll();
        timer = setInterval(() => void poll(), 2000);
    }
    catch (e) {
        errMsg.value = e?.message || '网络错误，请确认手机和电脑能连通';
        step.value = 'error';
    }
}
async function poll() {
    if (!reqId.value)
        return;
    try {
        const res = await fetch(`/api/pair/poll?req_id=${encodeURIComponent(reqId.value)}&code=${encodeURIComponent(joinCode.value)}`);
        const j = await res.json().catch(() => null);
        if (j?.status === 'approved' && j.token) {
            if (timer) {
                clearInterval(timer);
                timer = null;
            }
            localStorage.setItem('aivoice.token', j.token);
            if (j.device_id)
                localStorage.setItem('aivoice.deviceId', j.device_id);
            step.value = 'approved';
            sessionStorage.setItem('aivoice.paired', '1');
            setTimeout(() => location.reload(), 800);
        }
        else if (j?.status === 'denied') {
            if (timer) {
                clearInterval(timer);
                timer = null;
            }
            step.value = 'denied';
        }
    }
    catch {
        /* 网络抖动，下一轮再试 */
    }
}
function skip() {
    // 本机已有口令：清掉 join 直接进应用
    location.reload();
}
onUnmounted(() => {
    if (timer)
        clearInterval(timer);
});
const visible = computed(() => !!joinCode.value);
const __VLS_ctx = {};
let __VLS_components;
let __VLS_intrinsics;
let __VLS_directives;
void __VLS_ctx, __VLS_components, __VLS_intrinsics, __VLS_directives;
const __VLS_template = () => {
    __VLS_withDotValue(visible, {});
    __VLS_withDotValue(step, {});
    __VLS_withDotValue(hasToken, {});
    void {};
    /** @type {__VLS_StyleScopedClasses['pj-input']} */ ;
    if (visible.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "pj-wrap" },
        });
        /** @type {__VLS_StyleScopedClasses['pj-wrap']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "pj-card" },
        });
        /** @type {__VLS_StyleScopedClasses['pj-card']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "pj-badge" },
        });
        /** @type {__VLS_StyleScopedClasses['pj-badge']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.h1, __VLS_intrinsics.h1)({
            ...{ class: "pj-title" },
        });
        /** @type {__VLS_StyleScopedClasses['pj-title']} */ ;
        if (step.value === 'name') {
            __VLS_asFunctionalElement1(__VLS_intrinsics.p, __VLS_intrinsics.p)({
                ...{ class: "pj-lead" },
            });
            /** @type {__VLS_StyleScopedClasses['pj-lead']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.label, __VLS_intrinsics.label)({
                ...{ class: "pj-label" },
            });
            /** @type {__VLS_StyleScopedClasses['pj-label']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
                ...{ class: "pj-input" },
                maxlength: "40",
                placeholder: "如 iPhone",
                autocapitalize: "off",
            });
            (__VLS_unwrap(name, {}));
            /** @type {__VLS_StyleScopedClasses['pj-input']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (submit) },
                ...{ class: "pj-btn" },
            });
            /** @type {__VLS_StyleScopedClasses['pj-btn']} */ ;
            if (hasToken.value) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                    ...{ onClick: (skip) },
                    ...{ class: "pj-skip" },
                });
                /** @type {__VLS_StyleScopedClasses['pj-skip']} */ ;
            }
        }
        else if (step.value === 'wait') {
            __VLS_asFunctionalElement1(__VLS_intrinsics.p, __VLS_intrinsics.p)({
                ...{ class: "pj-lead" },
            });
            /** @type {__VLS_StyleScopedClasses['pj-lead']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "pj-confirm" },
            });
            /** @type {__VLS_StyleScopedClasses['pj-confirm']} */ ;
            (__VLS_unwrap(confirm, {}));
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "pj-waiting" },
            });
            /** @type {__VLS_StyleScopedClasses['pj-waiting']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "pj-spin" },
            });
            /** @type {__VLS_StyleScopedClasses['pj-spin']} */ ;
        }
        else if (step.value === 'approved') {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "pj-ok" },
            });
            /** @type {__VLS_StyleScopedClasses['pj-ok']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.p, __VLS_intrinsics.p)({
                ...{ class: "pj-lead" },
            });
            /** @type {__VLS_StyleScopedClasses['pj-lead']} */ ;
        }
        else if (step.value === 'denied') {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "pj-err" },
            });
            /** @type {__VLS_StyleScopedClasses['pj-err']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!(visible.value))
                            throw 0;
                        if (!!(step.value === 'name'))
                            throw 0;
                        if (!!(step.value === 'wait'))
                            throw 0;
                        if (!!(step.value === 'approved'))
                            throw 0;
                        if (!(step.value === 'denied'))
                            throw 0;
                        return (step.value = 'name');
                        // @ts-ignore
                        [visible, step, step, step, step, step, name, hasToken, confirm,];
                    } },
                ...{ class: "pj-btn" },
            });
            /** @type {__VLS_StyleScopedClasses['pj-btn']} */ ;
        }
        else {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "pj-err" },
            });
            /** @type {__VLS_StyleScopedClasses['pj-err']} */ ;
            (__VLS_unwrap(errMsg, {}));
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!(visible.value))
                            throw 0;
                        if (!!(step.value === 'name'))
                            throw 0;
                        if (!!(step.value === 'wait'))
                            throw 0;
                        if (!!(step.value === 'approved'))
                            throw 0;
                        if (!!(step.value === 'denied'))
                            throw 0;
                        return (step.value = 'name');
                        // @ts-ignore
                        [step, errMsg,];
                    } },
                ...{ class: "pj-btn" },
            });
            /** @type {__VLS_StyleScopedClasses['pj-btn']} */ ;
        }
    }
    // @ts-ignore
    [];
    return {};
};
void [__VLS_template];
const __VLS_export = (await import('vue')).defineComponent({});
export default {};
