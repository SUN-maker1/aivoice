/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/template-helpers.d.ts" />
/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/props-fallback.d.ts" />
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { codeView, state } from '../lib/state';
import { closeCodeViewer, openCodeViewer, wsTree } from '../lib/api';
import { highlightLines, langOf } from '../lib/codehl';
const LINE_H = 20;
/* ---------------- 左侧资源管理器（文件树） ---------------- */
const flat = ref([]);
const treeErr = ref('');
const treeLoading = ref(false);
const expanded = ref(new Set());
async function loadTree() {
    if (!codeView.wsId)
        return;
    treeLoading.value = true;
    treeErr.value = '';
    flat.value = [];
    expanded.value = new Set();
    try {
        const entries = await wsTree(codeView.wsId);
        const out = [];
        for (const e of entries) {
            if (e.cut) {
                out.push({ p: '', name: '…（条目太多，已截断）', dir: false, depth: 0, cut: true });
                continue;
            }
            const depth = e.p.split('/').length - 1;
            out.push({ p: e.p, name: e.n || e.p.split('/').pop() || e.p, dir: e.d, depth, size: e.s });
            if (e.d && depth === 0)
                expanded.value.add(e.p); // 一级目录默认展开
        }
        flat.value = out;
    }
    catch (e) {
        treeErr.value = e?.message || String(e);
    }
    finally {
        treeLoading.value = false;
    }
}
watch(() => [codeView.open, codeView.wsId], ([open], prev) => {
    if (open && (!prev || prev[1] !== codeView.wsId || !(flat.value.length || treeErr.value)))
        loadTree();
}, { immediate: true });
/** 折叠后仍保持先序遍历可见性：被折叠目录的子项跳过，直到出现深度不大于它的兄弟 */
const visible = computed(() => {
    const out = [];
    let hideAbove = -1;
    for (const n of flat.value) {
        if (n.cut) {
            out.push(n);
            continue;
        }
        if (n.depth <= hideAbove)
            hideAbove = -1;
        if (hideAbove >= 0 && n.depth > hideAbove)
            continue;
        out.push(n);
        if (n.dir && !expanded.value.has(n.p))
            hideAbove = n.depth;
    }
    return out;
});
function toggleDir(n) {
    const s = new Set(expanded.value);
    if (s.has(n.p))
        s.delete(n.p);
    else
        s.add(n.p);
    expanded.value = s;
}
function openFile(n) {
    if (n.dir) {
        toggleDir(n);
        return;
    }
    if (n.p)
        void openCodeViewer(codeView.wsId, n.p);
}
function toggleTree() {
    codeView.tree = !codeView.tree;
}
/* ---------------- 编辑区（虚拟滚动） ---------------- */
const scroller = ref(null);
const scrollTop = ref(0);
const viewH = ref(600);
let scrollRaf = 0;
function onScroll() {
    if (scrollRaf)
        return;
    scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        scrollTop.value = scroller.value?.scrollTop || 0;
    });
}
function measure() {
    viewH.value = scroller.value?.clientHeight || 600;
}
onMounted(() => {
    measure();
    window.addEventListener('resize', measure);
});
onUnmounted(() => {
    window.removeEventListener('resize', measure);
    if (scrollRaf)
        cancelAnimationFrame(scrollRaf);
});
const lang = computed(() => langOf(codeView.name || codeView.path));
const langLabel = computed(() => (lang.value === 'txt' ? '纯文本' : lang.value.toUpperCase()));
const MAX_LINES = 4000;
const allLines = computed(() => (codeView.text ? highlightLines(codeView.text, lang.value) : []));
const lines = computed(() => (allLines.value.length > MAX_LINES ? allLines.value.slice(0, MAX_LINES) : allLines.value));
const lineTotal = computed(() => (codeView.text ? codeView.text.split('\n').length : 0));
const lineCut = computed(() => lineTotal.value > MAX_LINES);
/* 只渲染可视窗口 ± 缓冲行 */
const start = computed(() => Math.max(0, Math.floor(scrollTop.value / LINE_H) - 10));
const end = computed(() => Math.min(lines.value.length, start.value + Math.ceil(viewH.value / LINE_H) + 20));
const slice = computed(() => lines.value.slice(start.value, end.value));
const padTop = computed(() => start.value * LINE_H);
/* 换文件回到顶部 */
watch(() => codeView.path, () => {
    if (scroller.value)
        scroller.value.scrollTop = 0;
    scrollTop.value = 0;
});
const fmtSize = computed(() => {
    const s = codeView.text.length;
    return s > 10240 ? (s / 1024).toFixed(1) + ' KB' : s + ' 字';
});
/* 面包屑：工作区 › 目录 › 文件 */
const wsLabel = computed(() => state.workspaces.find((w) => w.id === codeView.wsId)?.name || '');
const crumbDim = computed(() => {
    if (!codeView.path)
        return '';
    const parts = codeView.path.split('/').filter(Boolean).slice(0, -1);
    const head = wsLabel.value ? wsLabel.value + ' › ' : '';
    return (head + parts.join(' › ') + (parts.length ? ' › ' : '')).slice(-60);
});
const crumbCur = computed(() => codeView.name || '未选择文件');
/* 文件类型色点（Seti 图标风） */
const EXT_COLOR = {
    ts: '#519aba', tsx: '#519aba', js: '#cbcb41', jsx: '#cbcb41', mjs: '#cbcb41', cjs: '#cbcb41',
    json: '#cbcb41', vue: '#41b883', html: '#e37933', htm: '#e37933', xml: '#e37933', svg: '#a074c4',
    css: '#519aba', scss: '#c6538c', less: '#519aba', py: '#3572a5', md: '#519aba', sh: '#89e051',
    bat: '#89e051', c: '#8c8c8c', h: '#8c8c8c', cpp: '#f34b7d', java: '#b07219', go: '#00add8',
    rs: '#dea584', swift: '#f05138', yml: '#cb171e', yaml: '#cb171e', sql: '#e38c00', txt: '#6e7681',
    pdf: '#d13333', zip: '#afb42b',
};
function dotColor(name) {
    return EXT_COLOR[(name.split('.').pop() || '').toLowerCase()] || '#6e7681';
}
const curDot = computed(() => dotColor(codeView.name || codeView.path || ''));
const __VLS_ctx = {};
let __VLS_components;
let __VLS_intrinsics;
let __VLS_directives;
void __VLS_ctx, __VLS_components, __VLS_intrinsics, __VLS_directives;
const __VLS_template = () => {
    __VLS_withDotValue(codeView, {});
    __VLS_withDotValue(crumbDim, {});
    __VLS_withDotValue(wsLabel, {});
    __VLS_withDotValue(treeLoading, {});
    __VLS_withDotValue(treeErr, {});
    __VLS_withDotValue(expanded, {});
    __VLS_withDotValue(flat, {});
    __VLS_withDotValue(lineCut, {});
    __VLS_withDotValue(lines, {});
    void {};
    /** @type {__VLS_StyleScopedClasses['cv-btn']} */ ;
    /** @type {__VLS_StyleScopedClasses['cv-tree']} */ ;
    /** @type {__VLS_StyleScopedClasses['cv-tree-note']} */ ;
    /** @type {__VLS_StyleScopedClasses['cv-node']} */ ;
    /** @type {__VLS_StyleScopedClasses['cv-node']} */ ;
    /** @type {__VLS_StyleScopedClasses['cv-chev']} */ ;
    /** @type {__VLS_StyleScopedClasses['open']} */ ;
    /** @type {__VLS_StyleScopedClasses['cv-chev']} */ ;
    /** @type {__VLS_StyleScopedClasses['open']} */ ;
    /** @type {__VLS_StyleScopedClasses['cv-note']} */ ;
    /** @type {__VLS_StyleScopedClasses['err']} */ ;
    /** @type {__VLS_StyleScopedClasses['cv-welcome']} */ ;
    /** @type {__VLS_StyleScopedClasses['cv-welcome']} */ ;
    /** @type {__VLS_StyleScopedClasses['cv-welcome-btn']} */ ;
    /** @type {__VLS_StyleScopedClasses['cv-welcome']} */ ;
    if (codeView.value.open) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "cv-root" },
        });
        /** @type {__VLS_StyleScopedClasses['cv-root']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "cv-top" },
        });
        /** @type {__VLS_StyleScopedClasses['cv-top']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (toggleTree) },
            ...{ class: "cv-btn" },
            'aria-label': "文件树",
        });
        /** @type {__VLS_StyleScopedClasses['cv-btn']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
            width: "19",
            height: "19",
            viewBox: "0 0 24 24",
            fill: "none",
            stroke: "currentColor",
            'stroke-width': "2",
            'stroke-linecap': "round",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
            d: "M4 6h16M4 12h16M4 18h10",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "cv-crumb" },
        });
        /** @type {__VLS_StyleScopedClasses['cv-crumb']} */ ;
        if (crumbDim.value) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "cv-crumb-dim" },
            });
            /** @type {__VLS_StyleScopedClasses['cv-crumb-dim']} */ ;
            (crumbDim.value);
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "cv-crumb-cur" },
        });
        /** @type {__VLS_StyleScopedClasses['cv-crumb-cur']} */ ;
        (__VLS_unwrap(crumbCur, {}));
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (__VLS_unwrap(closeCodeViewer, {})) },
            ...{ class: "cv-btn" },
            'aria-label': "关闭",
        });
        /** @type {__VLS_StyleScopedClasses['cv-btn']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
            width: "19",
            height: "19",
            viewBox: "0 0 24 24",
            fill: "none",
            stroke: "currentColor",
            'stroke-width': "2",
            'stroke-linecap': "round",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
            d: "M6 6l12 12M18 6L6 18",
        });
        if (codeView.value.path) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "cv-tabs" },
            });
            /** @type {__VLS_StyleScopedClasses['cv-tabs']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "cv-tab" },
            });
            /** @type {__VLS_StyleScopedClasses['cv-tab']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "cv-tab-dot" },
                ...{ style: ({ background: __VLS_unwrap(curDot, {}) }) },
            });
            /** @type {__VLS_StyleScopedClasses['cv-tab-dot']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "cv-tab-name" },
            });
            /** @type {__VLS_StyleScopedClasses['cv-tab-name']} */ ;
            (codeView.value.name || codeView.value.path);
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "cv-tab-lang" },
            });
            /** @type {__VLS_StyleScopedClasses['cv-tab-lang']} */ ;
            (__VLS_unwrap(langLabel, {}));
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "cv-main" },
        });
        /** @type {__VLS_StyleScopedClasses['cv-main']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "cv-tree" },
            ...{ class: ({ open: codeView.value.tree }) },
        });
        /** @type {__VLS_StyleScopedClasses['cv-tree']} */ ;
        /** @type {__VLS_StyleScopedClasses['open']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "cv-tree-head" },
        });
        /** @type {__VLS_StyleScopedClasses['cv-tree-head']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "cv-tree-ws" },
        });
        /** @type {__VLS_StyleScopedClasses['cv-tree-ws']} */ ;
        (wsLabel.value || '工作区文件');
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "cv-tree-list" },
        });
        /** @type {__VLS_StyleScopedClasses['cv-tree-list']} */ ;
        if (treeLoading.value) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "cv-tree-note" },
            });
            /** @type {__VLS_StyleScopedClasses['cv-tree-note']} */ ;
        }
        else if (treeErr.value) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "cv-tree-note err" },
            });
            /** @type {__VLS_StyleScopedClasses['cv-tree-note']} */ ;
            /** @type {__VLS_StyleScopedClasses['err']} */ ;
            (treeErr.value);
        }
        const __VLS_0 = __VLS_tryAsConstant((__VLS_unwrap(visible, {})));
        for (const [n] of __VLS_vFor(__VLS_nonNull(__VLS_0))) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        __VLS_withDotValue(codeView, {});
                        if (!(codeView.value.open))
                            throw 0;
                        return (openFile(n));
                        // @ts-ignore
                        [codeView, codeView, codeView, codeView, codeView, crumbDim, crumbDim, crumbCur, closeCodeViewer, curDot, langLabel, wsLabel, treeLoading, treeErr, treeErr, visible,];
                    } },
                key: (n.p || '__cut'),
                ...{ class: "cv-node" },
                ...{ class: ({ dir: n.dir, act: !n.dir && n.p === codeView.value.path }) },
                ...{ style: ({ paddingLeft: 10 + n.depth * 14 + 'px' }) },
            });
            /** @type {__VLS_StyleScopedClasses['cv-node']} */ ;
            /** @type {__VLS_StyleScopedClasses['dir']} */ ;
            /** @type {__VLS_StyleScopedClasses['act']} */ ;
            if (n.dir) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                    ...{ class: "cv-chev" },
                    ...{ class: ({ open: expanded.value.has(n.p) }) },
                    width: "12",
                    height: "12",
                    viewBox: "0 0 24 24",
                    fill: "none",
                    stroke: "currentColor",
                    'stroke-width': "2.6",
                    'stroke-linecap': "round",
                    'stroke-linejoin': "round",
                });
                /** @type {__VLS_StyleScopedClasses['cv-chev']} */ ;
                /** @type {__VLS_StyleScopedClasses['open']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                    d: "M6 9l6 6 6-6",
                });
            }
            else {
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "cv-dot" },
                    ...{ style: ({ background: dotColor(n.name) }) },
                });
                /** @type {__VLS_StyleScopedClasses['cv-dot']} */ ;
            }
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "cv-nname" },
            });
            /** @type {__VLS_StyleScopedClasses['cv-nname']} */ ;
            (n.name);
            if (!n.dir && n.size != null && n.size < 102400) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "cv-nsize" },
                });
                /** @type {__VLS_StyleScopedClasses['cv-nsize']} */ ;
                (n.size < 1024 ? n.size + 'B' : (n.size / 1024).toFixed(0) + 'K');
            }
            // @ts-ignore
            [codeView, expanded,];
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "cv-tree-foot" },
        });
        /** @type {__VLS_StyleScopedClasses['cv-tree-foot']} */ ;
        (flat.value.length);
        if (codeView.value.tree) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        __VLS_withDotValue(codeView, {});
                        if (!(codeView.value.open))
                            throw 0;
                        if (!(codeView.value.tree))
                            throw 0;
                        return (codeView.value.tree = false);
                        // @ts-ignore
                        [codeView, codeView, flat,];
                    } },
                ...{ class: "cv-tree-mask" },
            });
            /** @type {__VLS_StyleScopedClasses['cv-tree-mask']} */ ;
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ onScroll: (onScroll) },
            ref: "scroller",
            ...{ class: "cv-scroll" },
        });
        /** @type {__VLS_StyleScopedClasses['cv-scroll']} */ ;
        if (codeView.value.loading) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "cv-note" },
            });
            /** @type {__VLS_StyleScopedClasses['cv-note']} */ ;
        }
        else if (codeView.value.error) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "cv-note err" },
            });
            /** @type {__VLS_StyleScopedClasses['cv-note']} */ ;
            /** @type {__VLS_StyleScopedClasses['err']} */ ;
            (codeView.value.error);
        }
        else if (!codeView.value.path) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "cv-welcome" },
            });
            /** @type {__VLS_StyleScopedClasses['cv-welcome']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                width: "46",
                height: "46",
                viewBox: "0 0 24 24",
                fill: "none",
                stroke: "currentColor",
                'stroke-width': "1.4",
                'stroke-linecap': "round",
                'stroke-linejoin': "round",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M14 3v5h5",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M9 13h6M9 17h4",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        __VLS_withDotValue(codeView, {});
                        if (!(codeView.value.open))
                            throw 0;
                        if (!!(codeView.value.loading))
                            throw 0;
                        if (!!(codeView.value.error))
                            throw 0;
                        if (!(!codeView.value.path))
                            throw 0;
                        return (codeView.value.tree = true);
                        // @ts-ignore
                        [codeView, codeView, codeView, codeView, codeView,];
                    } },
                ...{ class: "cv-welcome-btn" },
            });
            /** @type {__VLS_StyleScopedClasses['cv-welcome-btn']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.p, __VLS_intrinsics.p)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.br)({});
        }
        else {
            if (lineCut.value) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ class: "cv-notice" },
                });
                /** @type {__VLS_StyleScopedClasses['cv-notice']} */ ;
                (__VLS_unwrap(MAX_LINES, {}));
            }
            else if (codeView.value.truncated) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ class: "cv-notice" },
                });
                /** @type {__VLS_StyleScopedClasses['cv-notice']} */ ;
            }
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "cv-virtual" },
                ...{ style: ({ height: lines.value.length * __VLS_unwrap(LINE_H, {}) + 'px' }) },
            });
            /** @type {__VLS_StyleScopedClasses['cv-virtual']} */ ;
            const __VLS_1 = __VLS_tryAsConstant((__VLS_unwrap(slice, {})));
            for (const [h, i] of __VLS_vFor(__VLS_nonNull(__VLS_1))) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    key: (__VLS_unwrap(start, {}) + i),
                    ...{ class: "cv-line" },
                    ...{ style: ({ top: __VLS_unwrap(padTop, {}) + i * __VLS_unwrap(LINE_H, {}) + 'px' }) },
                });
                /** @type {__VLS_StyleScopedClasses['cv-line']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "cv-ln" },
                });
                /** @type {__VLS_StyleScopedClasses['cv-ln']} */ ;
                (__VLS_unwrap(start, {}) + i + 1);
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "cv-lc" },
                });
                const __VLS_2 = __VLS_asFunctionalDirective(__VLS_directives.vHtml, {});
                __VLS_2(__VLS_nonNull(null), { ...__VLS_directiveBindingRestFields, value: (h || ' '), }, ...__VLS_directiveHookArgsRest(__VLS_2));
                /** @type {__VLS_StyleScopedClasses['cv-lc']} */ ;
                // @ts-ignore
                [codeView, lineCut, MAX_LINES, lines, LINE_H, LINE_H, slice, start, start, padTop,];
            }
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "cv-status" },
        });
        /** @type {__VLS_StyleScopedClasses['cv-status']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "cv-status-ro" },
        });
        /** @type {__VLS_StyleScopedClasses['cv-status-ro']} */ ;
        if (codeView.value.path) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "cv-status-info" },
            });
            /** @type {__VLS_StyleScopedClasses['cv-status-info']} */ ;
            (__VLS_unwrap(langLabel, {}));
            (__VLS_unwrap(lineTotal, {}));
            (__VLS_unwrap(fmtSize, {}));
        }
    }
    // @ts-ignore
    [codeView, langLabel, lineTotal, fmtSize,];
    return {};
};
void [__VLS_template];
const __VLS_export = (await import('vue')).defineComponent({});
export default {};
