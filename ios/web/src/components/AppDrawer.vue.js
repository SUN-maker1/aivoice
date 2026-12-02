/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/template-helpers.d.ts" />
/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/props-fallback.d.ts" />
import { computed, ref, watch } from 'vue';
import { state, ui, saveStore, newConv } from '../lib/state';
import { closeDrawer, openSettings, openPairSheet, loadWorkspaces, openWsSheet } from '../lib/api';
const query = ref('');
/* 抽屉打开时顺手拉一次工作区列表（一级分组的数据源） */
watch(() => ui.drawer, (open) => {
    if (open)
        void loadWorkspaces();
}, { immediate: true });
const folderNames = computed(() => {
    const set = new Set();
    for (const c of state.convs) {
        if (c.folder)
            set.add(c.folder);
    }
    return [...set].sort();
});
const filtered = computed(() => {
    let list = state.convs;
    const ff = state.folderFilter;
    if (ff === '__ungrouped__')
        list = list.filter((c) => !c.folder);
    else if (ff)
        list = list.filter((c) => c.folder === ff);
    const q = query.value.trim().toLowerCase();
    if (!q)
        return list;
    return list.filter((c) => (c.title || '').toLowerCase().includes(q) ||
        c.messages.some((m) => (m.content || '').toLowerCase().includes(q)));
});
/* 一级：工作区分组；二级：绑定该工作区的对话（WorkBuddy 式统一分类） */
const wsGroups = computed(() => {
    const q = query.value.trim().toLowerCase();
    const byId = new Map();
    for (const w of state.workspaces)
        byId.set(w.id, { w, convs: [] });
    for (const c of filtered.value) {
        if (c.ws && byId.has(c.ws))
            byId.get(c.ws).convs.push(c);
    }
    const groups = [...byId.values()];
    // 搜索模式下只显示有匹配对话的工作区，避免一排空标题
    return q ? groups.filter((g) => g.convs.length > 0) : groups;
});
const wsCollapsed = ref(new Set());
function toggleWs(id) {
    const s = new Set(wsCollapsed.value);
    if (s.has(id))
        s.delete(id);
    else
        s.add(id);
    wsCollapsed.value = s;
}
function newWsConv(w) {
    newConv(undefined, w);
    closeDrawer();
}
function onManageWs() {
    closeDrawer();
    openWsSheet();
}
const starred = computed(() => filtered.value.filter((c) => c.starred && !c.ws));
const others = computed(() => filtered.value.filter((c) => !c.starred && !c.ws));
const hasStarred = computed(() => state.convs.some((c) => c.starred && !c.ws));
function pick(id) {
    state.activeId = id;
    saveStore();
    closeDrawer();
}
function del(id, e) {
    e.stopPropagation();
    state.deletedIds.push(id); // 记墓碑，同步时其它设备一起删
    state.convs = state.convs.filter((x) => x.id !== id);
    if (state.activeId === id)
        state.activeId = state.convs[0]?.id || '';
    saveStore(true);
}
function moveFolder(c, e) {
    e.stopPropagation();
    const name = window.prompt('移动到文件夹（留空 = 移出文件夹）', c.folder || '');
    if (name === null)
        return;
    c.folder = name.trim().slice(0, 40) || undefined;
    saveStore(true);
}
function addFolder() {
    const name = window.prompt('新建文件夹名称');
    if (name && name.trim())
        state.folderFilter = name.trim().slice(0, 40);
}
function star(id, e) {
    e.stopPropagation();
    const c = state.convs.find((x) => x.id === id);
    if (!c)
        return;
    c.starred = !c.starred;
    saveStore();
}
function onNew() {
    const ff = state.folderFilter;
    newConv(ff && ff !== '__ungrouped__' ? ff : undefined);
    closeDrawer();
}
function onSettings() {
    closeDrawer();
    openSettings(false);
}
function onPair() {
    closeDrawer();
    openPairSheet();
}
const __VLS_ctx = {};
let __VLS_components;
let __VLS_intrinsics;
let __VLS_directives;
void __VLS_ctx, __VLS_components, __VLS_intrinsics, __VLS_directives;
const __VLS_template = () => {
    __VLS_withDotValue(ui, {});
    __VLS_withDotValue(query, {});
    __VLS_withDotValue(state, {});
    __VLS_withDotValue(filtered, {});
    __VLS_withDotValue(wsGroups, {});
    __VLS_withDotValue(wsCollapsed, {});
    __VLS_withDotValue(starred, {});
    __VLS_withDotValue(others, {});
    __VLS_withDotValue(hasStarred, {});
    void {};
    /** @type {__VLS_StyleScopedClasses['drawer-foot']} */ ;
    /** @type {__VLS_StyleScopedClasses['folder-chips']} */ ;
    /** @type {__VLS_StyleScopedClasses['folder-chips']} */ ;
    /** @type {__VLS_StyleScopedClasses['folder-chips']} */ ;
    /** @type {__VLS_StyleScopedClasses['folder-chips']} */ ;
    /** @type {__VLS_StyleScopedClasses['conv-item']} */ ;
    /** @type {__VLS_StyleScopedClasses['fold']} */ ;
    /** @type {__VLS_StyleScopedClasses['conv-search']} */ ;
    /** @type {__VLS_StyleScopedClasses['conv-search']} */ ;
    /** @type {__VLS_StyleScopedClasses['star']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    /** @type {__VLS_StyleScopedClasses['ws-sec-head']} */ ;
    /** @type {__VLS_StyleScopedClasses['ws-head']} */ ;
    /** @type {__VLS_StyleScopedClasses['ws-head']} */ ;
    /** @type {__VLS_StyleScopedClasses['ws-head']} */ ;
    /** @type {__VLS_StyleScopedClasses['chev']} */ ;
    /** @type {__VLS_StyleScopedClasses['ws-head']} */ ;
    /** @type {__VLS_StyleScopedClasses['conv-item']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.aside, __VLS_intrinsics.aside)({
        id: "drawer",
        ...{ class: ({ open: ui.value.drawer }) },
        inert: (!ui.value.drawer),
    });
    /** @type {__VLS_StyleScopedClasses['open']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "drawer-head" },
    });
    /** @type {__VLS_StyleScopedClasses['drawer-head']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "drawer-title" },
    });
    /** @type {__VLS_StyleScopedClasses['drawer-title']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (onSettings) },
        ...{ class: "icon-btn" },
        'aria-label': "设置",
    });
    /** @type {__VLS_StyleScopedClasses['icon-btn']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
        width: "20",
        height: "20",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        'stroke-width': "1.8",
        'stroke-linecap': "round",
        'stroke-linejoin': "round",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.circle)({
        cx: "12",
        cy: "12",
        r: "3",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2 2 2 0 1 1-4 0 1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 3 15a2 2 0 1 1 0-4 1.7 1.7 0 0 0 1.4-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 10 4a2 2 0 1 1 4 0 1.7 1.7 0 0 0 2.9 1.4l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1A1.7 1.7 0 0 0 21 11a2 2 0 1 1 0 4z",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (onNew) },
        ...{ class: "new-chat-btn" },
    });
    /** @type {__VLS_StyleScopedClasses['new-chat-btn']} */ ;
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
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "conv-search" },
    });
    /** @type {__VLS_StyleScopedClasses['conv-search']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
        width: "15",
        height: "15",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        'stroke-width': "2",
        'stroke-linecap': "round",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.circle)({
        cx: "11",
        cy: "11",
        r: "7",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M20 20l-4-4",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        value: (query.value),
        type: "text",
        placeholder: "搜索对话",
        autocapitalize: "off",
        autocorrect: "off",
        spellcheck: "false",
    });
    if (query.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    if (!(query.value))
                        throw 0;
                    return (query.value = '');
                    // @ts-ignore
                    [ui, ui, query, query, query,];
                } },
            'aria-label': "清空",
        });
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "folder-chips" },
    });
    /** @type {__VLS_StyleScopedClasses['folder-chips']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                __VLS_withDotValue(state, {});
                return (state.value.folderFilter = '');
                // @ts-ignore
                [state,];
            } },
        ...{ class: ({ on: state.value.folderFilter === '' }) },
    });
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                __VLS_withDotValue(state, {});
                return (state.value.folderFilter = '__ungrouped__');
                // @ts-ignore
                [state, state,];
            } },
        ...{ class: ({ on: state.value.folderFilter === '__ungrouped__' }) },
    });
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    const __VLS_0 = __VLS_tryAsConstant((__VLS_unwrap(folderNames, {})));
    for (const [f] of __VLS_vFor(__VLS_nonNull(__VLS_0))) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    __VLS_withDotValue(state, {});
                    return (state.value.folderFilter = f);
                    // @ts-ignore
                    [state, state, folderNames,];
                } },
            key: (f),
            ...{ class: ({ on: state.value.folderFilter === f }) },
        });
        /** @type {__VLS_StyleScopedClasses['on']} */ ;
        (f);
        // @ts-ignore
        [state,];
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (addFolder) },
        ...{ class: "add" },
        'aria-label': "新建文件夹",
    });
    /** @type {__VLS_StyleScopedClasses['add']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "conv-list" },
    });
    /** @type {__VLS_StyleScopedClasses['conv-list']} */ ;
    if (filtered.value.length || wsGroups.value.length) {
        if (wsGroups.value.length) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "ws-sec-head" },
            });
            /** @type {__VLS_StyleScopedClasses['ws-sec-head']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (onManageWs) },
            });
            const __VLS_1 = __VLS_tryAsConstant((wsGroups.value));
            for (const [g] of __VLS_vFor(__VLS_nonNull(__VLS_1))) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    key: (g.w.id),
                    ...{ class: "ws-group" },
                });
                /** @type {__VLS_StyleScopedClasses['ws-group']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ onClick: (...[$event]) => {
                            void $event;
                            if (!(filtered.value.length || wsGroups.value.length))
                                throw 0;
                            if (!(wsGroups.value.length))
                                throw 0;
                            return (toggleWs(g.w.id));
                            // @ts-ignore
                            [filtered, wsGroups, wsGroups, wsGroups,];
                        } },
                    ...{ onKeydown: (...[$event]) => {
                            void $event;
                            if (!(filtered.value.length || wsGroups.value.length))
                                throw 0;
                            if (!(wsGroups.value.length))
                                throw 0;
                            return (toggleWs(g.w.id));
                            // @ts-ignore
                            [];
                        } },
                    ...{ class: "ws-head" },
                    role: "button",
                    tabindex: "0",
                });
                /** @type {__VLS_StyleScopedClasses['ws-head']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                    ...{ class: "chev" },
                    ...{ class: ({ open: !wsCollapsed.value.has(g.w.id) }) },
                    width: "12",
                    height: "12",
                    viewBox: "0 0 24 24",
                    fill: "none",
                    stroke: "currentColor",
                    'stroke-width': "2.6",
                    'stroke-linecap': "round",
                    'stroke-linejoin': "round",
                });
                /** @type {__VLS_StyleScopedClasses['chev']} */ ;
                /** @type {__VLS_StyleScopedClasses['open']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                    d: "M9 6l6 6-6 6",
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
                    d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
                });
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "ws-name" },
                });
                /** @type {__VLS_StyleScopedClasses['ws-name']} */ ;
                (g.w.name);
                if (g.w.exists === false) {
                    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                        ...{ class: "ws-missing" },
                    });
                    /** @type {__VLS_StyleScopedClasses['ws-missing']} */ ;
                }
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "ws-count" },
                });
                /** @type {__VLS_StyleScopedClasses['ws-count']} */ ;
                (g.convs.length);
                __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                    ...{ onClick: (...[$event]) => {
                            void $event;
                            if (!(filtered.value.length || wsGroups.value.length))
                                throw 0;
                            if (!(wsGroups.value.length))
                                throw 0;
                            return (newWsConv(g.w));
                            // @ts-ignore
                            [wsCollapsed,];
                        } },
                    ...{ class: "ws-add" },
                    'aria-label': "在此工作区新建对话",
                });
                /** @type {__VLS_StyleScopedClasses['ws-add']} */ ;
                if (!wsCollapsed.value.has(g.w.id)) {
                    const __VLS_2 = __VLS_tryAsConstant((g.convs));
                    for (const [c] of __VLS_vFor(__VLS_nonNull(__VLS_2))) {
                        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                            ...{ onClick: (...[$event]) => {
                                    void $event;
                                    if (!(filtered.value.length || wsGroups.value.length))
                                        throw 0;
                                    if (!(wsGroups.value.length))
                                        throw 0;
                                    if (!(!wsCollapsed.value.has(g.w.id)))
                                        throw 0;
                                    return (pick(c.id));
                                    // @ts-ignore
                                    [wsCollapsed,];
                                } },
                            ...{ onKeydown: (...[$event]) => {
                                    void $event;
                                    if (!(filtered.value.length || wsGroups.value.length))
                                        throw 0;
                                    if (!(wsGroups.value.length))
                                        throw 0;
                                    if (!(!wsCollapsed.value.has(g.w.id)))
                                        throw 0;
                                    return (pick(c.id));
                                    // @ts-ignore
                                    [];
                                } },
                            key: (c.id),
                            ...{ class: "conv-item ws-sub" },
                            ...{ class: ({ active: c.id === state.value.activeId }) },
                            tabindex: "0",
                            role: "button",
                        });
                        /** @type {__VLS_StyleScopedClasses['conv-item']} */ ;
                        /** @type {__VLS_StyleScopedClasses['ws-sub']} */ ;
                        /** @type {__VLS_StyleScopedClasses['active']} */ ;
                        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                            ...{ class: "t" },
                        });
                        /** @type {__VLS_StyleScopedClasses['t']} */ ;
                        (c.title || '新对话');
                        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                            ...{ onClick: (...[$event]) => {
                                    void $event;
                                    if (!(filtered.value.length || wsGroups.value.length))
                                        throw 0;
                                    if (!(wsGroups.value.length))
                                        throw 0;
                                    if (!(!wsCollapsed.value.has(g.w.id)))
                                        throw 0;
                                    return (star(c.id, $event));
                                    // @ts-ignore
                                    [state,];
                                } },
                            ...{ class: "star" },
                            ...{ class: ({ on: c.starred }) },
                            'aria-label': (c.starred ? '取消收藏' : '收藏'),
                        });
                        /** @type {__VLS_StyleScopedClasses['star']} */ ;
                        /** @type {__VLS_StyleScopedClasses['on']} */ ;
                        if (c.starred) {
                            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                                width: "14",
                                height: "14",
                                viewBox: "0 0 24 24",
                                fill: "currentColor",
                            });
                            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                                d: "M12 2.5l2.9 6 6.6.9-4.8 4.6 1.1 6.5L12 17.4 6.2 20.5l1.1-6.5L2.5 9.4l6.6-.9z",
                            });
                        }
                        else {
                            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                                width: "14",
                                height: "14",
                                viewBox: "0 0 24 24",
                                fill: "none",
                                stroke: "currentColor",
                                'stroke-width': "1.8",
                                'stroke-linejoin': "round",
                            });
                            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                                d: "M12 2.5l2.9 6 6.6.9-4.8 4.6 1.1 6.5L12 17.4 6.2 20.5l1.1-6.5L2.5 9.4l6.6-.9z",
                            });
                        }
                        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                            ...{ onClick: (...[$event]) => {
                                    void $event;
                                    if (!(filtered.value.length || wsGroups.value.length))
                                        throw 0;
                                    if (!(wsGroups.value.length))
                                        throw 0;
                                    if (!(!wsCollapsed.value.has(g.w.id)))
                                        throw 0;
                                    return (del(c.id, $event));
                                    // @ts-ignore
                                    [];
                                } },
                            ...{ class: "del" },
                            'aria-label': "删除",
                        });
                        /** @type {__VLS_StyleScopedClasses['del']} */ ;
                        __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                            width: "15",
                            height: "15",
                            viewBox: "0 0 24 24",
                            fill: "none",
                            stroke: "currentColor",
                            'stroke-width': "2",
                            'stroke-linecap': "round",
                        });
                        __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                            d: "M6 6l12 12M18 6L6 18",
                        });
                        // @ts-ignore
                        [];
                    }
                    if (!g.convs.length) {
                        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                            ...{ class: "ws-empty" },
                        });
                        /** @type {__VLS_StyleScopedClasses['ws-empty']} */ ;
                    }
                }
                // @ts-ignore
                [];
            }
        }
        if (starred.value.length) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "group-label" },
            });
            /** @type {__VLS_StyleScopedClasses['group-label']} */ ;
            const __VLS_3 = __VLS_tryAsConstant((starred.value));
            for (const [c] of __VLS_vFor(__VLS_nonNull(__VLS_3))) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ onClick: (...[$event]) => {
                            void $event;
                            if (!(filtered.value.length || wsGroups.value.length))
                                throw 0;
                            if (!(starred.value.length))
                                throw 0;
                            return (pick(c.id));
                            // @ts-ignore
                            [starred, starred,];
                        } },
                    ...{ onKeydown: (...[$event]) => {
                            void $event;
                            if (!(filtered.value.length || wsGroups.value.length))
                                throw 0;
                            if (!(starred.value.length))
                                throw 0;
                            return (pick(c.id));
                            // @ts-ignore
                            [];
                        } },
                    key: (c.id),
                    ...{ class: "conv-item" },
                    ...{ class: ({ active: c.id === state.value.activeId }) },
                    tabindex: "0",
                    role: "button",
                });
                /** @type {__VLS_StyleScopedClasses['conv-item']} */ ;
                /** @type {__VLS_StyleScopedClasses['active']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "t" },
                });
                /** @type {__VLS_StyleScopedClasses['t']} */ ;
                (c.title || '新对话');
                __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                    ...{ onClick: (...[$event]) => {
                            void $event;
                            if (!(filtered.value.length || wsGroups.value.length))
                                throw 0;
                            if (!(starred.value.length))
                                throw 0;
                            return (star(c.id, $event));
                            // @ts-ignore
                            [state,];
                        } },
                    ...{ class: "star on" },
                    'aria-label': "取消收藏",
                });
                /** @type {__VLS_StyleScopedClasses['star']} */ ;
                /** @type {__VLS_StyleScopedClasses['on']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                    width: "14",
                    height: "14",
                    viewBox: "0 0 24 24",
                    fill: "currentColor",
                });
                __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                    d: "M12 2.5l2.9 6 6.6.9-4.8 4.6 1.1 6.5L12 17.4 6.2 20.5l1.1-6.5L2.5 9.4l6.6-.9z",
                });
                __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                    ...{ onClick: (...[$event]) => {
                            void $event;
                            if (!(filtered.value.length || wsGroups.value.length))
                                throw 0;
                            if (!(starred.value.length))
                                throw 0;
                            return (moveFolder(c, $event));
                            // @ts-ignore
                            [];
                        } },
                    ...{ class: "fold" },
                    ...{ class: ({ has: !!c.folder }) },
                    'aria-label': "移动到文件夹",
                });
                /** @type {__VLS_StyleScopedClasses['fold']} */ ;
                /** @type {__VLS_StyleScopedClasses['has']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                    width: "14",
                    height: "14",
                    viewBox: "0 0 24 24",
                    fill: "none",
                    stroke: "currentColor",
                    'stroke-width': "1.8",
                    'stroke-linecap': "round",
                    'stroke-linejoin': "round",
                });
                __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                    d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
                });
                __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                    ...{ onClick: (...[$event]) => {
                            void $event;
                            if (!(filtered.value.length || wsGroups.value.length))
                                throw 0;
                            if (!(starred.value.length))
                                throw 0;
                            return (del(c.id, $event));
                            // @ts-ignore
                            [];
                        } },
                    ...{ class: "del" },
                    'aria-label': "删除",
                });
                /** @type {__VLS_StyleScopedClasses['del']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                    width: "15",
                    height: "15",
                    viewBox: "0 0 24 24",
                    fill: "none",
                    stroke: "currentColor",
                    'stroke-width': "2",
                    'stroke-linecap': "round",
                });
                __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                    d: "M6 6l12 12M18 6L6 18",
                });
                // @ts-ignore
                [];
            }
        }
        if (others.value.length && (hasStarred.value || query.value || wsGroups.value.length)) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "group-label" },
            });
            /** @type {__VLS_StyleScopedClasses['group-label']} */ ;
            (wsGroups.value.length ? '普通对话' : hasStarred.value ? '全部对话' : '对话');
        }
        const __VLS_4 = __VLS_tryAsConstant((others.value));
        for (const [c] of __VLS_vFor(__VLS_nonNull(__VLS_4))) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!(filtered.value.length || wsGroups.value.length))
                            throw 0;
                        return (pick(c.id));
                        // @ts-ignore
                        [query, wsGroups, wsGroups, others, others, hasStarred, hasStarred,];
                    } },
                ...{ onKeydown: (...[$event]) => {
                        void $event;
                        if (!(filtered.value.length || wsGroups.value.length))
                            throw 0;
                        return (pick(c.id));
                        // @ts-ignore
                        [];
                    } },
                key: (c.id),
                ...{ class: "conv-item" },
                ...{ class: ({ active: c.id === state.value.activeId }) },
                tabindex: "0",
                role: "button",
            });
            /** @type {__VLS_StyleScopedClasses['conv-item']} */ ;
            /** @type {__VLS_StyleScopedClasses['active']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "t" },
            });
            /** @type {__VLS_StyleScopedClasses['t']} */ ;
            (c.title || '新对话');
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!(filtered.value.length || wsGroups.value.length))
                            throw 0;
                        return (star(c.id, $event));
                        // @ts-ignore
                        [state,];
                    } },
                ...{ class: "star" },
                'aria-label': "收藏",
            });
            /** @type {__VLS_StyleScopedClasses['star']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                width: "14",
                height: "14",
                viewBox: "0 0 24 24",
                fill: "none",
                stroke: "currentColor",
                'stroke-width': "1.8",
                'stroke-linejoin': "round",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M12 2.5l2.9 6 6.6.9-4.8 4.6 1.1 6.5L12 17.4 6.2 20.5l1.1-6.5L2.5 9.4l6.6-.9z",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!(filtered.value.length || wsGroups.value.length))
                            throw 0;
                        return (moveFolder(c, $event));
                        // @ts-ignore
                        [];
                    } },
                ...{ class: "fold" },
                ...{ class: ({ has: !!c.folder }) },
                'aria-label': "移动到文件夹",
            });
            /** @type {__VLS_StyleScopedClasses['fold']} */ ;
            /** @type {__VLS_StyleScopedClasses['has']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                width: "14",
                height: "14",
                viewBox: "0 0 24 24",
                fill: "none",
                stroke: "currentColor",
                'stroke-width': "1.8",
                'stroke-linecap': "round",
                'stroke-linejoin': "round",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!(filtered.value.length || wsGroups.value.length))
                            throw 0;
                        return (del(c.id, $event));
                        // @ts-ignore
                        [];
                    } },
                ...{ class: "del" },
                'aria-label': "删除",
            });
            /** @type {__VLS_StyleScopedClasses['del']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                width: "15",
                height: "15",
                viewBox: "0 0 24 24",
                fill: "none",
                stroke: "currentColor",
                'stroke-width': "2",
                'stroke-linecap': "round",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M6 6l12 12M18 6L6 18",
            });
            // @ts-ignore
            [];
        }
    }
    else {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "none" },
        });
        /** @type {__VLS_StyleScopedClasses['none']} */ ;
        (query.value ? '没有匹配的对话' : '还没有对话');
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "drawer-foot" },
    });
    /** @type {__VLS_StyleScopedClasses['drawer-foot']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.a, __VLS_intrinsics.a)({
        ...{ onClick: (onPair) },
        href: "#",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.a, __VLS_intrinsics.a)({
        ...{ onClick: (onSettings) },
        href: "#",
    });
    // @ts-ignore
    [query,];
    return {};
};
void [__VLS_template];
const __VLS_export = (await import('vue')).defineComponent({});
export default {};
