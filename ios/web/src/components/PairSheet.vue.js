/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/template-helpers.d.ts" />
/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/props-fallback.d.ts" />
import { computed, ref, watch } from 'vue';
import { state, ui, toast } from '../lib/state';
import { closePairSheet, loadServerInfo, pairDevices, withToken } from '../lib/api';
import { useSheetDrag } from '../lib/sheetDrag';
const info = ref(null);
const publicUrl = ref(localStorage.getItem('aivoice.publicUrl') || '');
const copied = ref(false);
const devices = ref([]);
let pollTimer = null;
/** 配对地址候选：局域网 → 公网（隧道）→ 当前页面（与文件分享二维码同一套逻辑） */
const baseList = computed(() => {
    const out = [];
    for (const u of info.value?.lan || [])
        out.push({ key: 'lan:' + u, label: '局域网', url: u });
    const pu = publicUrl.value.trim().replace(/\/+$/, '');
    if (pu && /^https?:\/\//i.test(pu))
        out.push({ key: 'pub:' + pu, label: '公网', url: pu });
    if (!location.host.startsWith('127.') &&
        !location.host.startsWith('localhost') &&
        !/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(location.hostname)) {
        out.push({ key: 'origin', label: '当前页面', url: location.origin });
    }
    return out;
});
const baseKey = ref('');
const activeBase = computed(() => {
    const list = baseList.value;
    if (baseKey.value && list.some((b) => b.key === baseKey.value))
        return list.find((b) => b.key === baseKey.value);
    return list[0] || null;
});
/** 手机扫码打开的链接：口令直接带上（boot.ts 自动存入 localStorage），#ws 直达工作区面板 */
const pairUrl = computed(() => activeBase.value && state.accessToken
    ? activeBase.value.url + '/?token=' + encodeURIComponent(state.accessToken) + '#ws'
    : '');
const qrSrc = computed(() => pairUrl.value ? withToken('/api/qr?text=' + encodeURIComponent(pairUrl.value) + '&box=8') : '');
async function refreshDevices() {
    devices.value = await pairDevices();
}
function savePublicUrl() {
    localStorage.setItem('aivoice.publicUrl', publicUrl.value.trim());
    toast(publicUrl.value.trim() ? '公网地址已记住' : '公网地址已清空');
}
async function copyUrl() {
    if (!pairUrl.value)
        return;
    try {
        await navigator.clipboard.writeText(pairUrl.value);
        copied.value = true;
        setTimeout(() => (copied.value = false), 1500);
        toast('链接已复制');
    }
    catch {
        toast('复制失败，请手动选择');
    }
}
watch(() => ui.pair, (open) => {
    if (open) {
        void loadServerInfo().then((i) => (info.value = i));
        void refreshDevices();
        if (!pollTimer)
            pollTimer = setInterval(() => void refreshDevices(), 10000);
    }
    else if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
    }
});
function sheetEl() {
    return document.getElementById('pairSheet');
}
const { down: onHeadDown } = useSheetDrag(sheetEl, closePairSheet);
const __VLS_ctx = {};
let __VLS_components;
let __VLS_intrinsics;
let __VLS_directives;
void __VLS_ctx, __VLS_components, __VLS_intrinsics, __VLS_directives;
const __VLS_template = () => {
    __VLS_withDotValue(ui, {});
    __VLS_withDotValue(baseList, {});
    __VLS_withDotValue(baseKey, {});
    __VLS_withDotValue(activeBase, {});
    __VLS_withDotValue(qrSrc, {});
    __VLS_withDotValue(copied, {});
    __VLS_withDotValue(devices, {});
    void {};
    /** @type {__VLS_StyleScopedClasses['pair-chip']} */ ;
    /** @type {__VLS_StyleScopedClasses['pair-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['pair-dev']} */ ;
    /** @type {__VLS_StyleScopedClasses['pair-dev']} */ ;
    /** @type {__VLS_StyleScopedClasses['dot']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    /** @type {__VLS_StyleScopedClasses['pair-dev']} */ ;
    /** @type {__VLS_StyleScopedClasses['pair-dev']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        id: "pairSheet",
        ...{ class: "sheet" },
        ...{ class: ({ open: ui.value.pair }) },
        inert: (!ui.value.pair),
    });
    /** @type {__VLS_StyleScopedClasses['sheet']} */ ;
    /** @type {__VLS_StyleScopedClasses['open']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ onPointerdown: (__VLS_unwrap(onHeadDown, {})) },
        ...{ class: "sheet-head" },
    });
    /** @type {__VLS_StyleScopedClasses['sheet-head']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (__VLS_unwrap(closePairSheet, {})) },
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
        ...{ class: "pair-body" },
    });
    /** @type {__VLS_StyleScopedClasses['pair-body']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.p, __VLS_intrinsics.p)({
        ...{ class: "pair-lead" },
    });
    /** @type {__VLS_StyleScopedClasses['pair-lead']} */ ;
    if (baseList.value.length) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "pair-bases" },
        });
        /** @type {__VLS_StyleScopedClasses['pair-bases']} */ ;
        const __VLS_0 = __VLS_tryAsConstant((baseList.value));
        for (const [b] of __VLS_vFor(__VLS_nonNull(__VLS_0))) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!(baseList.value.length))
                            throw 0;
                        return (baseKey.value = b.key);
                        // @ts-ignore
                        [ui, ui, onHeadDown, closePairSheet, baseList, baseList, baseKey,];
                    } },
                key: (b.key),
                ...{ class: "pair-chip" },
                ...{ class: ({ on: activeBase.value?.key === b.key }) },
            });
            /** @type {__VLS_StyleScopedClasses['pair-chip']} */ ;
            /** @type {__VLS_StyleScopedClasses['on']} */ ;
            (b.label);
            // @ts-ignore
            [activeBase,];
        }
    }
    if (activeBase.value?.key === 'pub') {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "pair-row" },
        });
        /** @type {__VLS_StyleScopedClasses['pair-row']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
            ...{ onChange: (savePublicUrl) },
            value: (__VLS_unwrap(publicUrl, {})),
            type: "text",
            placeholder: "公网地址，如 https://xxx.trycloudflare.com",
            autocapitalize: "off",
            spellcheck: "false",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (savePublicUrl) },
            ...{ class: "pair-mini" },
        });
        /** @type {__VLS_StyleScopedClasses['pair-mini']} */ ;
    }
    if (qrSrc.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.img)({
            ...{ class: "pair-qr" },
            src: (qrSrc.value),
            alt: "配对二维码",
        });
        /** @type {__VLS_StyleScopedClasses['pair-qr']} */ ;
    }
    else {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "pair-none" },
        });
        /** @type {__VLS_StyleScopedClasses['pair-none']} */ ;
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "pair-url" },
    });
    /** @type {__VLS_StyleScopedClasses['pair-url']} */ ;
    (__VLS_unwrap(pairUrl, {}));
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "pair-row" },
    });
    /** @type {__VLS_StyleScopedClasses['pair-row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (copyUrl) },
        ...{ class: "pair-mini" },
    });
    /** @type {__VLS_StyleScopedClasses['pair-mini']} */ ;
    (copied.value ? '已复制' : '复制链接');
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "pair-sec" },
    });
    /** @type {__VLS_StyleScopedClasses['pair-sec']} */ ;
    if (devices.value.length) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "pair-devs" },
        });
        /** @type {__VLS_StyleScopedClasses['pair-devs']} */ ;
        const __VLS_1 = __VLS_tryAsConstant((devices.value));
        for (const [d, i] of __VLS_vFor(__VLS_nonNull(__VLS_1))) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                key: (d.name + i),
                ...{ class: "pair-dev" },
            });
            /** @type {__VLS_StyleScopedClasses['pair-dev']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "dot" },
                ...{ class: ({ on: d.online }) },
            });
            /** @type {__VLS_StyleScopedClasses['dot']} */ ;
            /** @type {__VLS_StyleScopedClasses['on']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "n" },
            });
            /** @type {__VLS_StyleScopedClasses['n']} */ ;
            (d.name);
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "s" },
            });
            /** @type {__VLS_StyleScopedClasses['s']} */ ;
            (d.online ? '在线' : '刚刚在线');
            // @ts-ignore
            [activeBase, publicUrl, qrSrc, qrSrc, pairUrl, copied, devices, devices,];
        }
    }
    else {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "pair-empty" },
        });
        /** @type {__VLS_StyleScopedClasses['pair-empty']} */ ;
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.p, __VLS_intrinsics.p)({
        ...{ class: "pair-tip" },
    });
    /** @type {__VLS_StyleScopedClasses['pair-tip']} */ ;
    // @ts-ignore
    [];
    return {};
};
void [__VLS_template];
const __VLS_export = (await import('vue')).defineComponent({});
export default {};
