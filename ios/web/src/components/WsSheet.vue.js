/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/template-helpers.d.ts" />
/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/props-fallback.d.ts" />
import { computed, ref } from 'vue';
import { state, ui, toast, newConv, activeConv, saveStore, WS_PERM_OPTS } from '../lib/state';
import { closeWsSheet, openCodeViewer, createWorkspace, deleteWorkspace, listFs, setWsPerm, } from '../lib/api';
import { useSheetDrag } from '../lib/sheetDrag';
import { timeLabel as fmtTimeShort } from '../lib/time';
/* mode：list=一级工作区列表（展开二级对话）；browse=新建工作区（浏览电脑文件夹） */
const mode = ref('list');
const expanded = ref(''); // 当前展开的工作区 id
const confirmDel = ref('');
let confirmTimer = null;
const currentWs = computed(() => activeConv()?.ws || '');
/* 浏览文件夹（新建工作区） */
const fsPath = ref('');
const fsEntries = ref([]);
const fsUp = ref(null);
const fsLoading = ref(false);
const fsErr = ref('');
async function loadFs(path) {
    fsLoading.value = true;
    fsErr.value = '';
    try {
        const r = await listFs(path);
        fsPath.value = r.path;
        fsUp.value = r.up;
        fsEntries.value = r.entries;
    }
    catch (e) {
        fsErr.value = e?.message || String(e);
    }
    finally {
        fsLoading.value = false;
    }
}
function startBrowse() {
    mode.value = 'browse';
    fsPath.value = '';
    fsEntries.value = [];
    fsUp.value = null;
    void loadFs('');
}
function openDir(e) {
    if (e.dir)
        void loadFs(e.path);
}
async function setWorkspace() {
    if (!fsPath.value)
        return;
    try {
        const w = await createWorkspace(fsPath.value);
        if (!w)
            return;
        toast('已把「' + w.name + '」设为工作区');
        mode.value = 'list';
        expanded.value = w.id;
        // 仿 WorkBuddy：建好工作区直接开一个绑定它的对话
        newConv(undefined, w);
        closeWsSheet();
    }
    catch (e) {
        toast(e?.message || '创建失败');
    }
}
function toggleExpand(id) {
    expanded.value = expanded.value === id ? '' : id;
}
function switchConv(id) {
    if (state.streaming) {
        toast('正在生成回答，稍后再切换');
        return;
    }
    state.activeId = id;
    closeWsSheet();
}
function newWsConv(w) {
    newConv(undefined, w);
    closeWsSheet();
}
/* 把当前对话绑到这个工作区：老对话也能享受工作区读写（之前只有新建对话才有绑定） */
function bindCurrent(w) {
    if (currentWs.value === w.id)
        return;
    const c = activeConv();
    if (!c) {
        toast('没有当前对话，点「＋ 新建对话」先开一个');
        return;
    }
    if (state.streaming) {
        toast('正在生成回答，稍后再切换');
        return;
    }
    c.ws = w.id;
    c.wsName = w.name;
    saveStore();
    toast('当前对话已绑定「' + w.name + '」，AI 现在能读写这个文件夹');
    closeWsSheet();
}
function browseFiles(w) {
    openCodeViewer(w.id, '', true);
}
function del(w) {
    if (confirmDel.value !== w.id) {
        confirmDel.value = w.id;
        if (confirmTimer)
            clearTimeout(confirmTimer);
        confirmTimer = setTimeout(() => (confirmDel.value = ''), 3000);
        return;
    }
    confirmDel.value = '';
    deleteWorkspace(w.id)
        .then(() => toast('已解除工作区（电脑上的文件不受影响）'))
        .catch((e) => toast(e?.message || '删除失败'));
}
/* 写入权限：跟工作区走，服务端持久化 */
async function setPerm(w, v) {
    try {
        await setWsPerm(w.id, v);
        toast('「' + w.name + '」写入权限：' + (WS_PERM_OPTS.find((o) => o.v === v)?.n || v));
    }
    catch (e) {
        toast(e?.message || '设置失败');
    }
}
function convsOf(wsid) {
    return state.convs.filter((c) => c.ws === wsid).slice(0, 30);
}
function back() {
    if (mode.value === 'browse') {
        mode.value = 'list';
        return;
    }
    closeWsSheet();
}
function sheetEl() {
    return document.getElementById('wsSheet');
}
const { down: onHeadDown } = useSheetDrag(sheetEl, closeWsSheet);
const __VLS_ctx = {};
let __VLS_components;
let __VLS_intrinsics;
let __VLS_directives;
void __VLS_ctx, __VLS_components, __VLS_intrinsics, __VLS_directives;
const __VLS_template = () => {
    __VLS_withDotValue(ui, {});
    __VLS_withDotValue(mode, {});
    __VLS_withDotValue(state, {});
    __VLS_withDotValue(currentWs, {});
    __VLS_withDotValue(expanded, {});
    __VLS_withDotValue(confirmDel, {});
    __VLS_withDotValue(fsUp, {});
    __VLS_withDotValue(fsPath, {});
    __VLS_withDotValue(fsErr, {});
    __VLS_withDotValue(fsLoading, {});
    __VLS_withDotValue(fsEntries, {});
    void {};
    /** @type {__VLS_StyleScopedClasses['ws-card']} */ ;
    /** @type {__VLS_StyleScopedClasses['ws-txt']} */ ;
    /** @type {__VLS_StyleScopedClasses['ws-txt']} */ ;
    /** @type {__VLS_StyleScopedClasses['ws-chev']} */ ;
    /** @type {__VLS_StyleScopedClasses['ws-conv']} */ ;
    /** @type {__VLS_StyleScopedClasses['ws-conv']} */ ;
    /** @type {__VLS_StyleScopedClasses['cur']} */ ;
    /** @type {__VLS_StyleScopedClasses['ws-perm-btn']} */ ;
    /** @type {__VLS_StyleScopedClasses['ws-btn']} */ ;
    /** @type {__VLS_StyleScopedClasses['ws-btn']} */ ;
    /** @type {__VLS_StyleScopedClasses['ws-btn']} */ ;
    /** @type {__VLS_StyleScopedClasses['ws-new']} */ ;
    /** @type {__VLS_StyleScopedClasses['fs-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['fs-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['fs-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['fs-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['fs-foot']} */ ;
    /** @type {__VLS_StyleScopedClasses['ws-btn']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        id: "wsSheet",
        ...{ class: "sheet" },
        ...{ class: ({ open: ui.value.wsSheet }) },
        inert: (!ui.value.wsSheet),
    });
    /** @type {__VLS_StyleScopedClasses['sheet']} */ ;
    /** @type {__VLS_StyleScopedClasses['open']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ onPointerdown: (__VLS_unwrap(onHeadDown, {})) },
        ...{ class: "sheet-head" },
    });
    /** @type {__VLS_StyleScopedClasses['sheet-head']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (back) },
        ...{ class: "icon-btn" },
        'aria-label': "关闭",
    });
    /** @type {__VLS_StyleScopedClasses['icon-btn']} */ ;
    if (mode.value === 'browse') {
        __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
            width: "20",
            height: "20",
            viewBox: "0 0 24 24",
            fill: "none",
            stroke: "currentColor",
            'stroke-width': "2",
            'stroke-linecap': "round",
            'stroke-linejoin': "round",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
            d: "M19 12H5M12 19l-7-7 7-7",
        });
    }
    else {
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
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.h2, __VLS_intrinsics.h2)({});
    (mode.value === 'browse' ? '选择电脑上的文件夹' : '工作区');
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ style: {} },
    });
    if (mode.value === 'list') {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "ws-body" },
        });
        /** @type {__VLS_StyleScopedClasses['ws-body']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.p, __VLS_intrinsics.p)({
            ...{ class: "ws-lead" },
        });
        /** @type {__VLS_StyleScopedClasses['ws-lead']} */ ;
        const __VLS_0 = __VLS_tryAsConstant((state.value.workspaces));
        for (const [w] of __VLS_vFor(__VLS_nonNull(__VLS_0))) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                key: (w.id),
                ...{ class: "ws-card" },
                ...{ class: ({ cur: currentWs.value === w.id }) },
            });
            /** @type {__VLS_StyleScopedClasses['ws-card']} */ ;
            /** @type {__VLS_StyleScopedClasses['cur']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!(mode.value === 'list'))
                            throw 0;
                        return (toggleExpand(w.id));
                        // @ts-ignore
                        [ui, ui, onHeadDown, mode, mode, mode, state, currentWs,];
                    } },
                ...{ class: "ws-row" },
            });
            /** @type {__VLS_StyleScopedClasses['ws-row']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "ws-ico" },
            });
            /** @type {__VLS_StyleScopedClasses['ws-ico']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                width: "18",
                height: "18",
                viewBox: "0 0 24 24",
                fill: "none",
                stroke: "currentColor",
                'stroke-width': "1.8",
                'stroke-linecap': "round",
                'stroke-linejoin': "round",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "ws-txt" },
            });
            /** @type {__VLS_StyleScopedClasses['ws-txt']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
            (w.name);
            __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
            (w.path);
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "ws-meta" },
            });
            /** @type {__VLS_StyleScopedClasses['ws-meta']} */ ;
            if (w.exists === false) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({
                    ...{ class: "ws-missing" },
                });
                /** @type {__VLS_StyleScopedClasses['ws-missing']} */ ;
            }
            else {
                (w.n);
            }
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                ...{ class: "ws-chev" },
                ...{ class: ({ open: expanded.value === w.id }) },
                width: "14",
                height: "14",
                viewBox: "0 0 24 24",
                fill: "none",
                stroke: "currentColor",
                'stroke-width': "2.4",
                'stroke-linecap': "round",
                'stroke-linejoin': "round",
            });
            /** @type {__VLS_StyleScopedClasses['ws-chev']} */ ;
            /** @type {__VLS_StyleScopedClasses['open']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M6 9l6 6 6-6",
            });
            if (expanded.value === w.id) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ class: "ws-conv-list" },
                });
                /** @type {__VLS_StyleScopedClasses['ws-conv-list']} */ ;
                const __VLS_1 = __VLS_tryAsConstant((convsOf(w.id)));
                for (const [c] of __VLS_vFor(__VLS_nonNull(__VLS_1))) {
                    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                        ...{ onClick: (...[$event]) => {
                                void $event;
                                if (!(mode.value === 'list'))
                                    throw 0;
                                if (!(expanded.value === w.id))
                                    throw 0;
                                return (switchConv(c.id));
                                // @ts-ignore
                                [expanded, expanded,];
                            } },
                        key: (c.id),
                        ...{ class: "ws-conv" },
                        ...{ class: ({ cur: c.id === state.value.activeId }) },
                    });
                    /** @type {__VLS_StyleScopedClasses['ws-conv']} */ ;
                    /** @type {__VLS_StyleScopedClasses['cur']} */ ;
                    if (c.id === state.value.activeId) {
                        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                            ...{ class: "wc-dot" },
                        });
                        /** @type {__VLS_StyleScopedClasses['wc-dot']} */ ;
                    }
                    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                        ...{ class: "wc-title" },
                    });
                    /** @type {__VLS_StyleScopedClasses['wc-title']} */ ;
                    (c.title);
                    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                        ...{ class: "wc-time" },
                    });
                    /** @type {__VLS_StyleScopedClasses['wc-time']} */ ;
                    (__VLS_unwrap(fmtTimeShort, {})(c.ts));
                    // @ts-ignore
                    [state, state, fmtTimeShort,];
                }
                if (!convsOf(w.id).length) {
                    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                        ...{ class: "ws-empty" },
                    });
                    /** @type {__VLS_StyleScopedClasses['ws-empty']} */ ;
                }
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ class: "ws-actions" },
                });
                /** @type {__VLS_StyleScopedClasses['ws-actions']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                    ...{ onClick: (...[$event]) => {
                            void $event;
                            if (!(mode.value === 'list'))
                                throw 0;
                            if (!(expanded.value === w.id))
                                throw 0;
                            return (bindCurrent(w));
                            // @ts-ignore
                            [];
                        } },
                    ...{ class: "ws-btn" },
                    ...{ class: ({ primary: currentWs.value !== w.id }) },
                    disabled: (currentWs.value === w.id),
                });
                /** @type {__VLS_StyleScopedClasses['ws-btn']} */ ;
                /** @type {__VLS_StyleScopedClasses['primary']} */ ;
                (currentWs.value === w.id ? '✓ 当前对话' : '绑到当前对话');
                __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                    ...{ onClick: (...[$event]) => {
                            void $event;
                            if (!(mode.value === 'list'))
                                throw 0;
                            if (!(expanded.value === w.id))
                                throw 0;
                            return (newWsConv(w));
                            // @ts-ignore
                            [currentWs, currentWs, currentWs,];
                        } },
                    ...{ class: "ws-btn" },
                });
                /** @type {__VLS_StyleScopedClasses['ws-btn']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                    ...{ onClick: (...[$event]) => {
                            void $event;
                            if (!(mode.value === 'list'))
                                throw 0;
                            if (!(expanded.value === w.id))
                                throw 0;
                            return (browseFiles(w));
                            // @ts-ignore
                            [];
                        } },
                    ...{ class: "ws-btn" },
                });
                /** @type {__VLS_StyleScopedClasses['ws-btn']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                    ...{ onClick: (...[$event]) => {
                            void $event;
                            if (!(mode.value === 'list'))
                                throw 0;
                            if (!(expanded.value === w.id))
                                throw 0;
                            return (del(w));
                            // @ts-ignore
                            [];
                        } },
                    ...{ class: "ws-btn danger" },
                });
                /** @type {__VLS_StyleScopedClasses['ws-btn']} */ ;
                /** @type {__VLS_StyleScopedClasses['danger']} */ ;
                (confirmDel.value === w.id ? '确认解除' : '解除');
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ class: "ws-perm" },
                });
                /** @type {__VLS_StyleScopedClasses['ws-perm']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "ws-perm-label" },
                });
                /** @type {__VLS_StyleScopedClasses['ws-perm-label']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ class: "ws-perm-seg" },
                });
                /** @type {__VLS_StyleScopedClasses['ws-perm-seg']} */ ;
                const __VLS_2 = __VLS_tryAsConstant((__VLS_unwrap(WS_PERM_OPTS, {})));
                for (const [p] of __VLS_vFor(__VLS_nonNull(__VLS_2))) {
                    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                        ...{ onClick: (...[$event]) => {
                                void $event;
                                if (!(mode.value === 'list'))
                                    throw 0;
                                if (!(expanded.value === w.id))
                                    throw 0;
                                return (setPerm(w, p.v));
                                // @ts-ignore
                                [confirmDel, WS_PERM_OPTS,];
                            } },
                        key: (p.v),
                        ...{ class: "ws-perm-btn" },
                        ...{ class: ({ on: (w.perm || 'ask') === p.v }) },
                    });
                    /** @type {__VLS_StyleScopedClasses['ws-perm-btn']} */ ;
                    /** @type {__VLS_StyleScopedClasses['on']} */ ;
                    (p.s);
                    // @ts-ignore
                    [];
                }
            }
            // @ts-ignore
            [];
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (startBrowse) },
            ...{ class: "ws-new" },
        });
        /** @type {__VLS_StyleScopedClasses['ws-new']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
            width: "17",
            height: "17",
            viewBox: "0 0 24 24",
            fill: "none",
            stroke: "currentColor",
            'stroke-width': "2",
            'stroke-linecap': "round",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
            d: "M12 5v14M5 12h14",
        });
        if (!state.value.workspaces.length) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.p, __VLS_intrinsics.p)({
                ...{ class: "ws-hint" },
            });
            /** @type {__VLS_StyleScopedClasses['ws-hint']} */ ;
        }
    }
    else {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "ws-body" },
        });
        /** @type {__VLS_StyleScopedClasses['ws-body']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "fs-crumb" },
        });
        /** @type {__VLS_StyleScopedClasses['fs-crumb']} */ ;
        if (fsUp.value !== null) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!!(mode.value === 'list'))
                            throw 0;
                        if (!(fsUp.value !== null))
                            throw 0;
                        return (loadFs(fsUp.value));
                        // @ts-ignore
                        [state, fsUp, fsUp,];
                    } },
                ...{ class: "mini-btn" },
            });
            /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "fs-path" },
        });
        /** @type {__VLS_StyleScopedClasses['fs-path']} */ ;
        (fsPath.value || '请选择入口');
        if (fsErr.value) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "fs-err" },
            });
            /** @type {__VLS_StyleScopedClasses['fs-err']} */ ;
            (fsErr.value);
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "fs-list" },
        });
        /** @type {__VLS_StyleScopedClasses['fs-list']} */ ;
        const __VLS_3 = __VLS_tryAsConstant((fsEntries.value));
        for (const [e] of __VLS_vFor(__VLS_nonNull(__VLS_3))) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!!(mode.value === 'list'))
                            throw 0;
                        return (openDir(e));
                        // @ts-ignore
                        [fsPath, fsErr, fsErr, fsEntries,];
                    } },
                key: (e.path),
                ...{ class: "fs-row" },
                ...{ class: ({ dir: e.dir }) },
            });
            /** @type {__VLS_StyleScopedClasses['fs-row']} */ ;
            /** @type {__VLS_StyleScopedClasses['dir']} */ ;
            if (e.dir) {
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
                    d: "M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
                });
            }
            else {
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
                    d: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z",
                });
                __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                    d: "M14 3v5h5",
                });
            }
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "fs-name" },
            });
            /** @type {__VLS_StyleScopedClasses['fs-name']} */ ;
            (e.name);
            if (!e.dir && e.size != null) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "fs-size" },
                });
                /** @type {__VLS_StyleScopedClasses['fs-size']} */ ;
                (e.size);
            }
            // @ts-ignore
            [];
        }
        if (fsLoading.value) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "fs-note" },
            });
            /** @type {__VLS_StyleScopedClasses['fs-note']} */ ;
        }
        else if (!fsEntries.value.length && !fsErr.value) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "fs-note" },
            });
            /** @type {__VLS_StyleScopedClasses['fs-note']} */ ;
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "fs-foot" },
        });
        /** @type {__VLS_StyleScopedClasses['fs-foot']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (setWorkspace) },
            ...{ class: "ws-btn primary" },
            disabled: (!fsPath.value || fsLoading.value),
        });
        /** @type {__VLS_StyleScopedClasses['ws-btn']} */ ;
        /** @type {__VLS_StyleScopedClasses['primary']} */ ;
    }
    // @ts-ignore
    [fsPath, fsErr, fsEntries, fsLoading, fsLoading,];
    return {};
};
void [__VLS_template];
const __VLS_export = (await import('vue')).defineComponent({});
export default {};
