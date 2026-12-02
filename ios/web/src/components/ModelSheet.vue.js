/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/template-helpers.d.ts" />
/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/props-fallback.d.ts" />
import { computed, reactive, ref, watch } from 'vue';
import { state, ui, toast } from '../lib/state';
import { closeModelSheet, openSettings, loadProviders, providerHost, selectModel, refreshProvider, saveProvider, deleteProvider, updateProviderModels, saveModelMeta, } from '../lib/api';
import { useSheetDrag } from '../lib/sheetDrag';
import { CAP_INFO, CAP_KEYS, CAP_LEGEND, THINK_INFO, THINK_LEVELS, fmtCtx, modelMeta } from '../lib/models';
const filter = ref('');
const showForm = ref(false);
const addBoxFor = ref(null);
const addModelName = ref('');
const refreshing = ref(null);
const saving = ref(false);
const keyVisible = ref(false);
// 正在展开“能力与参数”的模型（providerId|model）
const metaFor = ref(null);
const ctxDraft = ref('');
const form = reactive({
    name: '',
    base_url: '',
    api_key: '',
    initialModel: '',
});
const presets = [
    { name: 'OpenAI', url: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    { name: 'DeepSeek', url: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    { name: '阶跃星辰', url: 'https://api.stepfun.com/v1', model: 'step-5-preview' },
    { name: '阿里云百炼', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
];
const totalModels = computed(() => state.providers.reduce((n, p) => n + (p.models || []).length, 0));
const activePid = computed(() => (state.cfg.active && state.cfg.active.provider) || '');
const currentModel = computed(() => state.cfg.model || '');
const visible = computed(() => {
    const f = filter.value.trim().toLowerCase();
    return state.providers
        .map((prov) => {
        const all = prov.models || [];
        const nameHit = (prov.name || '').toLowerCase().includes(f);
        const models = !f || nameHit ? all : all.filter((m) => m.toLowerCase().includes(f));
        return { prov, models, nameHit };
    })
        .filter((x) => !filter.value || x.models.length || x.nameHit);
});
watch(() => ui.modelSheet, (open) => {
    if (open) {
        showForm.value = false;
        filter.value = '';
        loadProviders();
    }
});
function isOpen(id) {
    return !!filter.value || state.openGroups.has(id);
}
function toggleGroup(id) {
    if (state.openGroups.has(id))
        state.openGroups.delete(id);
    else
        state.openGroups.add(id);
}
function startAdd() {
    state.editingProvider = null;
    form.name = '';
    form.base_url = '';
    form.api_key = '';
    form.initialModel = '';
    keyVisible.value = false;
    showForm.value = true;
}
function startEdit(prov) {
    state.editingProvider = prov.id;
    form.name = prov.name || '';
    form.base_url = prov.base_url || '';
    form.api_key = '';
    form.initialModel = '';
    keyVisible.value = false;
    showForm.value = true;
}
function applyPreset(p) {
    form.name = p.name;
    form.base_url = p.url;
    form.initialModel = p.model;
}
async function doRefresh(prov, btn) {
    refreshing.value = prov.id;
    await refreshProvider(prov.id, false);
    refreshing.value = null;
    if (btn)
        btn.textContent = '获取列表';
}
async function doDelete(prov) {
    if (!window.confirm(`删除运营商「${prov.name}」及其模型配置？`))
        return;
    const ok = await deleteProvider(prov.id);
    if (ok)
        toast('运营商已删除');
}
function openAddBox(id) {
    addBoxFor.value = addBoxFor.value === id ? null : id;
    addModelName.value = '';
}
async function submitAddModel(prov) {
    const name = addModelName.value.trim();
    if (!name) {
        toast('请输入模型 ID');
        return;
    }
    if ((prov.models || []).includes(name)) {
        toast('这个模型已经在列表里');
        return;
    }
    try {
        await updateProviderModels(prov.id, [...(prov.models || []), name]);
        toast('已添加 ' + name);
        addModelName.value = '';
        addBoxFor.value = null;
    }
    catch (e) {
        toast(e.message || '添加失败');
    }
}
async function removeModel(prov, m) {
    if (prov.id === activePid.value && m === currentModel.value) {
        toast('当前模型正在使用，请先切换到其他模型');
        return;
    }
    if (!window.confirm(`从「${prov.name}」中移除模型 ${m}？`))
        return;
    try {
        await updateProviderModels(prov.id, (prov.models || []).filter((x) => x !== m));
        toast('已移除 ' + m);
    }
    catch (e) {
        toast(e.message || '移除失败');
    }
}
/* ---------------- 模型能力 / 上下文 / 思考强度 ---------------- */
function metaKey(prov, m) {
    return prov.id + '|' + m;
}
function metaOf(prov, m) {
    return modelMeta(prov.id, m);
}
function toggleMeta(prov, m) {
    const k = metaKey(prov, m);
    if (metaFor.value === k) {
        metaFor.value = null;
        return;
    }
    metaFor.value = k;
    ctxDraft.value = String(Math.round(metaOf(prov, m).ctx / 1000));
}
async function patchMeta(prov, m, patch) {
    try {
        await saveModelMeta(prov.id, m, patch);
    }
    catch (e) {
        toast(e.message || '保存失败');
    }
}
async function toggleCap(prov, m, cap) {
    const caps = [...metaOf(prov, m).caps];
    const i = caps.indexOf(cap);
    if (i >= 0)
        caps.splice(i, 1);
    else
        caps.push(cap);
    await patchMeta(prov, m, { caps });
}
async function commitCtx(prov, m) {
    const k = Math.round(Number(ctxDraft.value));
    if (!k || k <= 0) {
        ctxDraft.value = String(Math.round(metaOf(prov, m).ctx / 1000));
        return;
    }
    await patchMeta(prov, m, { ctx: k * 1000 });
}
async function setThinking(prov, m, level) {
    await patchMeta(prov, m, { thinking: level });
}
async function resetMeta(prov, m) {
    await patchMeta(prov, m, { caps: null, ctx: null, thinking: 'auto' });
    ctxDraft.value = String(Math.round(metaOf(prov, m).ctx / 1000));
    toast('已恢复自动识别');
}
async function pick(prov, m) {
    await selectModel(prov.id, m);
}
async function submitForm() {
    const name = form.name.trim();
    const baseUrl = form.base_url.trim();
    const key = form.api_key.trim();
    const editingId = state.editingProvider;
    if (!name) {
        toast('请填写运营商名称');
        return;
    }
    if (!baseUrl) {
        toast('请填写 API 地址');
        return;
    }
    if (!editingId && !key) {
        toast('请填写 API Key');
        return;
    }
    const current = editingId ? state.providers.find((p) => p.id === editingId) : null;
    const models = [...((current && current.models) || [])];
    if (form.initialModel && !models.includes(form.initialModel))
        models.push(form.initialModel);
    saving.value = true;
    try {
        const j = await saveProvider({
            id: editingId || undefined,
            name,
            base_url: baseUrl,
            api_key: key && key.indexOf('•') < 0 ? key : '',
            models,
        });
        const pid = j.provider && j.provider.id;
        if (pid)
            state.openGroups.add(pid);
        showForm.value = false;
        await loadProviders();
        if (!editingId && pid) {
            const result = await refreshProvider(pid, true);
            if (result && result.ok && (result.models || []).length)
                toast(`已保存，并获取 ${result.models.length} 个模型`);
            else
                toast('运营商已保存，可手动添加模型');
        }
        else {
            toast('运营商设置已保存');
        }
    }
    catch (e) {
        toast('保存失败：' + e.message, 3200);
    }
    finally {
        saving.value = false;
    }
}
function backToList() {
    showForm.value = false;
    state.editingProvider = null;
}
function sheetEl() {
    return document.getElementById('modelSheet');
}
const { down: onHeadDown } = useSheetDrag(sheetEl, closeModelSheet);
const __VLS_ctx = {};
let __VLS_components;
let __VLS_intrinsics;
let __VLS_directives;
void __VLS_ctx, __VLS_components, __VLS_intrinsics, __VLS_directives;
const __VLS_template = () => {
    __VLS_withDotValue(ui, {});
    __VLS_withDotValue(showForm, {});
    __VLS_withDotValue(filter, {});
    __VLS_withDotValue(state, {});
    __VLS_withDotValue(CAP_INFO, {});
    __VLS_withDotValue(visible, {});
    __VLS_withDotValue(activePid, {});
    __VLS_withDotValue(refreshing, {});
    __VLS_withDotValue(currentModel, {});
    __VLS_withDotValue(metaFor, {});
    __VLS_withDotValue(THINK_INFO, {});
    __VLS_withDotValue(addBoxFor, {});
    __VLS_withDotValue(form, {});
    __VLS_withDotValue(keyVisible, {});
    __VLS_withDotValue(saving, {});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        id: "modelSheet",
        ...{ class: "sheet" },
        ...{ class: ({ open: ui.value.modelSheet }) },
        inert: (!ui.value.modelSheet),
    });
    /** @type {__VLS_StyleScopedClasses['sheet']} */ ;
    /** @type {__VLS_StyleScopedClasses['open']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ onPointerdown: (__VLS_unwrap(onHeadDown, {})) },
        ...{ class: "sheet-head" },
    });
    /** @type {__VLS_StyleScopedClasses['sheet-head']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (__VLS_unwrap(closeModelSheet, {})) },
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
        ...{ onClick: (...[$event]) => {
                void $event;
                __VLS_unwrap(closeModelSheet, {})();
                __VLS_unwrap(openSettings, {})(false);
                // @ts-ignore
                [ui, ui, onHeadDown, closeModelSheet, closeModelSheet, openSettings,];
            } },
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
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "sheet-body model-sheet-body" },
    });
    /** @type {__VLS_StyleScopedClasses['sheet-body']} */ ;
    /** @type {__VLS_StyleScopedClasses['model-sheet-body']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.section, __VLS_intrinsics.section)({
        id: "modelBrowser",
    });
    const __VLS_0 = __VLS_asFunctionalDirective(__VLS_directives.vShow, {});
    __VLS_0(__VLS_nonNull(null), { ...__VLS_directiveBindingRestFields, value: (!showForm.value), }, ...__VLS_directiveHookArgsRest(__VLS_0));
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "model-search" },
    });
    /** @type {__VLS_StyleScopedClasses['model-search']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
        width: "17",
        height: "17",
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
        value: (filter.value),
        type: "text",
        placeholder: "搜索运营商或模型",
        autocapitalize: "off",
        autocorrect: "off",
        spellcheck: "false",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (filter.value = '');
                // @ts-ignore
                [showForm, filter, filter,];
            } },
        type: "button",
        'aria-label': "清空搜索",
    });
    const __VLS_1 = __VLS_asFunctionalDirective(__VLS_directives.vShow, {});
    __VLS_1(__VLS_nonNull(null), { ...__VLS_directiveBindingRestFields, value: (!!filter.value), }, ...__VLS_directiveHookArgsRest(__VLS_1));
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "model-list-caption" },
    });
    /** @type {__VLS_StyleScopedClasses['model-list-caption']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
    (state.value.providers.length ? `${state.value.providers.length} 个运营商 · ${__VLS_unwrap(totalModels, {})} 个模型` : '');
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "cap-legend" },
    });
    /** @type {__VLS_StyleScopedClasses['cap-legend']} */ ;
    const __VLS_2 = __VLS_tryAsConstant((__VLS_unwrap(CAP_LEGEND, {})));
    for (const [c] of __VLS_vFor(__VLS_nonNull(__VLS_2))) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            key: (c),
            ...{ class: "lg-item" },
        });
        /** @type {__VLS_StyleScopedClasses['lg-item']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({
            ...{ class: "lg-dot" },
            ...{ class: ('cap-' + c) },
        });
        /** @type {__VLS_StyleScopedClasses['lg-dot']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
        (CAP_INFO.value[c].short);
        __VLS_asFunctionalElement1(__VLS_intrinsics.em, __VLS_intrinsics.em)({});
        (CAP_INFO.value[c].hint);
        // @ts-ignore
        [filter, state, state, totalModels, CAP_LEGEND, CAP_INFO, CAP_INFO,];
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "lg-item lg-none" },
    });
    /** @type {__VLS_StyleScopedClasses['lg-item']} */ ;
    /** @type {__VLS_StyleScopedClasses['lg-none']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({
        ...{ class: "lg-dot" },
    });
    /** @type {__VLS_StyleScopedClasses['lg-dot']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.em, __VLS_intrinsics.em)({});
    if (!state.value.providers.length) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "model-empty" },
        });
        /** @type {__VLS_StyleScopedClasses['model-empty']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.br)({});
    }
    else if (!visible.value.length) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "model-empty" },
        });
        /** @type {__VLS_StyleScopedClasses['model-empty']} */ ;
    }
    const __VLS_3 = __VLS_tryAsConstant((visible.value));
    for (const [{ prov, models }] of __VLS_vFor(__VLS_nonNull(__VLS_3))) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            key: (prov.id),
            ...{ class: "prov-group" },
            ...{ class: ({ open: isOpen(prov.id), 'active-provider': prov.id === activePid.value }) },
        });
        /** @type {__VLS_StyleScopedClasses['prov-group']} */ ;
        /** @type {__VLS_StyleScopedClasses['open']} */ ;
        /** @type {__VLS_StyleScopedClasses['active-provider']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "prov-head" },
        });
        /** @type {__VLS_StyleScopedClasses['prov-head']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (toggleGroup(prov.id));
                    // @ts-ignore
                    [state, visible, visible, activePid,];
                } },
            type: "button",
            ...{ class: "prov-toggle" },
            'aria-expanded': (isOpen(prov.id)),
        });
        /** @type {__VLS_StyleScopedClasses['prov-toggle']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
            ...{ class: "chev" },
            width: "12",
            height: "12",
            viewBox: "0 0 24 24",
            fill: "none",
            stroke: "currentColor",
            'stroke-width': "2.5",
            'stroke-linecap': "round",
            'stroke-linejoin': "round",
        });
        /** @type {__VLS_StyleScopedClasses['chev']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
            d: "M9 6l6 6-6 6",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "prov-logo" },
        });
        /** @type {__VLS_StyleScopedClasses['prov-logo']} */ ;
        ((prov.name || 'AI').trim().charAt(0) || 'AI');
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "prov-name-wrap" },
        });
        /** @type {__VLS_StyleScopedClasses['prov-name-wrap']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "prov-name" },
        });
        /** @type {__VLS_StyleScopedClasses['prov-name']} */ ;
        (prov.name || prov.base_url || prov.id);
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "prov-host" },
        });
        /** @type {__VLS_StyleScopedClasses['prov-host']} */ ;
        (__VLS_unwrap(providerHost, {})(prov.base_url));
        if (prov.id === activePid.value) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "prov-badge" },
            });
            /** @type {__VLS_StyleScopedClasses['prov-badge']} */ ;
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "prov-count" },
        });
        /** @type {__VLS_StyleScopedClasses['prov-count']} */ ;
        ((prov.models || []).length);
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "prov-body" },
        });
        /** @type {__VLS_StyleScopedClasses['prov-body']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "prov-actions" },
        });
        /** @type {__VLS_StyleScopedClasses['prov-actions']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (openAddBox(prov.id));
                    // @ts-ignore
                    [activePid, providerHost,];
                } },
            type: "button",
            ...{ class: "prov-act" },
        });
        /** @type {__VLS_StyleScopedClasses['prov-act']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (doRefresh(prov));
                    // @ts-ignore
                    [];
                } },
            type: "button",
            ...{ class: "prov-act" },
            disabled: (refreshing.value === prov.id),
        });
        /** @type {__VLS_StyleScopedClasses['prov-act']} */ ;
        (refreshing.value === prov.id ? '获取中…' : '获取列表');
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (startEdit(prov));
                    // @ts-ignore
                    [refreshing, refreshing,];
                } },
            type: "button",
            ...{ class: "prov-act" },
        });
        /** @type {__VLS_StyleScopedClasses['prov-act']} */ ;
        if (state.value.providers.length > 1) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        __VLS_withDotValue(state, {});
                        if (!(state.value.providers.length > 1))
                            throw 0;
                        return (doDelete(prov));
                        // @ts-ignore
                        [state,];
                    } },
                type: "button",
                ...{ class: "prov-act danger" },
            });
            /** @type {__VLS_StyleScopedClasses['prov-act']} */ ;
            /** @type {__VLS_StyleScopedClasses['danger']} */ ;
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "prov-models" },
        });
        /** @type {__VLS_StyleScopedClasses['prov-models']} */ ;
        const __VLS_4 = __VLS_tryAsConstant((models));
        for (const [m] of __VLS_vFor(__VLS_nonNull(__VLS_4))) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.template)({
                key: (m),
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "model-row" },
                ...{ class: ({ cur: prov.id === activePid.value && m === currentModel.value, expanded: metaFor.value === metaKey(prov, m) }) },
            });
            /** @type {__VLS_StyleScopedClasses['model-row']} */ ;
            /** @type {__VLS_StyleScopedClasses['cur']} */ ;
            /** @type {__VLS_StyleScopedClasses['expanded']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        return (pick(prov, m));
                        // @ts-ignore
                        [activePid, currentModel, metaFor,];
                    } },
                type: "button",
                ...{ class: "model-select" },
                title: (m),
            });
            /** @type {__VLS_StyleScopedClasses['model-select']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "n" },
            });
            /** @type {__VLS_StyleScopedClasses['n']} */ ;
            (m);
            const __VLS_5 = __VLS_tryAsConstant((metaOf(prov, m).caps.slice(0, 2)));
            for (const [c] of __VLS_vFor(__VLS_nonNull(__VLS_5))) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    key: (c),
                    ...{ class: "tag" },
                    ...{ class: (['cap-' + c, { needs: c === 'image' || c === 'video' }]) },
                    title: (CAP_INFO.value[c]?.hint),
                });
                /** @type {__VLS_StyleScopedClasses['tag']} */ ;
                /** @type {__VLS_StyleScopedClasses['needs']} */ ;
                (CAP_INFO.value[c]?.short || c);
                // @ts-ignore
                [CAP_INFO, CAP_INFO,];
            }
            if (metaOf(prov, m).caps.length > 2) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "tag more" },
                    title: (metaOf(prov, m).caps.map((c) => {
                        __VLS_withDotValue(CAP_INFO, {});
                        return (CAP_INFO.value[c]?.short);
                    }).join('、')),
                });
                /** @type {__VLS_StyleScopedClasses['tag']} */ ;
                /** @type {__VLS_StyleScopedClasses['more']} */ ;
                (metaOf(prov, m).caps.length - 2);
            }
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "ctx-mini" },
            });
            /** @type {__VLS_StyleScopedClasses['ctx-mini']} */ ;
            (__VLS_unwrap(fmtCtx, {})(metaOf(prov, m).ctx));
            if (prov.id === activePid.value && m === currentModel.value) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                    ...{ class: "check" },
                    width: "15",
                    height: "15",
                    viewBox: "0 0 24 24",
                    fill: "none",
                    stroke: "currentColor",
                    'stroke-width': "2.6",
                    'stroke-linecap': "round",
                    'stroke-linejoin': "round",
                });
                /** @type {__VLS_StyleScopedClasses['check']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                    d: "M4 12l5 5L20 6",
                });
            }
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        return (toggleMeta(prov, m));
                        // @ts-ignore
                        [CAP_INFO, activePid, currentModel, fmtCtx,];
                    } },
                type: "button",
                ...{ class: "model-more" },
                ...{ class: ({ on: metaFor.value === metaKey(prov, m) }) },
                'aria-label': ('设置 ' + m),
            });
            /** @type {__VLS_StyleScopedClasses['model-more']} */ ;
            /** @type {__VLS_StyleScopedClasses['on']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                width: "15",
                height: "15",
                viewBox: "0 0 24 24",
                fill: "none",
                stroke: "currentColor",
                'stroke-width': "1.9",
                'stroke-linecap': "round",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M4 7h10M18 7h2M4 17h4M12 17h8",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.circle)({
                cx: "16",
                cy: "7",
                r: "2.2",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.circle)({
                cx: "10",
                cy: "17",
                r: "2.2",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        return (removeModel(prov, m));
                        // @ts-ignore
                        [metaFor,];
                    } },
                type: "button",
                ...{ class: "model-del" },
                'aria-label': ('移除 ' + m),
            });
            /** @type {__VLS_StyleScopedClasses['model-del']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
                width: "14",
                height: "14",
                viewBox: "0 0 24 24",
                fill: "none",
                stroke: "currentColor",
                'stroke-width': "1.8",
                'stroke-linecap': "round",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
                d: "M6 6l12 12M18 6L6 18",
            });
            if (metaFor.value === metaKey(prov, m)) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ class: "meta-panel" },
                });
                /** @type {__VLS_StyleScopedClasses['meta-panel']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ class: "meta-line" },
                });
                /** @type {__VLS_StyleScopedClasses['meta-line']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "meta-label" },
                });
                /** @type {__VLS_StyleScopedClasses['meta-label']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ class: "cap-chips" },
                });
                /** @type {__VLS_StyleScopedClasses['cap-chips']} */ ;
                const __VLS_6 = __VLS_tryAsConstant((__VLS_unwrap(CAP_KEYS, {})));
                for (const [c] of __VLS_vFor(__VLS_nonNull(__VLS_6))) {
                    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                        ...{ onClick: (...[$event]) => {
                                void $event;
                                if (!(metaFor.value === metaKey(prov, m)))
                                    throw 0;
                                return (toggleCap(prov, m, c));
                                // @ts-ignore
                                [metaFor, CAP_KEYS,];
                            } },
                        key: (c),
                        type: "button",
                        ...{ class: "cap-chip" },
                        ...{ class: ({ on: metaOf(prov, m).caps.includes(c) }) },
                    });
                    /** @type {__VLS_StyleScopedClasses['cap-chip']} */ ;
                    /** @type {__VLS_StyleScopedClasses['on']} */ ;
                    (CAP_INFO.value[c].label);
                    // @ts-ignore
                    [CAP_INFO,];
                }
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ class: "meta-note" },
                });
                /** @type {__VLS_StyleScopedClasses['meta-note']} */ ;
                if (metaOf(prov, m).custom) {
                    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                        ...{ class: "meta-flag" },
                    });
                    /** @type {__VLS_StyleScopedClasses['meta-flag']} */ ;
                }
                __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
                __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
                __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ class: "meta-line" },
                });
                /** @type {__VLS_StyleScopedClasses['meta-line']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "meta-label" },
                });
                /** @type {__VLS_StyleScopedClasses['meta-label']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ class: "ctx-input" },
                });
                /** @type {__VLS_StyleScopedClasses['ctx-input']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
                    ...{ onBlur: (...[$event]) => {
                            void $event;
                            if (!(metaFor.value === metaKey(prov, m)))
                                throw 0;
                            return (commitCtx(prov, m));
                            // @ts-ignore
                            [];
                        } },
                    ...{ onKeydown: (...[$event]) => {
                            void $event;
                            if (!(metaFor.value === metaKey(prov, m)))
                                throw 0;
                            return (commitCtx(prov, m));
                            // @ts-ignore
                            [];
                        } },
                    type: "number",
                    inputmode: "numeric",
                    min: "1",
                });
                (__VLS_unwrap(ctxDraft, {}));
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ class: "meta-line" },
                });
                /** @type {__VLS_StyleScopedClasses['meta-line']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "meta-label" },
                });
                /** @type {__VLS_StyleScopedClasses['meta-label']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ class: "cap-chips" },
                });
                /** @type {__VLS_StyleScopedClasses['cap-chips']} */ ;
                const __VLS_7 = __VLS_tryAsConstant((__VLS_unwrap(THINK_LEVELS, {})));
                for (const [lv] of __VLS_vFor(__VLS_nonNull(__VLS_7))) {
                    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                        ...{ onClick: (...[$event]) => {
                                void $event;
                                if (!(metaFor.value === metaKey(prov, m)))
                                    throw 0;
                                return (setThinking(prov, m, lv));
                                // @ts-ignore
                                [ctxDraft, THINK_LEVELS,];
                            } },
                        key: (lv),
                        type: "button",
                        ...{ class: "cap-chip" },
                        ...{ class: ({ on: metaOf(prov, m).thinking === lv }) },
                        title: (THINK_INFO.value[lv].hint),
                    });
                    /** @type {__VLS_StyleScopedClasses['cap-chip']} */ ;
                    /** @type {__VLS_StyleScopedClasses['on']} */ ;
                    (THINK_INFO.value[lv].label);
                    // @ts-ignore
                    [THINK_INFO, THINK_INFO,];
                }
                __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                    ...{ class: "meta-foot" },
                });
                /** @type {__VLS_StyleScopedClasses['meta-foot']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                    ...{ onClick: (...[$event]) => {
                            void $event;
                            if (!(metaFor.value === metaKey(prov, m)))
                                throw 0;
                            return (resetMeta(prov, m));
                            // @ts-ignore
                            [];
                        } },
                    type: "button",
                    ...{ class: "meta-reset" },
                });
                /** @type {__VLS_StyleScopedClasses['meta-reset']} */ ;
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "meta-hint" },
                });
                /** @type {__VLS_StyleScopedClasses['meta-hint']} */ ;
            }
            // @ts-ignore
            [];
        }
        if (!models.length) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "model-empty" },
            });
            /** @type {__VLS_StyleScopedClasses['model-empty']} */ ;
            (filter.value ? '没有匹配的模型' : '还没有模型，点上方「添加模型」或「获取列表」');
        }
        if (addBoxFor.value === prov.id) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "add-model-box" },
            });
            /** @type {__VLS_StyleScopedClasses['add-model-box']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
                ...{ onKeydown: (...[$event]) => {
                        void $event;
                        if (!(addBoxFor.value === prov.id))
                            throw 0;
                        return (submitAddModel(prov));
                        // @ts-ignore
                        [filter, addBoxFor,];
                    } },
                value: (__VLS_unwrap(addModelName, {})),
                type: "text",
                placeholder: "输入完整模型 ID",
                autocapitalize: "off",
                autocorrect: "off",
                spellcheck: "false",
            });
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        if (!(addBoxFor.value === prov.id))
                            throw 0;
                        return (submitAddModel(prov));
                        // @ts-ignore
                        [addModelName,];
                    } },
                type: "button",
            });
        }
        // @ts-ignore
        [];
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (startAdd) },
        type: "button",
        ...{ class: "add-provider-entry" },
    });
    /** @type {__VLS_StyleScopedClasses['add-provider-entry']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "entry-plus" },
    });
    /** @type {__VLS_StyleScopedClasses['entry-plus']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
        ...{ class: "entry-text" },
    });
    /** @type {__VLS_StyleScopedClasses['entry-text']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
        width: "16",
        height: "16",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        'stroke-width': "2",
        'stroke-linecap': "round",
        'stroke-linejoin': "round",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M9 6l6 6-6 6",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.section, __VLS_intrinsics.section)({
        id: "providerForm",
        ...{ class: "provider-editor" },
    });
    const __VLS_8 = __VLS_asFunctionalDirective(__VLS_directives.vShow, {});
    __VLS_8(__VLS_nonNull(null), { ...__VLS_directiveBindingRestFields, value: (showForm.value), }, ...__VLS_directiveHookArgsRest(__VLS_8));
    /** @type {__VLS_StyleScopedClasses['provider-editor']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (backToList) },
        type: "button",
        ...{ class: "provider-back" },
    });
    /** @type {__VLS_StyleScopedClasses['provider-back']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
        width: "16",
        height: "16",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        'stroke-width': "2",
        'stroke-linecap': "round",
        'stroke-linejoin': "round",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
        d: "M15 18l-6-6 6-6",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "provider-form-intro" },
    });
    /** @type {__VLS_StyleScopedClasses['provider-form-intro']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.h3, __VLS_intrinsics.h3)({});
    (state.value.editingProvider ? '编辑运营商' : '添加运营商');
    __VLS_asFunctionalElement1(__VLS_intrinsics.p, __VLS_intrinsics.p)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "provider-presets" },
    });
    /** @type {__VLS_StyleScopedClasses['provider-presets']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "preset-chips" },
    });
    /** @type {__VLS_StyleScopedClasses['preset-chips']} */ ;
    const __VLS_9 = __VLS_tryAsConstant((__VLS_unwrap(presets, {})));
    for (const [p] of __VLS_vFor(__VLS_nonNull(__VLS_9))) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (applyPreset(p));
                    // @ts-ignore
                    [showForm, state, presets,];
                } },
            key: (p.name),
            type: "button",
            ...{ class: ({ active: form.value.name === p.name && form.value.base_url === p.url }) },
        });
        /** @type {__VLS_StyleScopedClasses['active']} */ ;
        (p.name);
        // @ts-ignore
        [form, form,];
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "form-step" },
    });
    /** @type {__VLS_StyleScopedClasses['form-step']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "form-step-title" },
    });
    /** @type {__VLS_StyleScopedClasses['form-step-title']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        value: (form.value.name),
        type: "text",
        placeholder: "例如：DeepSeek、阶跃星辰",
        autocomplete: "off",
        spellcheck: "false",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "form-step" },
    });
    /** @type {__VLS_StyleScopedClasses['form-step']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "form-step-title" },
    });
    /** @type {__VLS_StyleScopedClasses['form-step-title']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.label, __VLS_intrinsics.label)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        value: (form.value.base_url),
        type: "text",
        placeholder: "https://api.example.com/v1",
        inputmode: "url",
        autocapitalize: "off",
        autocorrect: "off",
        spellcheck: "false",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.label, __VLS_intrinsics.label)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "key-field" },
    });
    /** @type {__VLS_StyleScopedClasses['key-field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        type: (keyVisible.value ? 'text' : 'password'),
        placeholder: (state.value.editingProvider ? '已保存，留空则不修改' : '粘贴服务商提供的 Key'),
        autocapitalize: "off",
        autocorrect: "off",
        spellcheck: "false",
    });
    (form.value.api_key);
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (keyVisible.value = !keyVisible.value);
                // @ts-ignore
                [state, form, form, form, keyVisible, keyVisible, keyVisible,];
            } },
        type: "button",
    });
    (keyVisible.value ? '隐藏' : '显示');
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    (state.value.editingProvider ? '已保存 Key；留空表示不修改' : '仅保存在这台电脑的 config.json 中');
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "form-step" },
    });
    /** @type {__VLS_StyleScopedClasses['form-step']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "form-step-title" },
    });
    /** @type {__VLS_StyleScopedClasses['form-step-title']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.em, __VLS_intrinsics.em)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        value: (form.value.initialModel),
        type: "text",
        placeholder: "例如：gpt-4o-mini、deepseek-chat",
        autocapitalize: "off",
        autocorrect: "off",
        spellcheck: "false",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (submitForm) },
        type: "button",
        ...{ class: "primary-btn" },
        disabled: (saving.value),
    });
    /** @type {__VLS_StyleScopedClasses['primary-btn']} */ ;
    (saving.value ? '保存中…' : state.value.editingProvider ? '保存修改' : '保存并获取模型');
    __VLS_asFunctionalElement1(__VLS_intrinsics.p, __VLS_intrinsics.p)({
        ...{ class: "provider-form-note" },
    });
    /** @type {__VLS_StyleScopedClasses['provider-form-note']} */ ;
    // @ts-ignore
    [state, state, form, keyVisible, saving, saving,];
    return {};
};
void [__VLS_template];
const __VLS_export = (await import('vue')).defineComponent({});
export default {};
