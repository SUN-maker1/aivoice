/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/template-helpers.d.ts" />
/// <reference types="D:/work/aivoice/desktop/node_modules/@vue/language-core/types/props-fallback.d.ts" />
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { state, live, ui, loadStore, saveStore, newConv, activeConv, isTouch, syncToServer, toast } from './lib/state';
import { loadConfig, closeAll, saveToken, openWsSheet, startPairHeartbeat } from './lib/api';
import { sendMessage, scrollToBottom, updateJumpLatest } from './lib/chat';
import { ensureTtsCtx } from './lib/tts';
import TopBar from './components/TopBar.vue';
import EmptyState from './components/EmptyState.vue';
import MessageRow from './components/MessageRow.vue';
import Composer from './components/Composer.vue';
import AppDrawer from './components/AppDrawer.vue';
import SettingsSheet from './components/SettingsSheet.vue';
import ModelSheet from './components/ModelSheet.vue';
import ToolSheet from './components/ToolSheet.vue';
import KbSheet from './components/KbSheet.vue';
import FsSheet from './components/FsSheet.vue';
import WsSheet from './components/WsSheet.vue';
import PairSheet from './components/PairSheet.vue';
import PairJoin from './components/PairJoin.vue';
import CodeViewer from './components/CodeViewer.vue';
import VoiceOverlay from './components/VoiceOverlay.vue';
import QaRail from './components/QaRail.vue';
import ToastHost from './components/ToastHost.vue';
import EditSheet from './components/EditSheet.vue';
import CodeBlock from './components/CodeBlock.vue';
import { answerConfirm, answerChoice } from './lib/api';
import { startEvents } from './lib/events';
const conv = computed(() => activeConv());
const messages = computed(() => conv.value?.messages || []);
const hasMessages = computed(() => messages.value.length > 0);
/* ---------------- 访问口令弹窗 ---------------- */
const tokenInput = ref('');
const tokenError = ref('');
async function submitToken() {
    const t = tokenInput.value.trim();
    if (!t)
        return;
    saveToken(t);
    tokenError.value = '';
    await loadConfig();
    if (!ui.tokenPrompt) {
        tokenInput.value = '';
        startEvents(); // 口令就绪，立刻接上电脑端实时事件，不用等退避重连
    }
    else {
        tokenError.value = '口令不对，请再试一次';
    }
}
function onScroll(e) {
    const sc = e.target;
    ui.stick = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 90;
    ui.topbarScrolled = sc.scrollTop > 4;
    updateJumpLatest();
}
watch(() => state.activeId, () => nextTick(() => scrollToBottom(true)));
function onEdit(index, content, images) {
    ui.editIndex = index;
    ui.editText = content;
    ui.editImages = images || [];
    ui.scrim = true;
}
function regenerate() {
    const c = activeConv();
    if (!c || state.streaming)
        return;
    let i = c.messages.length - 1;
    while (i >= 0 && c.messages[i].role !== 'user')
        i--;
    if (i < 0)
        return;
    const um = c.messages[i];
    // 当前回答存为该提问的分支（可随时切回）
    if (i + 1 < c.messages.length && c.messages[i + 1].role === 'assistant') {
        const cur = c.messages[i + 1];
        if (!um.branches)
            um.branches = [];
        if (!um.branches.includes(cur))
            um.branches.push(cur);
        um.activeBranch = um.branches.indexOf(cur);
    }
    c.messages.splice(i + 1);
    saveStore();
    sendMessage('', { resume: true });
}
/** 第 i 条（助手）消息的分支信息：数量/当前指针/预览文本；没有分支返回 null（不显示切换器） */
function branchInfo(i) {
    const um = messages.value[i - 1];
    if (!um || um.role !== 'user' || !um.branches || !um.branches.length)
        return null;
    return {
        count: um.branches.length,
        active: um.activeBranch ?? um.branches.length - 1,
        previews: um.branches.map((b) => {
            const t = (b.content || '').replace(/\s+/g, ' ').trim();
            return t ? t.slice(0, 46) : b.images?.length ? '（图片）' : '（空）';
        }),
    };
}
/** 切换某条提问的分支：把对应版本的回答替换到当前路径上 */
function switchBranch(userIdx, idx) {
    const c = activeConv();
    if (!c || state.streaming)
        return;
    const um = c.messages[userIdx];
    if (!um?.branches || idx < 0 || idx >= um.branches.length)
        return;
    um.activeBranch = idx;
    c.messages.splice(userIdx + 1, 1, um.branches[idx]);
    saveStore(true);
    navigator.vibrate?.(8);
    nextTick(() => scrollToBottom(false));
}
/* 切后台断流后自动续跑 */
function tryResumeStream() {
    const info = state.resumeTask;
    if (!info || !info.taskId || state.streaming)
        return;
    if (document.visibilityState === 'hidden')
        return;
    state.resumeTask = null;
    if (info.convId !== state.activeId)
        return;
    setTimeout(() => sendMessage('', { resume: true, taskId: info.taskId }), 200);
}
/* AI 写文件确认卡：批准了服务端才真正落盘（人在环） */
function approveConfirm() {
    const c = state.pendingConfirm;
    if (!c)
        return;
    void answerConfirm(c.id, true);
    if (live.active)
        live.note = '已批准，正在写入文件…';
}
function denyConfirm() {
    const c = state.pendingConfirm;
    if (!c)
        return;
    void answerConfirm(c.id, false);
}
/* 方案选择：手机也能替电脑拍板（后端挂起 300s 等这一个回答） */
const choicePicked = ref('');
const choiceCustom = ref('');
const choiceCustomOpen = ref(false);
const choiceBusy = ref(false);
watch(() => state.pendingChoice?.id, () => {
    choicePicked.value = state.pendingChoice?.options.find((o) => o.recommended)?.id || '';
    choiceCustom.value = '';
    choiceCustomOpen.value = false;
    choiceBusy.value = false;
}, { immediate: true });
async function submitChoice(optionId = choicePicked.value, custom = '') {
    const c = state.pendingChoice;
    if (!c || choiceBusy.value)
        return;
    if (!optionId && !custom.trim()) {
        toast('选一个方案，或直接写下你的想法');
        return;
    }
    choiceBusy.value = true;
    await answerChoice(c.id, optionId, custom.trim());
    choiceBusy.value = false;
}
function cancelChoice() {
    const c = state.pendingChoice;
    if (!c)
        return;
    state.pendingChoice = null;
    void answerChoice(c.id, '', '');
}
function onVisible() {
    if (document.visibilityState === 'visible') {
        tryResumeStream();
        void syncToServer(); // 回到前台同步一次，接上其它设备的改动
    }
}
function flushStore() {
    saveStore(true);
}
/* iOS 首次点击解锁音频播放 */
let audioUnlocked = false;
function unlockAudio() {
    if (audioUnlocked)
        return;
    audioUnlocked = true;
    try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx)
            return;
        const c = new Ctx();
        c.resume().catch(() => { });
        const buf = c.createBuffer(1, 1, 22050);
        const src = c.createBufferSource();
        src.buffer = buf;
        src.connect(c.destination);
        src.start(0);
        setTimeout(() => c.close().catch(() => { }), 400);
    }
    catch {
        /* ignore */
    }
}
/** 让应用高度始终等于「当前真正可见」的高度：
 *  iOS Safari 底部工具栏收起时布局视口不会跟着变，用 100% 会在底部留一条空白；
 *  键盘弹出时也需要缩短，否则输入框会被挡住。 */
