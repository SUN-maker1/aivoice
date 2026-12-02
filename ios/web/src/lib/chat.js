import { nextTick } from 'vue';
import { state, live, ui, toast, saveStore, activeConv, newConv, hooks, reduceMotion, } from './state';
import { mdToHtml } from './md';
import { enqueueServerAudio, enqueueSpeechChunk, stopSpeaking, waitTtsIdle } from './tts';
import { openSettings, apiHeaders, withToken } from './api';
import { shrinkDataUrl } from './images';
import { activeModelMeta, modelMeta } from './models';
export function splitSentences(buf, force) {
    const parts = [];
    let rest = buf;
    const re = /[^。！？!?\n]*[。！？!?\n]+/g;
    let m;
    while ((m = re.exec(rest)) !== null)
        parts.push(m[0]);
    const consumed = parts.join('').length;
    rest = rest.slice(consumed);
    // 第一段不必等句号：攒够一段就先在逗号处断开，让 TTS 早点出声
    if (!parts.length && rest.length >= 16) {
        const cut = Math.max(rest.lastIndexOf('，', 16), rest.lastIndexOf('、', 16), rest.lastIndexOf(',', 16));
        if (cut >= 6) {
            parts.push(rest.slice(0, cut + 1));
            rest = rest.slice(cut + 1);
        }
    }
    if (force && rest.trim()) {
        parts.push(rest);
        rest = '';
    }
    return { parts, rest };
}
let scrollRaf = null;
export function scrollToBottom(force, smooth = false) {
    const sc = document.querySelector('#scroller');
    if (!sc)
        return;
    if (!force && !ui.stick)
        return;
    if (force)
        ui.stick = true;
    ui.jumpLatest = !ui.stick;
    if (scrollRaf !== null)
        return;
    const animated = smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    scrollRaf = requestAnimationFrame(() => {
        scrollRaf = null;
        sc.scrollTo({ top: sc.scrollHeight, behavior: animated ? 'smooth' : 'auto' });
    });
}
export function updateJumpLatest() {
    const conv = activeConv();
    ui.jumpLatest = !ui.stick && !!(conv && conv.messages.length);
}
/** 编辑一条已发送的用户消息并重新生成（对齐 ChatGPT 的 Edit Message），旧回答存为分支 */
export function editAndResend(index, content, images) {
    const conv = activeConv();
    if (!conv || state.streaming)
        return;
    const target = conv.messages[index];
    if (!target || target.role !== 'user')
        return;
    // 旧回答存为该消息的分支（可随时切换回来）
    if (index + 1 < conv.messages.length && conv.messages[index + 1].role === 'assistant') {
        const old = conv.messages[index + 1];
        if (!target.branches)
            target.branches = [];
        if (!target.branches.includes(old))
            target.branches.push(old);
        target.activeBranch = target.branches.indexOf(old);
    }
    conv.messages.splice(index); // 丢弃这条及之后所有消息
    target.content = content;
    if (images)
        target.images = images.length ? images : undefined;
    conv.messages.push(target);
    saveStore();
    // resume 模式不会重复插入用户消息，直接按当前历史重新生成
    sendMessage('', { resume: true });
}
/** 生图直通：不走对话模型，直接调 /api/images，图片落在助手消息里 */
async function sendImageGen(conv, prompt, model) {
    const um = { role: 'user', content: prompt, ts: Date.now() };
    conv.messages.push(um);
    if (conv.title === '新对话') {
        conv.title = prompt.slice(0, 18) + (prompt.length > 18 ? '…' : '');
    }
    conv.ts = Date.now();
    saveStore();
    nextTick(() => scrollToBottom(true));
    live.active = true;
    live.text = '';
    live.note = '正在生成图片…';
    live.thinking = true;
    live.streaming = false;
    live.error = '';
    state.streaming = true;
    let images = null;
    let error = '';
    try {
        const res = await fetch(withToken('/api/images'), {
            method: 'POST',
            headers: apiHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ prompt, model: model || undefined }),
        });
        const j = await res.json().catch(() => null);
        if (j?.ok && Array.isArray(j.images) && j.images.length) {
            const shrunk = [];
            for (const u of j.images) {
                try {
                    shrunk.push(await shrinkDataUrl(u, 1024, 0.85));
                }
                catch {
                    shrunk.push(u);
                }
            }
            images = shrunk;
        }
        else {
            error = j?.error || '生图失败';
        }
    }
    catch (e) {
        error = e?.message || String(e);
    }
    if (images) {
        conv.messages.push({ role: 'assistant', content: '', ts: Date.now(), images });
        if (ui.voiceOpen) {
            ui.voiceDim = false;
            ui.voiceText = '图片画好了';
        }
    }
    else {
        conv.messages.push({ role: 'assistant', content: '', error, ts: Date.now() });
    }
    live.active = false;
    live.note = '';
    live.thinking = false;
    state.streaming = false;
    conv.ts = Date.now();
    saveStore(true);
    nextTick(() => scrollToBottom(false));
}
export async function sendMessage(text, opts = {}) {
    const content = (text || '').trim();
    const images = (opts.images || []).slice();
    const files = (opts.files || []).slice();
    const resuming = !!opts.resume;
    if (!resuming && ((!content && !images.length && !files.length) || state.streaming))
        return;
    if (resuming && state.streaming)
        return;
    if (!state.cfg.has_key && !state.cfg.api_key) {
        openSettings(true);
        toast('请先配置模型接口');
        return;
    }
    let conv = activeConv();
    if (!conv)
        conv = newConv();
    stopSpeaking();
    const wantServerTts = !!(ui.voiceOpen && state.speakOn && state.cfg.tts_model);
    const usedModel = state.nextModel;
    state.nextModel = null; // 临时模型只用于这一条
    // 生图直通：下一条消息直接走 /api/images，不走对话模型
    if (state.imageGen && !resuming && content) {
        state.imageGen = false;
        await sendImageGen(conv, content, usedModel?.model || '');
        return;
    }
    if (resuming) {
        while (conv.messages.length &&
            conv.messages[conv.messages.length - 1].role === 'assistant' &&
            !conv.messages[conv.messages.length - 1].content) {
            conv.messages.pop();
        }
    }
    else {
        const um = { role: 'user', content, ts: Date.now() };
        if (images.length)
            um.images = images;
        if (files.length)
            um.files = files;
        conv.messages.push(um);
        if (conv.title === '新对话') {
            const t = content || '图片';
            conv.title = t.slice(0, 18) + (t.length > 18 ? '…' : '');
        }
    }
    saveStore();
    ui.stick = true;
    // 用户消息刚插进列表就先贴一次底：等首字往往要 1s+，这段时间里
    // 输入框（尤其键盘弹起时）会把刚发的消息挡住半截。
    nextTick(() => scrollToBottom(true));
    live.active = true;
    live.text = '';
    live.reasoning = '';
    live.sources = null;
    live.usage = null;
    live.error = '';
    live.note = '';
    live.thinking = true;
    live.streaming = true;
    state.streaming = true;
    if (ui.voiceOpen)
        ui.phase = 'thinking';
    const ctrl = new AbortController();
    state.abort = ctrl;
    let full = '';
    let shown = '';
    let reasoningFull = '';
    let speakBuf = '';
    let errored = null;
    let sources = null;
    let toolImages = null;
    let wsFiles = null;
    let usageInfo = null;
    let raf = null;
    let lastFrame = 0;
    let revealCredit = 0;
    let speed = 240;
    let drainResolve = null;
    const reveal = (piece) => {
        if (!piece)
            return;
        shown += piece;
        live.text = shown;
        live.thinking = false;
        live.note = '';
        if (ui.voiceOpen && !(state.speakOn && state.cfg.tts_model)) {
            ui.voiceDim = false;
            ui.voiceText = shown.length > 180 ? '…' + shown.slice(-180) : shown;
        }
        const { parts, rest } = splitSentences(speakBuf + piece, false);
        speakBuf = rest;
        if (parts.length) {
            const batch = parts.join('').replace(/\n+/g, ' ').trim();
            if (batch && state.speakOn && ui.voiceOpen && !wantServerTts)
                enqueueSpeechChunk(batch);
        }
        scrollToBottom(false);
    };
    const paint = () => {
        if (raf !== null)
            return;
        raf = requestAnimationFrame(step);
    };
    const step = (now) => {
        raf = null;
        const frameMs = 1000 / 60;
        if (lastFrame && now - lastFrame < frameMs - 1) {
            paint();
            return;
        }
        const dt = lastFrame ? Math.min(now - lastFrame, 80) : frameMs;
        lastFrame = now;
        if (document.hidden || reduceMotion) {
            revealCredit = 0;
            reveal(full.slice(shown.length));
        }
        else if (shown.length < full.length) {
            const pending = full.length - shown.length;
            // 关键在「步子要小」：每帧最多吐 24 字，60fps 下约 1440 字/秒，
            // 已经快过绝大多数模型；一次吐一大块（之前 160 字/帧）看着就是一顿一顿的。
            const target = Math.min(1500, 240 + pending * 6);
            speed += (target - speed) * Math.min(1, dt / 140); // 速度平滑过渡，避免忽快忽慢
            revealCredit = Math.min(revealCredit + (speed * dt) / 1000, 24);
            const count = Math.min(24, Math.floor(revealCredit));
            if (count > 0) {
                revealCredit -= count;
                let end = shown.length;
                let taken = 0;
                while (end < full.length && taken < count) {
                    end += full.codePointAt(end) > 0xffff ? 2 : 1;
                    taken++;
                }
                reveal(full.slice(shown.length, end));
            }
        }
        if (shown.length < full.length)
            paint();
        else if (drainResolve) {
            const done = drainResolve;
            drainResolve = null;
            done();
        }
    };
    /** 网络收完后把剩下的一小截顺滑吐完再结束，避免最后「啪」地跳一大段 */
    const drainText = () => {
        if (shown.length >= full.length)
            return Promise.resolve();
        if (document.hidden || reduceMotion) {
            reveal(full.slice(shown.length));
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            drainResolve = resolve;
            // 兜底：切后台时 rAF 会停，不能一直挂着
            setTimeout(() => {
                if (!drainResolve)
                    return;
                reveal(full.slice(shown.length));
                const done = drainResolve;
                drainResolve = null;
                done();
            }, 3000);
            paint();
        });
    };
    try {
        const payload = {
            search: state.searchMode,
            voice: !!ui.voiceOpen,
            tts: wantServerTts,
            tools: state.toolsMode,
            conv_id: conv.id,
            // 绑定了工作区的对话：把 ws_id 带给服务端，AI 才有工作区文件工具（读目录/读文件/写文件）
            ws_id: conv.ws || undefined,
            voice_len: state.voiceLen,
            model: usedModel?.model || undefined,
            thinking: usedModel
                ? modelMeta(usedModel.provider, usedModel.model).thinking
                : activeModelMeta().thinking,
            messages: conv.messages
                .filter((m) => !m.error && (m.role === 'user' || m.role === 'assistant'))
                .map((m) => {
                let text = m.content || '';
                if (m.files?.length) {
                    text += m.files
                        .map((f) => `\n\n【附件文件：${f.name}${f.truncated ? '（内容超长已截断）' : ''}】\n${f.text}`)
                        .join('');
                }
                if (m.images && m.images.length) {
                    return {
                        role: m.role,
                        content: [
                            { type: 'text', text: text || '看看这张图' },
                            ...m.images.map((u) => ({ type: 'image_url', image_url: { url: u } })),
                        ],
                    };
                }
                return { role: m.role, content: text };
            }),
        };
        // 续传走 GET，正常发送走 POST（建任务 + 收流合在一个请求里，少一次往返）
        if (opts.taskId)
            state.activeTask = opts.taskId;
        const res = opts.taskId
            ? await fetch(withToken(`/api/chat/stream/${opts.taskId}?from=0`), { signal: ctrl.signal })
            : await fetch(withToken('/api/chat/start'), {
                method: 'POST',
                headers: apiHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify(payload),
                signal: ctrl.signal,
            });
        if (!res.ok || !res.body) {
            let msg = '请求失败';
            try {
                const j = await res.json();
                msg = j.error || msg;
            }
            catch {
                /* ignore */
            }
            throw new Error(msg);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let finished = false;
        while (!finished) {
            const { value, done } = await reader.read();
            if (done)
                break;
            buffer += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buffer.indexOf('\n\n')) >= 0) {
                const chunk = buffer.slice(0, idx);
                buffer = buffer.slice(idx + 2);
                for (const line of chunk.split('\n')) {
                    if (!line.startsWith('data:'))
                        continue;
                    const data = line.slice(5).trim();
                    if (!data)
                        continue;
                    if (data === '[DONE]') {
                        finished = true;
                        break;
                    }
                    let obj;
                    try {
                        obj = JSON.parse(data);
                    }
                    catch {
                        continue;
                    }
                    if (obj.error) {
                        errored = obj.error + (obj.detail ? '\n' + obj.detail : '');
                        finished = true;
                        break;
                    }
                    if (obj.task_id) {
                        // 首个事件就带 task_id：断线后可以凭它续传
                        state.activeTask = obj.task_id;
                        continue;
                    }
                    if (obj.done) {
                        finished = true;
                        break;
                    }
                    if (obj.reasoning) {
                        reasoningFull += obj.reasoning;
                        live.reasoning = reasoningFull;
                        live.thinking = false;
                        if (!full)
                            live.note = '正在思考…';
                        scrollToBottom(false);
                        continue;
                    }
                    if (obj.status === 'searching') {
                        live.thinking = false;
                        live.note = `正在联网搜索：${(obj.query || '').slice(0, 40)}`;
                        scrollToBottom(false);
                        continue;
                    }
                    if (obj.status === 'failover') {
                        live.thinking = false;
                        live.note = `主模型无响应，已切换到 ${obj.model || '备用模型'}`;
                        scrollToBottom(false);
                        continue;
                    }
                    if (obj.status === 'reasoning') {
                        live.thinking = false;
                        live.note = '正在组织答案…';
                        scrollToBottom(false);
                        continue;
                    }
                    if (obj.status === 'search_empty' || obj.status === 'search_failed')
                        continue;
                    // AI 给出多个方案让用户拍板：弹选择卡，服务端挂起等应答
                    if (obj.choice && typeof obj.choice === 'object') {
                        state.pendingChoice = obj.choice;
                        live.thinking = false;
                        live.note = '等你选一个方案，电脑端再继续做…';
                        scrollToBottom(false);
                        continue;
                    }
                    // AI 请求写工作区文件：弹确认卡等用户批准，服务端挂起等待应答（最长 300s）
                    if (obj.confirm && typeof obj.confirm === 'object') {
                        state.pendingConfirm = obj.confirm;
                        live.thinking = false;
                        live.note = 'AI 想写入文件，等你批准…';
                        scrollToBottom(false);
                        continue;
                    }
                    // 回答结束时服务端下发的用量与估算费用，挂在回答下方
                    if (obj.usage && typeof obj.usage === 'object') {
                        usageInfo = obj.usage;
                        live.usage = usageInfo;
                        continue;
                    }
                    if (Array.isArray(obj.sources) && obj.sources.length) {
                        sources = obj.sources;
                        live.sources = sources;
                        if (!shown) {
                            live.thinking = false;
                            live.note = '正在阅读资料，马上回答…';
                        }
                        scrollToBottom(false);
                        continue;
                    }
                    // 工具调用：模型自己决定联网/生图，服务端执行后把结果回投
                    if (obj.tool) {
                        const t = obj.tool;
                        live.thinking = false;
                        if (t.status === 'running') {
                            live.note =
                                t.label
                                    ? `正在调用 ${t.label}…`
                                    : t.name === 'generate_image'
                                        ? '正在生成图片…'
                                        : t.name === 'web_search'
                                            ? `正在联网搜索：${String(t.detail || '').slice(0, 40)}`
                                            : t.name === 'read_url'
                                                ? '正在读取网页…'
                                                : t.name === 'manage_reminders'
                                                    ? '正在处理提醒…'
                                                    : `正在调用 ${t.name}…`;
                        }
                        else {
                            if (t.name === 'generate_image' && Array.isArray(t.images) && t.images.length) {
                                toolImages = t.images;
                            }
                            // 工作区文件工具：记下读/写过的文件，回答结束后展示成可点条目（点开进代码阅读器）
                            if (t.label && t.label.startsWith('工作区 › ')) {
                                const m = /^(写入|读取)\s+(.+)$/.exec(t.label.slice('工作区 › '.length));
                                if (m && m[2]) {
                                    if (!wsFiles)
                                        wsFiles = [];
                                    const ex = wsFiles.find((f) => f.path === m[2]);
                                    if (ex)
                                        ex.written = ex.written || m[1] === '写入';
                                    else
                                        wsFiles.push({ path: m[2], written: m[1] === '写入' });
                                }
                            }
                            if (Array.isArray(t.sources) && t.sources.length) {
                                sources = t.sources;
                                live.sources = sources;
                            }
                            live.note = t.summary || '';
                        }
                        scrollToBottom(false);
                        continue;
                    }
                    // 服务端下发的语音：边生成边播，按句序号排队
                    if (obj.audio) {
                        if (wantServerTts)
                            enqueueServerAudio(obj.audio);
                        continue;
                    }
                    const piece = obj.delta || '';
                    if (!piece)
                        continue;
                    full += piece;
                    paint();
                }
            }
        }
        await drainText();
        const tail = (speakBuf || '').replace(/\n+/g, ' ').trim();
        if (tail && state.speakOn && ui.voiceOpen && !wantServerTts)
            enqueueSpeechChunk(tail);
        live.text = full;
        live.thinking = false;
        live.note = '';
        if (full.trim()) {
            const am = { role: 'assistant', content: full, ts: Date.now() };
            if (sources)
                am.sources = sources;
            if (toolImages && toolImages.length)
                am.images = toolImages;
            if (wsFiles && wsFiles.length)
                am.wsFiles = wsFiles;
            if (reasoningFull.trim())
                am.reasoning = reasoningFull;
            if (usageInfo)
                am.usage = usageInfo;
            conv.messages.push(am);
            registerBranch(conv, am);
        }
        if (errored) {
            conv.messages.push({ role: 'assistant', content: '', error: errored, ts: Date.now() });
        }
        state.activeTask = null;
    }
    catch (err) {
        const netBroken = /load failed|failed to fetch|network|networkerror/i.test(err?.message || '') || err?.name === 'TypeError';
        if (netBroken) {
            // 切后台/断网：服务端仍在生成，记住 taskId，回前台直接补发
            state.resumeTask = { convId: conv.id, taskId: state.activeTask || '' };
            live.note = '连接中断，正在后台继续生成，回到前台会自动接上…';
            live.thinking = false;
            errored = null;
        }
        else if (err?.name === 'AbortError') {
            if (full.trim()) {
                const am = { role: 'assistant', content: full, ts: Date.now() };
                if (sources)
                    am.sources = sources;
                if (toolImages && toolImages.length)
                    am.images = toolImages;
                if (wsFiles && wsFiles.length)
                    am.wsFiles = wsFiles;
                if (reasoningFull.trim())
                    am.reasoning = reasoningFull;
                conv.messages.push(am);
                registerBranch(conv, am);
            }
            live.text = full;
            live.note = '';
        }
        else {
            const msg = err?.message || String(err);
            live.text = full;
            live.note = '';
            live.error = msg;
            conv.messages.push({ role: 'assistant', content: full, error: msg, sources: sources || undefined, wsFiles: wsFiles || undefined, ts: Date.now() });
        }
    }
    finally {
        if (raf !== null)
            cancelAnimationFrame(raf);
        drainResolve = null;
        state.streaming = false;
        state.abort = null;
        conv.ts = Date.now();
        saveStore(true);
        nextTick(() => scrollToBottom(false));
        if (ui.voiceOpen) {
            await waitTtsIdle();
            if (ui.voiceOpen && state.handsFree && !errored) {
                // 先退回 idle 给个缓冲，别在音频刚结束的瞬间就跳回“正在听”
                ui.phase = 'idle';
                ui.voiceDim = true;
                ui.voiceText = '';
                setTimeout(() => {
                    if (ui.voiceOpen && !state.streaming && !ui.recording)
                        hooks.startVoiceTurn();
                }, 1200);
            }
            else if (ui.voiceOpen) {
                ui.phase = 'idle';
            }
        }
        live.active = false;
        live.streaming = false;
        opts.then?.();
    }
}
export function renderMarkdown(text) {
    return mdToHtml(text);
}
/** 重新生成/编辑重发后的分支登记：新回答挂到前一条用户消息的 branches 上 */
function registerBranch(conv, am) {
    const pi = conv.messages.length - 2;
    if (pi < 0 || conv.messages[pi].role !== 'user')
        return;
    const um = conv.messages[pi];
    if (!um.branches)
        return; // 只有重新生成/编辑场景才分支
    if (um.branches.includes(am))
        return;
    um.branches.push(am);
    um.activeBranch = um.branches.length - 1;
}
