/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/template-helpers.d.ts" />
/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/props-fallback.d.ts" />
import { reactive, ref, watch } from 'vue';
import { ui, toast } from '../lib/state';
import { closeKbSheet, loadKbDocs, loadKbFolders, addKbDoc, uploadKbFile, getKbDoc, delKbDoc, } from '../lib/api';
import { useSheetDrag } from '../lib/sheetDrag';
const q = ref('');
const docs = ref([]);
const folders = ref([]);
/** '' = 全部，'-' = 未分组，其它 = 具体分区 */
const folder = ref('');
const loading = ref(false);
const searching = ref(false);
const viewing = ref(null);
const viewText = ref('');
const viewLoading = ref(false);
const textCache = new Map();
const confirmDel = ref(0);
let confirmTimer = null;
let searchTimer = null;
const addOpen = ref(false);
const addForm = reactive({ title: '', folder: '', text: '' });
const adding = ref(false);
const fileInput = ref(null);
const uploading = ref(false);
const newFolderMode = ref(false);
const newFolder = ref('');
/** 侧边栏选中的分区（新建未落库的也显示） */
const chipList = ref([]);
function syncChips() {
    const list = [...folders.value];
    const cur = folder.value;
    if (cur && cur !== '-' && !list.some((f) => f.name === cur))
        list.push({ name: cur, n: 0 });
    chipList.value = list;
}
function targetFolder() {
    if (folder.value && folder.value !== '-')
        return folder.value;
    return addForm.folder.trim() || '';
}
async function refresh() {
    loading.value = true;
    if (q.value.trim())
        searching.value = true;
    try {
        const [ds, fs] = await Promise.all([loadKbDocs(q.value.trim(), folder.value), loadKbFolders()]);
        docs.value = ds;
        folders.value = fs;
        syncChips();
    }
    finally {
        loading.value = false;
    }
}
watch(() => ui.kbSheet, (open) => {
    if (open)
        refresh();
});
function doSearch() {
    if (searchTimer)
        clearTimeout(searchTimer);
    searching.value = true;
    refresh();
}
/** 搜索框防抖：输入停 350ms 自动搜 */
watch(q, () => {
    if (!ui.kbSheet)
        return;
    if (searchTimer)
        clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
        if (!q.value.trim() && searching.value)
            searching.value = false;
        refresh();
    }, 350);
});
function setFolder(f) {
    folder.value = f;
    refresh();
}
function createFolder() {
    const name = newFolder.value.trim();
    if (!name) {
        toast('先输入分区名');
        return;
    }
    folder.value = name;
    newFolder.value = '';
    newFolderMode.value = false;
    syncChips();
    refresh();
}
function fmtDate(ts) {
    if (!ts)
        return '';
    const d = new Date(ts * 1000);
    return `${d.getMonth() + 1}月${d.getDate()}日`;
}
async function toggleView(d) {
    if (viewing.value === d.id) {
        viewing.value = null;
        return;
    }
    viewing.value = d.id;
    const cached = textCache.get(d.id);
    if (cached !== undefined) {
        viewText.value = cached;
        return;
    }
    viewLoading.value = true;
    viewText.value = '';
    try {
        const doc = await getKbDoc(d.id);
        const text = doc?.text || '（读取失败）';
        textCache.set(d.id, text);
        if (viewing.value === d.id)
            viewText.value = text;
    }
    finally {
        viewLoading.value = false;
    }
}
async function del(d) {
    if (confirmDel.value !== d.id) {
        confirmDel.value = d.id;
        if (confirmTimer)
            clearTimeout(confirmTimer);
        confirmTimer = setTimeout(() => (confirmDel.value = 0), 3000);
        return;
    }
    confirmDel.value = 0;
    try {
        await delKbDoc(d.id);
        textCache.delete(d.id);
        if (viewing.value === d.id)
            viewing.value = null;
        toast('已删除');
    }
    catch (e) {
        toast(e.message || '删除失败');
    }
    refresh();
}
async function saveAdd() {
    if (!addForm.text.trim()) {
        toast('先粘贴一些内容');
        return;
    }
    adding.value = true;
    try {
        const j = await addKbDoc({
            title: addForm.title.trim(),
            text: addForm.text,
            folder: addForm.folder.trim() || targetFolder(),
        });
        if (j.ok) {
            toast(`已入库${j.truncated ? '（超长已截断）' : ''}：${j.chars ?? 0} 字`);
            addForm.title = '';
            addForm.text = '';
            addOpen.value = false;
        }
        else {
            toast(j.error || '保存失败', 4200);
        }
    }
    catch (e) {
        toast(e.message || '保存失败', 4200);
    }
    finally {
        adding.value = false;
        refresh();
    }
}
async function onFiles(ev) {
    const input = ev.target;
    const list = [...(input.files || [])];
    input.value = '';
    if (!list.length)
        return;
    uploading.value = true;
    let okCount = 0;
    try {
        for (const f of list) {
            if (f.size > 25 * 1024 * 1024) {
                toast(f.name + ' 超过 25MB');
                continue;
            }
            const j = await uploadKbFile(f, targetFolder());
            if (j.ok) {
                okCount++;
                toast(`已入库：${j.title || f.name}（${j.chars ?? 0} 字）`);
            }
            else {
                toast(j.error || f.name + ' 入库失败', 4600);
            }
        }
    }
    finally {
        uploading.value = false;
        if (okCount)
            refresh();
    }
}
function sheetEl() {
    return document.getElementById('kbSheet');
}
const { down: onHeadDown } = useSheetDrag(sheetEl, closeKbSheet);
const __VLS_ctx = {};
let __VLS_components;
let __VLS_intrinsics;
let __VLS_directives;
void __VLS_ctx, __VLS_components, __VLS_intrinsics, __VLS_directives;
const __VLS_template = () => {
    __VLS_withDotValue(ui, {});
    __VLS_withDotValue(loading, {});
    __VLS_withDotValue(folder, {});
    __VLS_withDotValue(newFolderMode, {});
    __VLS_withDotValue(fileInput, {});
    __VLS_withDotValue(uploading, {});
    __VLS_withDotValue(addOpen, {});
    __VLS_withDotValue(addForm, {});
    __VLS_withDotValue(adding, {});
    __VLS_withDotValue(searching, {});
    __VLS_withDotValue(docs, {});
    __VLS_withDotValue(viewing, {});
    __VLS_withDotValue(viewLoading, {});
    __VLS_withDotValue(confirmDel, {});
    void {};
    /** @type {__VLS_StyleScopedClasses['kb-chips']} */ ;
    /** @type {__VLS_StyleScopedClasses['kb-chips']} */ ;
    /** @type {__VLS_StyleScopedClasses['kb-chips']} */ ;
    /** @type {__VLS_StyleScopedClasses['stack']} */ ;
    /** @type {__VLS_StyleScopedClasses['stack']} */ ;
    /** @type {__VLS_StyleScopedClasses['kb-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        id: "kbSheet",
        ...{ class: "sheet" },
        ...{ class: ({ open: ui.value.kbSheet }) },
        inert: (!ui.value.kbSheet),
    });
    /** @type {__VLS_StyleScopedClasses['sheet']} */ ;
    /** @type {__VLS_StyleScopedClasses['open']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ onPointerdown: (__VLS_unwrap(onHeadDown, {})) },
        ...{ class: "sheet-head" },
    });
    /** @type {__VLS_StyleScopedClasses['sheet-head']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (__VLS_unwrap(closeKbSheet, {})) },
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
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "row" },
    });
    /** @type {__VLS_StyleScopedClasses['row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        ...{ onKeydown: (doSearch) },
        value: (__VLS_unwrap(q, {})),
        type: "text",
        placeholder: "搜资料内容，如：预算 / 体检 / 老李",
        autocapitalize: "off",
        spellcheck: "false",
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (doSearch) },
        ...{ class: "mini-btn" },
        disabled: (loading.value),
    });
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    (loading.value ? '…' : '搜索');
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "kb-chips" },
    });
    /** @type {__VLS_StyleScopedClasses['kb-chips']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (setFolder(''));
                // @ts-ignore
                [ui, ui, onHeadDown, closeKbSheet, q, loading, loading,];
            } },
        ...{ class: ({ on: folder.value === '' }) },
    });
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (setFolder('-'));
                // @ts-ignore
                [folder,];
            } },
        ...{ class: ({ on: folder.value === '-' }) },
    });
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    const __VLS_0 = __VLS_tryAsConstant((__VLS_unwrap(chipList, {})));
    for (const [f] of __VLS_vFor(__VLS_nonNull(__VLS_0))) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (setFolder(f.name));
                    // @ts-ignore
                    [folder, chipList,];
                } },
            key: (f.name),
            ...{ class: ({ on: folder.value === f.name }) },
        });
        /** @type {__VLS_StyleScopedClasses['on']} */ ;
        (f.name);
        if (f.n) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.small, __VLS_intrinsics.small)({});
            (f.n);
        }
        // @ts-ignore
        [folder,];
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (newFolderMode.value = !newFolderMode.value);
                // @ts-ignore
                [newFolderMode, newFolderMode,];
            } },
        ...{ class: "kb-add-chip" },
    });
    /** @type {__VLS_StyleScopedClasses['kb-add-chip']} */ ;
    if (newFolderMode.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "row" },
            ...{ style: {} },
        });
        /** @type {__VLS_StyleScopedClasses['row']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
            ...{ onKeydown: (createFolder) },
            value: (__VLS_unwrap(newFolder, {})),
            type: "text",
            placeholder: "新分区名，如：工作 / 健康 / 报销",
            autocapitalize: "off",
            spellcheck: "false",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (createFolder) },
            ...{ class: "mini-btn" },
        });
        /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "row" },
    });
    /** @type {__VLS_StyleScopedClasses['row']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (fileInput.value?.click());
                // @ts-ignore
                [newFolderMode, newFolder, fileInput,];
            } },
        ...{ class: "mini-btn" },
        disabled: (uploading.value),
    });
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    (uploading.value ? '上传入库中…' : '上传文件入库');
    __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
        ...{ onClick: (...[$event]) => {
                void $event;
                return (addOpen.value = !addOpen.value);
                // @ts-ignore
                [uploading, uploading, addOpen, addOpen,];
            } },
        ...{ class: "mini-btn" },
    });
    /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
    (addOpen.value ? '收起' : '粘贴文本入库');
    __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
        ...{ onChange: (onFiles) },
        ref: "fileInput",
        type: "file",
        multiple: true,
        accept: ".pdf,.docx,.xlsx,.xls,.txt,.md,.csv,.json,.log,.py,.js,.ts,.html,.css,.xml,text/*,application/pdf",
        ...{ style: {} },
    });
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    if (addOpen.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "kb-add stack" },
        });
        /** @type {__VLS_StyleScopedClasses['kb-add']} */ ;
        /** @type {__VLS_StyleScopedClasses['stack']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
            value: (addForm.value.title),
            type: "text",
            placeholder: "标题（可留空，自动用日期）",
            autocapitalize: "off",
            spellcheck: "false",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
            value: (addForm.value.folder),
            type: "text",
            list: "kbFolderList",
            placeholder: "分区（可选）",
            autocapitalize: "off",
            spellcheck: "false",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.datalist, __VLS_intrinsics.datalist)({
            id: "kbFolderList",
        });
        const __VLS_1 = __VLS_tryAsConstant((__VLS_unwrap(folders, {})));
        for (const [f] of __VLS_vFor(__VLS_nonNull(__VLS_1))) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.option)({
                key: (f.name),
                value: (f.name),
            });
            // @ts-ignore
            [addOpen, addOpen, addForm, addForm, folders,];
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.textarea, __VLS_intrinsics.textarea)({
            value: (addForm.value.text),
            rows: "6",
            placeholder: "粘贴文字内容：笔记、导出的聊天记录、账单说明……",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "row" },
        });
        /** @type {__VLS_StyleScopedClasses['row']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (saveAdd) },
            ...{ class: "mini-btn" },
            disabled: (adding.value),
        });
        /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
        (adding.value ? '保存中…' : '存入资料库');
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "field" },
    });
    /** @type {__VLS_StyleScopedClasses['field']} */ ;
    __VLS_asFunctionalElement1(__VLS_intrinsics.label, __VLS_intrinsics.label)({});
    (searching.value ? `搜索结果（${docs.value.length}）` : `资料（${docs.value.length}）`);
    const __VLS_2 = __VLS_tryAsConstant((docs.value));
    for (const [d] of __VLS_vFor(__VLS_nonNull(__VLS_2))) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            key: (d.id),
            ...{ class: "kb-row" },
            ...{ class: ({ open: viewing.value === d.id }) },
        });
        /** @type {__VLS_StyleScopedClasses['kb-row']} */ ;
        /** @type {__VLS_StyleScopedClasses['open']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (toggleView(d));
                    // @ts-ignore
                    [addForm, adding, adding, searching, docs, docs, docs, viewing,];
                } },
            ...{ class: "kb-line" },
        });
        /** @type {__VLS_StyleScopedClasses['kb-line']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "kb-title" },
        });
        /** @type {__VLS_StyleScopedClasses['kb-title']} */ ;
        (d.title);
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "kb-meta" },
        });
        /** @type {__VLS_StyleScopedClasses['kb-meta']} */ ;
        (d.chars);
        (d.truncated ? '·截' : '');
        (fmtDate(d.ts));
        if (d.snip && viewing.value !== d.id) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "kb-snip" },
            });
            /** @type {__VLS_StyleScopedClasses['kb-snip']} */ ;
            (d.snip);
        }
        if (viewing.value === d.id) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.pre, __VLS_intrinsics.pre)({
                ...{ class: "kb-view" },
            });
            /** @type {__VLS_StyleScopedClasses['kb-view']} */ ;
            (viewLoading.value ? '读取中…' : __VLS_unwrap(viewText, {}));
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "kb-ops" },
        });
        /** @type {__VLS_StyleScopedClasses['kb-ops']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
            ...{ class: "kb-folder" },
        });
        /** @type {__VLS_StyleScopedClasses['kb-folder']} */ ;
        (d.folder || '未分组');
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    return (del(d));
                    // @ts-ignore
                    [viewing, viewing, viewLoading, viewText,];
                } },
            ...{ class: "mini-btn danger" },
        });
        /** @type {__VLS_StyleScopedClasses['mini-btn']} */ ;
        /** @type {__VLS_StyleScopedClasses['danger']} */ ;
        (confirmDel.value === d.id ? '确认删除' : '删除');
        // @ts-ignore
        [confirmDel,];
    }
    if (!docs.value.length && !loading.value) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "hint" },
        });
        /** @type {__VLS_StyleScopedClasses['hint']} */ ;
        (searching.value ? '没搜到。换更短的关键词（3 个字左右）再试，或检查是否在别的分区里。' : '还没有资料。点上面的「上传文件入库」或「粘贴文本入库」，把你的笔记、文档、聊天记录喂进来——这就是你的第二大脑。');
    }
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        ...{ class: "hint" },
    });
    /** @type {__VLS_StyleScopedClasses['hint']} */ ;
    // @ts-ignore
    [loading, searching, docs,];
    return {};
};
void [__VLS_template];
const __VLS_export = (await import('vue')).defineComponent({});
export default {};