let kbTimer;
let scrollTimer;
let kbWasOpen = false;
let composerRO = null;
/** iOS 在输入框聚焦时会把整个页面往上顶（把光标滚进视野），
 *  导致固定顶栏被推出屏幕、消息文字顶到状态栏底下。
 *  我们本来就把 #app 缩到可视高度了，所以这里把页面滚动强制归零即可。 */
function resetPageScroll() {
    if (window.scrollY)
        window.scrollTo(0, 0);
    const se = document.scrollingElement;
    if (se && se.scrollTop)
        se.scrollTop = 0;
}
function syncViewport() {
    const vv = window.visualViewport;
    const root = document.documentElement;
    const kbOpen = !!vv && vv.height < window.innerHeight - 100;
    // 只有键盘真正弹出时才用 visualViewport 缩短；平时交给 100dvh，
    // 避免 visualViewport 偶尔少算一截（浏览器工具栏/安全区）而永久留白。
    if (kbOpen) {
        clearTimeout(kbTimer);
        // 先挂上 transition 所在 class，并强制一次样式计算，
        // 否则同一帧内改高度不会有过渡（浏览器只算最终值，等于瞬跳）
        root.classList.add('kb-open');
        void root.offsetHeight;
        const h = Math.round(vv.height) + 'px';
        root.style.setProperty('--app-h', h);
        document.body.style.height = h;
        resetPageScroll();
        requestAnimationFrame(resetPageScroll);
    }
    else {
        // 收起时先让高度带着过渡回到 100dvh，过渡结束再撤掉 kb-open
        clearTimeout(kbTimer);
        root.style.removeProperty('--app-h');
        document.body.style.height = '';
        kbTimer = setTimeout(() => root.classList.remove('kb-open'), 260);
    }
    // 键盘动画期间 vv 会连续触发，只在新状态落定时滚一次，避免抖动；
    // 并且只有原本就贴底才滚，保持用户的阅读位置。
    if (kbOpen !== kbWasOpen) {
        kbWasOpen = kbOpen;
        clearTimeout(scrollTimer);
        scrollTimer = setTimeout(() => {
            // 键盘弹起：平滑回到最新消息（有“弹一下”的过渡）；
            // 收起：只有原本贴底才滚，避免把正在读的位置拉走
            if (kbOpen)
                scrollToBottom(true, true);
            else if (ui.stick)
                scrollToBottom(true);
        }, 240);
    }
}
onMounted(async () => {
    loadStore();
    await loadConfig();
    void syncToServer(); // 开机即同步：本地会话上云，其它设备的会话接回来
    if (!state.convs.length)
        newConv();
    nextTick(() => scrollToBottom(true));
    // 手机扫码关联：设备心跳（电脑端「手机连接」面板显示在线状态）
    startPairHeartbeat();
    // 扫码进来的一次性引导：口令已由 boot.ts 自动带入
    if (sessionStorage.getItem('aivoice.paired')) {
        sessionStorage.removeItem('aivoice.paired');
        toast('已关联电脑端：访问口令已自动填好', 4200);
    }
    // 配对链接带 #ws：直达工作区面板（绑工作区 → 下发任务）
    if (sessionStorage.getItem('aivoice.openws')) {
        sessionStorage.removeItem('aivoice.openws');
        setTimeout(() => openWsSheet(), 600);
    }
    document.addEventListener('pointerdown', unlockAudio, { once: true, capture: true });
    document.addEventListener('pointerdown', () => ensureTtsCtx(), { once: true, passive: true });
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', tryResumeStream);
    window.addEventListener('focus', tryResumeStream);
    window.addEventListener('beforeunload', flushStore);
    window.addEventListener('pagehide', flushStore);
    const vv = window.visualViewport;
    syncViewport();
    if (vv) {
        vv.addEventListener('resize', syncViewport);
        vv.addEventListener('scroll', syncViewport);
    }
    window.addEventListener('resize', syncViewport);
    window.addEventListener('orientationchange', syncViewport);
    window.addEventListener('pageshow', syncViewport);
    // 输入框高度会变（换行、清空、附件栏、键盘），底部整体会跟着上下动；
    // 只要用户本来是贴底看最新消息的，就继续保持贴底，别让刚发的消息被压住。
    const composerEl = document.getElementById('composer');
    if (composerEl && typeof ResizeObserver !== 'undefined') {
        let prevH = composerEl.offsetHeight;
        composerRO = new ResizeObserver(() => {
            const h = composerEl.offsetHeight;
            if (Math.abs(h - prevH) < 1)
                return;
            prevH = h;
            if (ui.stick)
                requestAnimationFrame(() => scrollToBottom(false));
        });
        composerRO.observe(composerEl);
    }
    void isTouch;
});
onUnmounted(() => {
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('online', tryResumeStream);
    window.removeEventListener('focus', tryResumeStream);
    window.removeEventListener('beforeunload', flushStore);
    window.removeEventListener('pagehide', flushStore);
    window.removeEventListener('resize', syncViewport);
    window.removeEventListener('orientationchange', syncViewport);
    window.removeEventListener('pageshow', syncViewport);
    composerRO?.disconnect();
    composerRO = null;
    const vv = window.visualViewport;
    if (vv) {
        vv.removeEventListener('resize', syncViewport);
        vv.removeEventListener('scroll', syncViewport);
    }
});
const __VLS_ctx = {};
let __VLS_components;
let __VLS_intrinsics;
let __VLS_directives;
void __VLS_ctx, __VLS_components, __VLS_intrinsics, __VLS_directives;
const __VLS_template = () => {
    __VLS_withDotValue(hasMessages, {});
    __VLS_withDotValue(messages, {});
    __VLS_withDotValue(state, {});
    __VLS_withDotValue(live, {});
    __VLS_withDotValue(ui, {});
    __VLS_withDotValue(tokenInput, {});
    __VLS_withDotValue(tokenError, {});
    __VLS_withDotValue(choicePicked, {});
    __VLS_withDotValue(choiceCustom, {});
    __VLS_withDotValue(choiceBusy, {});
    void {};
    /** @type {__VLS_StyleScopedClasses['token-card']} */ ;
    /** @type {__VLS_StyleScopedClasses['token-card']} */ ;
    /** @type {__VLS_StyleScopedClasses['token-card']} */ ;
    /** @type {__VLS_StyleScopedClasses['token-card']} */ ;
    /** @type {__VLS_StyleScopedClasses['token-card']} */ ;
    /** @type {__VLS_StyleScopedClasses['cf-head']} */ ;
    /** @type {__VLS_StyleScopedClasses['cf-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['cf-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['cf-row']} */ ;
    /** @type {__VLS_StyleScopedClasses['cf-btns']} */ ;
    /** @type {__VLS_StyleScopedClasses['cf-ok']} */ ;
    /** @type {__VLS_StyleScopedClasses['ch-opt']} */ ;
    /** @type {__VLS_StyleScopedClasses['ch-opt']} */ ;
    /** @type {__VLS_StyleScopedClasses['on']} */ ;
    /** @type {__VLS_StyleScopedClasses['ch-key']} */ ;
    /** @type {__VLS_StyleScopedClasses['ch-custom']} */ ;
    const __VLS_0 = TopBar;
    // @ts-ignore
    const __VLS_1 = __VLS_asFunctionalComponent1(__VLS_0, new __VLS_0({
    // @ts-ignore
    }));
    const __VLS_2 = __VLS_1({}, ...__VLS_functionalComponentArgsRest(__VLS_1));
    __VLS_asFunctionalElement1(__VLS_intrinsics.main, __VLS_intrinsics.main)({
        ...{ onScroll: (onScroll) },
        id: "scroller",
    });
    const __VLS_5 = EmptyState;
    // @ts-ignore
    const __VLS_6 = __VLS_asFunctionalComponent1(__VLS_5, new __VLS_5({
    // @ts-ignore
    }));
    const __VLS_7 = __VLS_6({}, ...__VLS_functionalComponentArgsRest(__VLS_6));
    const __VLS_10 = __VLS_asFunctionalDirective(__VLS_directives.vShow, {});
    __VLS_10(__VLS_nonNull(null), { ...__VLS_directiveBindingRestFields, value: (!hasMessages.value), }, ...__VLS_directiveHookArgsRest(__VLS_10));
    __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
        id: "messages",
    });
    const __VLS_11 = __VLS_tryAsConstant((messages.value));
    for (const [m, i] of __VLS_vFor(__VLS_nonNull(__VLS_11))) {
        const __VLS_12 = MessageRow;
        // @ts-ignore
        const __VLS_13 = __VLS_asFunctionalComponent1(__VLS_12, new __VLS_12({
            // @ts-ignore
            ...{ 'onRegenerate': {} }, ...{ 'onSwitchBranch': {} }, ...{ 'onEdit': {} }, key: (i), role: (m.role), ts: (m.ts), content: (m.content), images: (m.images), files: (m.files), sources: (m.sources), wsFiles: (m.wsFiles), error: (m.error), reasoning: (m.reasoning), usage: (m.usage), actions: (m.role === 'assistant' && !!m.content), index: (i), branchCount: (branchInfo(i)?.count || 0), branchActive: (branchInfo(i)?.active ?? -1), branchPreviews: (branchInfo(i)?.previews || []), canRegen: (m.role === 'assistant' && i === messages.value.length - 1 && !state.value.streaming),
        }));
        const __VLS_14 = __VLS_13({
            ...{ 'onRegenerate': {} },
            ...{ 'onSwitchBranch': {} },
            ...{ 'onEdit': {} },
            key: (i),
            role: (m.role),
            ts: (m.ts),
            content: (m.content),
            images: (m.images),
            files: (m.files),
            sources: (m.sources),
            wsFiles: (m.wsFiles),
            error: (m.error),
            reasoning: (m.reasoning),
            usage: (m.usage),
            actions: (m.role === 'assistant' && !!m.content),
            index: (i),
            branchCount: (branchInfo(i)?.count || 0),
            branchActive: (branchInfo(i)?.active ?? -1),
            branchPreviews: (branchInfo(i)?.previews || []),
            canRegen: (m.role === 'assistant' && i === messages.value.length - 1 && !state.value.streaming),
        }, ...__VLS_functionalComponentArgsRest(__VLS_13));
        let __VLS_17;
        const __VLS_18 = {
            /** @type {typeof __VLS_17.regenerate} */
            onRegenerate: (regenerate),
        };
        void __VLS_18;
        const __VLS_19 = {
            /** @type {typeof __VLS_17.switchBranch} */
            onSwitchBranch: (...[$event]) => {
                void $event;
                return (switchBranch(i - 1, $event));
                // @ts-ignore
                [hasMessages, messages, messages, state,];
            },
        };
        void __VLS_19;
        const __VLS_20 = {
            /** @type {typeof __VLS_17.edit} */
            onEdit: (onEdit),
        };
        void __VLS_20;
        var __VLS_15;
        var __VLS_16;
        // @ts-ignore
        [];
    }
    if (live.value.active) {
        const __VLS_21 = MessageRow;
        // @ts-ignore
        const __VLS_22 = __VLS_asFunctionalComponent1(__VLS_21, new __VLS_21({
            // @ts-ignore
            role: "assistant", content: (live.value.text), sources: (live.value.sources), error: (live.value.error), reasoning: (live.value.reasoning), note: (live.value.note), thinking: (live.value.thinking), usage: (live.value.streaming ? null : live.value.usage), streaming: (live.value.streaming),
        }));
        const __VLS_23 = __VLS_22({
            role: "assistant",
            content: (live.value.text),
            sources: (live.value.sources),
            error: (live.value.error),
            reasoning: (live.value.reasoning),
            note: (live.value.note),
            thinking: (live.value.thinking),
            usage: (live.value.streaming ? null : live.value.usage),
            streaming: (live.value.streaming),
        }, ...__VLS_functionalComponentArgsRest(__VLS_22));
    }
    const __VLS_26 = Composer;
    // @ts-ignore
    const __VLS_27 = __VLS_asFunctionalComponent1(__VLS_26, new __VLS_26({
    // @ts-ignore
    }));
    const __VLS_28 = __VLS_27({}, ...__VLS_functionalComponentArgsRest(__VLS_27));
    const __VLS_31 = QaRail;
    // @ts-ignore
    const __VLS_32 = __VLS_asFunctionalComponent1(__VLS_31, new __VLS_31({
    // @ts-ignore
    }));
    const __VLS_33 = __VLS_32({}, ...__VLS_functionalComponentArgsRest(__VLS_32));
    __VLS_asFunctionalElement1(__VLS_intrinsics.div)({
        ...{ onClick: (__VLS_unwrap(closeAll, {})) },
        id: "scrim",
        ...{ class: ({ show: ui.value.scrim }) },
    });
    /** @type {__VLS_StyleScopedClasses['show']} */ ;
    if (ui.value.tokenPrompt) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "token-gate" },
        });
        /** @type {__VLS_StyleScopedClasses['token-gate']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "token-card" },
        });
        /** @type {__VLS_StyleScopedClasses['token-card']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.h3, __VLS_intrinsics.h3)({});
        __VLS_asFunctionalElement1(__VLS_intrinsics.p, __VLS_intrinsics.p)({});
        __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
            ...{ onKeydown: (submitToken) },
            value: (tokenInput.value),
            type: "text",
            placeholder: "访问口令",
            autocapitalize: "off",
            autocorrect: "off",
            spellcheck: "false",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (submitToken) },
            disabled: (!tokenInput.value.trim()),
        });
        if (tokenError.value) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "token-err" },
            });
            /** @type {__VLS_StyleScopedClasses['token-err']} */ ;
            (tokenError.value);
        }
    }
    const __VLS_36 = AppDrawer;
    // @ts-ignore
    const __VLS_37 = __VLS_asFunctionalComponent1(__VLS_36, new __VLS_36({
    // @ts-ignore
    }));
    const __VLS_38 = __VLS_37({}, ...__VLS_functionalComponentArgsRest(__VLS_37));
    const __VLS_41 = SettingsSheet;
    // @ts-ignore
    const __VLS_42 = __VLS_asFunctionalComponent1(__VLS_41, new __VLS_41({
    // @ts-ignore
    }));
    const __VLS_43 = __VLS_42({}, ...__VLS_functionalComponentArgsRest(__VLS_42));
    const __VLS_46 = ModelSheet;
    // @ts-ignore
    const __VLS_47 = __VLS_asFunctionalComponent1(__VLS_46, new __VLS_46({
    // @ts-ignore
    }));
    const __VLS_48 = __VLS_47({}, ...__VLS_functionalComponentArgsRest(__VLS_47));
    const __VLS_51 = ToolSheet;
    // @ts-ignore
    const __VLS_52 = __VLS_asFunctionalComponent1(__VLS_51, new __VLS_51({
    // @ts-ignore
    }));
    const __VLS_53 = __VLS_52({}, ...__VLS_functionalComponentArgsRest(__VLS_52));
    const __VLS_56 = KbSheet;
    // @ts-ignore
    const __VLS_57 = __VLS_asFunctionalComponent1(__VLS_56, new __VLS_56({
    // @ts-ignore
    }));
    const __VLS_58 = __VLS_57({}, ...__VLS_functionalComponentArgsRest(__VLS_57));
    const __VLS_61 = FsSheet;
    // @ts-ignore
    const __VLS_62 = __VLS_asFunctionalComponent1(__VLS_61, new __VLS_61({
    // @ts-ignore
    }));
    const __VLS_63 = __VLS_62({}, ...__VLS_functionalComponentArgsRest(__VLS_62));
    const __VLS_66 = WsSheet;
    // @ts-ignore
    const __VLS_67 = __VLS_asFunctionalComponent1(__VLS_66, new __VLS_66({
    // @ts-ignore
    }));
    const __VLS_68 = __VLS_67({}, ...__VLS_functionalComponentArgsRest(__VLS_67));
    const __VLS_71 = PairSheet;
    // @ts-ignore
    const __VLS_72 = __VLS_asFunctionalComponent1(__VLS_71, new __VLS_71({
    // @ts-ignore
    }));
    const __VLS_73 = __VLS_72({}, ...__VLS_functionalComponentArgsRest(__VLS_72));
    const __VLS_76 = PairJoin;
    // @ts-ignore
    const __VLS_77 = __VLS_asFunctionalComponent1(__VLS_76, new __VLS_76({
    // @ts-ignore
    }));
    const __VLS_78 = __VLS_77({}, ...__VLS_functionalComponentArgsRest(__VLS_77));
    const __VLS_81 = CodeViewer;
    // @ts-ignore
    const __VLS_82 = __VLS_asFunctionalComponent1(__VLS_81, new __VLS_81({
    // @ts-ignore
    }));
    const __VLS_83 = __VLS_82({}, ...__VLS_functionalComponentArgsRest(__VLS_82));
    const __VLS_86 = VoiceOverlay;
    // @ts-ignore
    const __VLS_87 = __VLS_asFunctionalComponent1(__VLS_86, new __VLS_86({
    // @ts-ignore
    }));
    const __VLS_88 = __VLS_87({}, ...__VLS_functionalComponentArgsRest(__VLS_87));
    const __VLS_91 = EditSheet;
    // @ts-ignore
    const __VLS_92 = __VLS_asFunctionalComponent1(__VLS_91, new __VLS_91({
    // @ts-ignore
    }));
    const __VLS_93 = __VLS_92({}, ...__VLS_functionalComponentArgsRest(__VLS_92));
    const __VLS_96 = ToastHost;
    // @ts-ignore
    const __VLS_97 = __VLS_asFunctionalComponent1(__VLS_96, new __VLS_96({
    // @ts-ignore
    }));
    const __VLS_98 = __VLS_97({}, ...__VLS_functionalComponentArgsRest(__VLS_97));
    if (state.value.pendingConfirm) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "confirm-wrap" },
        });
        /** @type {__VLS_StyleScopedClasses['confirm-wrap']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "confirm-card" },
        });
        /** @type {__VLS_StyleScopedClasses['confirm-card']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "cf-head" },
        });
        /** @type {__VLS_StyleScopedClasses['cf-head']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
            width: "18",
            height: "18",
            viewBox: "0 0 24 24",
            fill: "none",
            stroke: "currentColor",
            'stroke-width': "1.9",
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
            d: "M12 18v-6M9.5 14.5L12 12l2.5 2.5",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
        (state.value.pendingConfirm.cmd ? 'AI 请求执行命令' : 'AI 请求写入文件');
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "cf-row" },
        });
        /** @type {__VLS_StyleScopedClasses['cf-row']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
        __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({});
        (state.value.pendingConfirm.ws);
        if (state.value.pendingConfirm.cmd) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "cf-row" },
            });
            /** @type {__VLS_StyleScopedClasses['cf-row']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({
                ...{ class: "cf-path" },
            });
            /** @type {__VLS_StyleScopedClasses['cf-path']} */ ;
            (state.value.pendingConfirm.cmd);
            const __VLS_101 = CodeBlock;
            // @ts-ignore
            const __VLS_102 = __VLS_asFunctionalComponent1(__VLS_101, new __VLS_101({
                // @ts-ignore
                text: (state.value.pendingConfirm.preview), path: "命令", maxH: (200),
            }));
            const __VLS_103 = __VLS_102({
                text: (state.value.pendingConfirm.preview),
                path: "命令",
                maxH: (200),
            }, ...__VLS_functionalComponentArgsRest(__VLS_102));
            __VLS_asFunctionalElement1(__VLS_intrinsics.p, __VLS_intrinsics.p)({
                ...{ class: "cf-hint" },
            });
            /** @type {__VLS_StyleScopedClasses['cf-hint']} */ ;
        }
        else {
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "cf-row" },
            });
            /** @type {__VLS_StyleScopedClasses['cf-row']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({
                ...{ class: "cf-path" },
            });
            /** @type {__VLS_StyleScopedClasses['cf-path']} */ ;
            (state.value.pendingConfirm.path);
            __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
                ...{ class: "cf-row" },
            });
            /** @type {__VLS_StyleScopedClasses['cf-row']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({});
            __VLS_asFunctionalElement1(__VLS_intrinsics.i, __VLS_intrinsics.i)({});
            (state.value.pendingConfirm.exists ? `覆盖已有文件（原 ${state.value.pendingConfirm.old_size} 字节）` : '新建文件');
            (state.value.pendingConfirm.chars);
            const __VLS_106 = CodeBlock;
            // @ts-ignore
            const __VLS_107 = __VLS_asFunctionalComponent1(__VLS_106, new __VLS_106({
                // @ts-ignore
                text: (state.value.pendingConfirm.preview), path: (state.value.pendingConfirm.path), maxH: (200),
            }));
            const __VLS_108 = __VLS_107({
                text: (state.value.pendingConfirm.preview),
                path: (state.value.pendingConfirm.path),
                maxH: (200),
            }, ...__VLS_functionalComponentArgsRest(__VLS_107));
            __VLS_asFunctionalElement1(__VLS_intrinsics.p, __VLS_intrinsics.p)({
                ...{ class: "cf-hint" },
            });
            /** @type {__VLS_StyleScopedClasses['cf-hint']} */ ;
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "cf-btns" },
        });
        /** @type {__VLS_StyleScopedClasses['cf-btns']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (denyConfirm) },
            ...{ class: "cf-deny" },
        });
        /** @type {__VLS_StyleScopedClasses['cf-deny']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (approveConfirm) },
            ...{ class: "cf-ok" },
        });
        /** @type {__VLS_StyleScopedClasses['cf-ok']} */ ;
        (state.value.pendingConfirm.cmd ? '批准执行' : '批准写入');
    }
    if (state.value.pendingChoice) {
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "confirm-wrap" },
        });
        /** @type {__VLS_StyleScopedClasses['confirm-wrap']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "confirm-card choice-card" },
        });
        /** @type {__VLS_StyleScopedClasses['confirm-card']} */ ;
        /** @type {__VLS_StyleScopedClasses['choice-card']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "cf-head" },
        });
        /** @type {__VLS_StyleScopedClasses['cf-head']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.svg, __VLS_intrinsics.svg)({
            width: "18",
            height: "18",
            viewBox: "0 0 24 24",
            fill: "none",
            stroke: "currentColor",
            'stroke-width': "1.9",
            'stroke-linecap': "round",
            'stroke-linejoin': "round",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.circle)({
            cx: "6",
            cy: "5",
            r: "2",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.circle)({
            cx: "18",
            cy: "12",
            r: "2",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.circle)({
            cx: "6",
            cy: "19",
            r: "2",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.path)({
            d: "M8 5h4a4 4 0 0 1 4 4v1M8 19h4a4 4 0 0 0 4-4v-1",
        });
        __VLS_asFunctionalElement1(__VLS_intrinsics.b, __VLS_intrinsics.b)({});
        (state.value.pendingChoice.question);
        if (state.value.pendingChoice.context) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.p, __VLS_intrinsics.p)({
                ...{ class: "ch-ctx" },
            });
            /** @type {__VLS_StyleScopedClasses['ch-ctx']} */ ;
            (state.value.pendingChoice.context);
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "ch-options" },
        });
        /** @type {__VLS_StyleScopedClasses['ch-options']} */ ;
        const __VLS_111 = __VLS_tryAsConstant((state.value.pendingChoice.options));
        for (const [o, i] of __VLS_vFor(__VLS_nonNull(__VLS_111))) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
                ...{ onClick: (...[$event]) => {
                        void $event;
                        __VLS_withDotValue(state, {});
                        if (!(state.value.pendingChoice))
                            throw 0;
                        return (choicePicked.value = o.id);
                        // @ts-ignore
                        [state, state, state, state, state, state, state, state, state, state, state, state, state, state, state, state, state, state, live, live, live, live, live, live, live, live, live, live, closeAll, ui, ui, tokenInput, tokenInput, tokenError, tokenError, choicePicked,];
                    } },
                key: (o.id),
                ...{ class: "ch-opt" },
                ...{ class: ({ on: choicePicked.value === o.id }) },
            });
            /** @type {__VLS_StyleScopedClasses['ch-opt']} */ ;
            /** @type {__VLS_StyleScopedClasses['on']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "ch-key" },
            });
            /** @type {__VLS_StyleScopedClasses['ch-key']} */ ;
            (i + 1);
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "ch-body" },
            });
            /** @type {__VLS_StyleScopedClasses['ch-body']} */ ;
            __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                ...{ class: "ch-title" },
            });
            /** @type {__VLS_StyleScopedClasses['ch-title']} */ ;
            (o.title);
            if (o.recommended) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.em, __VLS_intrinsics.em)({
                    ...{ class: "ch-rec" },
                });
                /** @type {__VLS_StyleScopedClasses['ch-rec']} */ ;
            }
            if (o.detail) {
                __VLS_asFunctionalElement1(__VLS_intrinsics.span, __VLS_intrinsics.span)({
                    ...{ class: "ch-detail" },
                });
                /** @type {__VLS_StyleScopedClasses['ch-detail']} */ ;
                (o.detail);
            }
            // @ts-ignore
            [choicePicked,];
        }
        if (state.value.pendingChoice.allow_custom !== false) {
            __VLS_asFunctionalElement1(__VLS_intrinsics.input)({
                ...{ class: "ch-custom" },
                placeholder: "都不合适？写下你的想法…",
            });
            (choiceCustom.value);
            /** @type {__VLS_StyleScopedClasses['ch-custom']} */ ;
        }
        __VLS_asFunctionalElement1(__VLS_intrinsics.div, __VLS_intrinsics.div)({
            ...{ class: "cf-btns" },
        });
        /** @type {__VLS_StyleScopedClasses['cf-btns']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (cancelChoice) },
            ...{ class: "cf-deny" },
        });
        /** @type {__VLS_StyleScopedClasses['cf-deny']} */ ;
        __VLS_asFunctionalElement1(__VLS_intrinsics.button, __VLS_intrinsics.button)({
            ...{ onClick: (...[$event]) => {
                    void $event;
                    __VLS_withDotValue(state, {});
                    if (!(state.value.pendingChoice))
                        throw 0;
                    return (choiceCustom.value.trim() ? submitChoice('', choiceCustom.value) : submitChoice());
                    // @ts-ignore
                    [state, choiceCustom, choiceCustom, choiceCustom,];
                } },
            ...{ class: "cf-ok" },
            disabled: (choiceBusy.value || (!choicePicked.value && !choiceCustom.value.trim())),
        });
        /** @type {__VLS_StyleScopedClasses['cf-ok']} */ ;
        (choiceBusy.value ? '已发送' : '继续');
    }
    // @ts-ignore
    [choicePicked, choiceCustom, choiceBusy, choiceBusy,];
    return {};
};
void [__VLS_template];
const __VLS_export = (await import('vue')).defineComponent({});
export default {};
