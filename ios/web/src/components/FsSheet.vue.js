/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/template-helpers.d.ts" />
/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/props-fallback.d.ts" />
import { computed, reactive, ref, watch } from 'vue';
import { ui, toast } from '../lib/state';
import { closeFsSheet, loadFileShares, addFileShare, delFileShare, loadServerInfo, withToken } from '../lib/api';
import { useSheetDrag } from '../lib/sheetDrag';
const shares = ref([]);
const loading = ref(false);
const addForm = reactive({ path: '', note: '' });
const adding = ref(false);
const confirmDel = ref('');
let confirmTimer = null;
const info = ref(null);
const qrShare = ref(null);
const publicUrl = ref(localStorage.getItem('aivoice.publicUrl') || '');
const copied = ref(false);
function openShare(s) {
    window.open(location.origin + '/f/' + s.id, '_blank');
}
const scanning = ref(false);
const videoRef = ref(null);
const imageInput = ref(null);
let stream = null;
let rafId = 0;
function folderName(path) {
    const tail = path.split('\\').pop() || path;
    return tail.split('/').pop() || path;
}
async function refresh() {
    loading.value = true;
    try {
        const [s, i] = await Promise.all([loadFileShares(), loadServerInfo()]);
        shares.value = s;
        info.value = i;
    }
    finally {
        loading.value = false;
    }
}
watch(() => ui.fsSheet, (open) => {
    if (open) {
        refresh();
        stopScan();
    }
    else {
        stopScan();
        qrShare.value = null;
    }
});
function sheetEl() {
    return document.getElementById('fsSheet');
}
const { down: onHeadDown } = useSheetDrag(sheetEl, closeFsSheet);
/* ---------------- 开放文件夹 ---------------- */
async function addShare() {
    const p = addForm.path.trim();
    if (!p) {
        toast('先填文件夹的完整路径');
        return;
    }
    adding.value = true;
    try {
        const j = await addFileShare({ path: p, note: addForm.note.trim() });
        if (j.ok) {
            toast('已开放，点「二维码」给手机扫');
            addForm.path = '';
            addForm.note = '';
            qrShare.value = shares.value.find((x) => x.id === j.id) || null;
            await refresh();
            const created = shares.value.find((x) => x.id === j.id);
            if (created)
                qrShare.value = created;
        }
        else {
            toast(j.error || '添加失败', 4600);
        }
    }
    catch (e) {
        toast(e.message || '添加失败', 4600);
    }
    finally {
        adding.value = false;
    }
}
async function del(share) {
    if (confirmDel.value !== share.id) {
        confirmDel.value = share.id;
        if (confirmTimer)
            clearTimeout(confirmTimer);
        confirmTimer = setTimeout(() => (confirmDel.value = ''), 3000);
        return;
    }
    confirmDel.value = '';
    try {
        await delFileShare(share.id);
        if (qrShare.value?.id === share.id)
            qrShare.value = null;
        toast('已关闭该文件夹的访问');
    }
    catch (e) {
        toast(e.message || '删除失败');
    }
    refresh();
}
function showQr(s) {
    qrShare.value = qrShare.value?.id === s.id ? null : s;
}
/** 二维码里的链接：局域网 → 公网（隧道）→ 当前页面地址 */
const baseList = computed(() => {
    const out = [];
    for (const u of info.value?.lan || [])
        out.push({ key: 'lan:' + u, label: '局域网', url: u });
    const pu = publicUrl.value.trim().replace(/\/+$/, '');
    if (pu && /^https?:\/\//i.test(pu))
        out.push({ key: 'pub:' + pu, label: '公网', url: pu });
    if (!location.host.startsWith('127.') && !location.host.startsWith('localhost') && !/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(location.hostname)) {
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
const qrUrl = computed(() => (qrShare.value && activeBase.value ? activeBase.value.url + '/f/' + qrShare.value.id : ''));
const qrSrc = computed(() => (qrUrl.value ? withToken('/api/qr?text=' + encodeURIComponent(qrUrl.value) + '&box=8') : ''));
function savePublicUrl() {
    localStorage.setItem('aivoice.publicUrl', publicUrl.value.trim());
    toast(publicUrl.value.trim() ? '公网地址已记住' : '公网地址已清空');
}
async function copyUrl() {
    if (!qrUrl.value)
        return;
    try {
        await navigator.clipboard.writeText(qrUrl.value);
        copied.value = true;
        setTimeout(() => (copied.value = false), 1500);
        toast('链接已复制');
    }
    catch {
        toast('复制失败，请手动长按选择');
    }
}
/* ---------------- 扫一扫（手机） ---------------- */
let jsQR = null;
async function ensureLib() {
    if (!jsQR) {
        const mod = await import('jsqr');
        jsQR = mod.default || mod;
    }
    return jsQR;
}
async function startCamera() {
    try {
        await ensureLib();
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    }
    catch (e) {
        toast('相机打不开（' + (e?.message || e) + '）。可用「从相册识别」，或直接用系统相机扫码后打开链接。', 5200);
        return;
    }
    scanning.value = true;
    await new Promise((r) => setTimeout(r, 60));
    const video = videoRef.value;
    if (!video)
        return;
    video.srcObject = stream;
    video.setAttribute('playsinline', 'true');
    try {
        await video.play();
    }
    catch {
        /* 自动播放失败也能继续 */
    }
    loop();
}
function loop() {
    if (!scanning.value)
        return;
    const video = videoRef.value;
    if (video && video.readyState >= 2 && video.videoWidth) {
        const w = video.videoWidth;
        const h = video.videoHeight;
        const cv = document.createElement('canvas');
        cv.width = w;
        cv.height = h;
        const ctx = cv.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(video, 0, 0, w, h);
        const img = ctx.getImageData(0, 0, w, h);
        let code = null;
        try {
            code = jsQR(img.data, w, h, { inversionAttempts: 'dontInvert' });
        }
        catch {
            /* 单帧失败忽略 */
        }
        if (code && code.data) {
            onDecoded(code.data);
            return;
        }
    }
    rafId = requestAnimationFrame(loop);
}
async function scanImage(ev) {
    const input = ev.target;
    const file = input.files?.[0];
    input.value = '';
    if (!file)
        return;
    try {
        await ensureLib();
        const url = URL.createObjectURL(file);
        const img = new Image();
        await new Promise((res, rej) => {
            img.onload = res;
            img.onerror = rej;
            img.src = url;
        });
        const cv = document.createElement('canvas');
        cv.width = img.naturalWidth;
        cv.height = img.naturalHeight;
        const ctx = cv.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const data = ctx.getImageData(0, 0, cv.width, cv.height);
        const code = jsQR(data.data, cv.width, cv.height);
        URL.revokeObjectURL(url);
        if (code && code.data)
            onDecoded(code.data);
        else {
            toast('这张图里没认出二维码（离远一点拍会更清晰）', 4200);
        }
    }
    catch (e) {
        toast('识别失败：' + (e?.message || e), 4200);
    }
}
function onDecoded(text) {
    stopScan();
    navigator.vibrate?.(12);
    const t = text.trim();
    if (/^https?:\/\//i.test(t)) {
        toast('已识别，正在打开…');
        setTimeout(() => {
            location.href = t;
        }, 500);
    }
    else if (/^[0-9a-f]{12}$/.test(t)) {
        location.href = '/f/' + t;
    }
    else {
        toast('识别到：' + t.slice(0, 40), 4600);
    }
}
function stopScan() {
    scanning.value = false;
    if (rafId)
        cancelAnimationFrame(rafId);
    rafId = 0;
    if (stream) {
        for (const t of stream.getTracks())
            t.stop();
        stream = null;
    }
}
const __VLS_ctx = {};
let __VLS_components;
let __VLS_intrinsics;
let __VLS_directives;
void __VLS_ctx, __VLS_components, __VLS_intrinsics, __VLS_directives;
const __VLS_template = () => {
    __VLS_withDotValue(ui, {});
    __VLS_withDotValue(imageInput, {});
    __VLS_withDotValue(qrShare, {});
    __VLS_withDotValue(confirmDel, {});
    __VLS_withDotValue(baseList, {});
    __VLS_withDotValue(baseKey, {});
    __VLS_withDotValue(activeBase, {});
    __VLS_withDotValue(qrSrc, {});
    __VLS_withDotValue(copied, {});
    __VLS_withDotValue(shares, {});
    __VLS_withDotValue(loading, {});
    __VLS_withDotValue(addForm, {});
    __VLS_withDotValue(adding, {});
    __VLS_withDotValue(scanning, {});
    void {};
    /** @type {__VLS_StyleScopedClasses['fs-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['fs-ops']} */ ;
    /** @type {__VLS_StyleScopedClasses['fs-bases']} */ ;
    /** @type {__VLS_StyleScopedClasses['fs-bases']} */ ;
    /** @type {__VLS_StyleScopedClasses['fs-qr']} */ ;
    /** @type {__VLS_StyleScopedClasses['stack']} */ ;
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    /** @type {__VLS_StyleScopedClasses['cam-overlay']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        id: "fsSheet",
        ...{ class: "sheet" },
        ...{ class: ({ open: ui.value.fsSheet }) },
        inert: (!ui.value.fsSheet),
    });
    /** @type {__VLS_StyleScopedClasses['sheet']} */ ;
    /** @type {__VLS_StyleScopedClasses['open']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ onPointerdown: (__VLS_unwrap(onHeadDown, {})) },
        ...{ class: "sheet-head" },
    });
    /** @type {__VLS_StyleScopedClasses['sheet-head']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (__VLS_unwrap(closeFsSheet, {})) },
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
        ...{ class: "sheet-body" },
    });
    /** @type {__VLS_StyleScopedClasses['sheet-body']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "section-title" },
    });
    /** @type {__VLS_StyleScopedClasses['section-title']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "row" },
    });
    /** @type {__VLS_StyleScopedClasses['row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (startCamera) },
        ...{ class: "mini-btn" },
    });
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (imageInput.value?.click());
                // @ts-ignore
                [ui, ui, onHeadDown, closeFsSheet, imageInput,];
            } },
        ...{ class: "mini-btn" },
    });
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        ...{ onChange: (scanImage) },
        ref: "imageInput",
        type: "file",
        accept: "image/*",
        ...{ style: {} },
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "section-title" },
    });
    /** @type {__VLS_StyleScopedClasses['section-title']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    const __VLS_0 = __VLS_tryAsConstant((shares.value));
    for (const [s] of __VLS_vFor(__VLS_nonNull(__VLS_0))) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            key: (s.id),
            ...{ class: "fs-row" },
            ...{ class: ({ off: !s.exists }) },
        });
        /** @type {__VLS_StyleScopedClasses['fs-row']} */ ;
        /** @type {__VLS_StyleScopedClasses['off']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "fs-line" },
        });
        /** @type {__VLS_StyleScopedClasses['fs-line']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "fs-path" },
            title: (s.path),
        });
        /** @type {__VLS_StyleScopedClasses['fs-path']} */ ;
        (s.note || folderName(s.path));
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "fs-date" },
        });
        /** @type {__VLS_StyleScopedClasses['fs-date']} */ ;
        (s.date);
        (s.exists ? '' : '（文件夹已不在）');
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "fs-sub" },
        });
        /** @type {__VLS_StyleScopedClasses['fs-sub']} */ ;
        (s.path);
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "fs-ops" },
        });
        /** @type {__VLS_StyleScopedClasses['fs-ops']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (showQr(s));
                    // @ts-ignore
                    [shares,];
                } },
            ...{ class: "mini-btn" },
        });
        /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
        (qrShare.value?.id === s.id ? '收起' : '二维码');
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (openShare(s));
                    // @ts-ignore
                    [qrShare,];
                } },
            ...{ class: "mini-btn" },
            disabled: (!s.exists),
        });
        /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (del(s));
                    // @ts-ignore
                    [];
                } },
            ...{ class: "mini-btn danger" },
        });
        /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
        /** @type {__VLS_StyleScopedClasses['danger']} */ ;
        (confirmDel.value === s.id ? '确认关闭' : '关闭');
        if (qrShare.value?.id === s.id) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "fs-qr" },
            });
            /** @type {__VLS_StyleScopedClasses['fs-qr']} */ ;
            if (baseList.value.length) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ class: "fs-bases" },
                });
                /** @type {__VLS_StyleScopedClasses['fs-bases']} */ ;
                const __VLS_1 = __VLS_tryAsConstant((baseList.value));
                for (const [b] of __VLS_vFor(__VLS_nonNull(__VLS_1))) {
                    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                        ...{ onClick: (...[$event]) => {
                                void $event;
                                if (!(qrShare.value?.id === s.id))
                                    throw 0;
                                if (!(baseList.value.length))
                                    throw 0;
                                return (baseKey.value = b.key);
                                // @ts-ignore
                                [qrShare, confirmDel, baseList, baseList, baseKey,];
                            } },
                        key: (b.key),
                        ...{ class: ({ on: activeBase.value?.key === b.key }) },
                    });
                    /** @type {__VLS_StyleScopedClasses['on']} */ ;
                    (b.label);
                    // @ts-ignore
                    [activeBase,];
                }
            }
            if (activeBase.value?.key === 'pub') {
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ class: "row" },
                    ...{ style: {} },
                });
                /** @type {__VLS_StyleScopedClasses['row']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
                    ...{ onChange: (savePublicUrl) },
                    value: (__VLS_unwrap(publicUrl, {})),
                    type: "text",
                    placeholder: "公网地址，如 https://xxx.nyat.app:26381",
                    autocapitalize: "off",
                    spellcheck: "false",
                });
                __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                    ...{ onClick: (savePublicUrl) },
                    ...{ class: "mini-btn" },
                });
                /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
            }
            if (qrSrc.value) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.img)({
                    ...{ class: "fs-img" },
                    src: (qrSrc.value),
                    alt: "二维码",
                });
                /** @type {__VLS_StyleScopedClasses['fs-img']} */ ;
            }
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "fs-url" },
            });
            /** @type {__VLS_StyleScopedClasses['fs-url']} */ ;
            (__VLS_unwrap(qrUrl, {}));
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "row" },
            });
            /** @type {__VLS_StyleScopedClasses['row']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (copyUrl) },
                ...{ class: "mini-btn" },
            });
            /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
            (copied.value ? '已复制' : '复制链接');
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "hint" },
            });
            /** @type {__VLS_StyleScopedClasses['hint']} */ ;
        }
        // @ts-ignore
        [activeBase, publicUrl, qrSrc, qrSrc, qrUrl, copied,];
    }
    if (!shares.value.length && !loading.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "hint" },
        });
        /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "stack" },
    });
    /** @type {__VLS_StyleScopedClasses['stack']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        value: (addForm.value.path),
        type: "text",
        placeholder: "\u6587\u4ef6\u5939\u5b8c\u6574\u8def\u5f84\uff0c\u5982\u0020\u0043\u003a\u005c\u0055\u0073\u0065\u0072\u0073\u005c\u4f60\u005c\u0044\u0065\u0073\u006b\u0074\u006f\u0070\u005c\u8d44\u6599",
        autocapitalize: "off",
        spellcheck: "false",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        value: (addForm.value.note),
        type: "text",
        placeholder: "备注（可选），如：给手机看的资料",
        autocapitalize: "off",
        spellcheck: "false",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "row" },
    });
    /** @type {__VLS_StyleScopedClasses['row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (addShare) },
        ...{ class: "mini-btn" },
        disabled: (adding.value),
    });
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    (adding.value ? '添加中…' : '开放并生成二维码');
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    let __VLS_2;
    /** @ts-ignore @type { | typeof __VLS_components.Teleport | typeof __VLS_components.Teleport} */
    Teleport;
    // @ts-ignore
    const __VLS_3 = __VLS_asFunctionalComponent1(__VLS_2, new __VLS_2({
        // @ts-ignore
        to: "body",
    }));
    const __VLS_4 = __VLS_3({
        to: "body",
    }, ...__VLS_functionalComponentArgsRest(__VLS_3));
    var __VLS_5;
    const { default: __VLS_7 } = __VLS_nonNull(__VLS_5.slots);
    if (scanning.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "cam-overlay" },
        });
        /** @type {__VLS_StyleScopedClasses['cam-overlay']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.video, __VLS_intrinsics.video)({
            ref: "videoRef",
            playsinline: true,
            muted: true,
            autoplay: true,
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "cam-frame" },
        });
        /** @type {__VLS_StyleScopedClasses['cam-frame']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "cam-tip" },
        });
        /** @type {__VLS_StyleScopedClasses['cam-tip']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (stopScan) },
            ...{ class: "cam-close" },
        });
        /** @type {__VLS_StyleScopedClasses['cam-close']} */ ;
    }
    // @ts-ignore
    [shares, loading, addForm, addForm, adding, adding, scanning,];
    // @ts-ignore
    [];
    return {};
};
void [__VLS_template];
const __VLS_export = (await import('vue')).defineComponent({});
export default {};
