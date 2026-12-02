import { state, ui, toast } from './state';
import { apiHeaders } from './api';
const tts = {
    queue: [],
    playing: false,
    audio: null,
    source: null,
    ctx: null,
    warned: false,
    resolveCurrent: null,
    token: 0,
    lastError: null,
};
/** iOS 上 new Audio() 在非用户手势上下文里会被拒绝，统一走 Web Audio */
export function ensureTtsCtx() {
    try {
        if (!tts.ctx) {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            tts.ctx = new Ctx();
        }
        if (tts.ctx.state === 'suspended')
            tts.ctx.resume().catch(() => { });
        return tts.ctx;
    }
    catch {
        return null;
    }
}
export function playBlob(blob) {
    const ctx = ensureTtsCtx();
    if (!ctx)
        return Promise.resolve(false);
    return blob
        .arrayBuffer()
        .then((ab) => ctx.decodeAudioData(ab))
        .then((buf) => new Promise((resolve) => {
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        tts.source = src;
        let done = false;
        const finish = (ok) => {
            if (done)
                return;
            done = true;
            if (tts.source === src)
                tts.source = null;
            tts.resolveCurrent = null;
            resolve(ok);
        };
        tts.resolveCurrent = () => finish(true);
        src.onended = () => finish(true);
        try {
            src.start(0);
        }
        catch {
            finish(false);
        }
    }))
        .catch(() => false);
}
/* 服务端边生成边下发的音频：按句序号排队，保证播的顺序和文字一致 */
const srvAudio = { map: new Map(), next: 0, playing: false, token: 0 };
export function resetServerAudio() {
    srvAudio.map.clear();
    srvAudio.next = 0;
    srvAudio.token++;
    srvAudio.playing = false;
}
export function enqueueServerAudio(a) {
    if (!a || typeof a.i !== 'number')
        return;
    srvAudio.map.set(a.i, a);
    pumpServerAudio();
}
async function pumpServerAudio() {
    if (srvAudio.playing)
        return;
    srvAudio.playing = true;
    const myToken = srvAudio.token;
    while (myToken === srvAudio.token) {
        const a = srvAudio.map.get(srvAudio.next);
        if (!a)
            break;
        srvAudio.map.delete(srvAudio.next);
        srvAudio.next++;
        if (ui.voiceOpen && a.text) {
            ui.phase = 'speaking';
            ui.voiceDim = false;
            ui.voiceText = a.text;
        }
        if (!a.b64)
            continue;
        try {
            const bin = Uint8Array.from(atob(a.b64), (c) => c.charCodeAt(0));
            await playBlob(new Blob([bin], { type: 'audio/mpeg' }));
        }
        catch {
            /* 单句坏了不影响后面 */
        }
    }
    srvAudio.playing = false;
}
function speakLocal(text) {
    return new Promise((resolve) => {
        if (!('speechSynthesis' in window))
            return resolve();
        const u = new SpeechSynthesisUtterance(text);
        u.lang = 'zh-CN';
        u.rate = 1.03;
        let done = false;
        const finish = () => {
            if (done)
                return;
            done = true;
            tts.resolveCurrent = null;
            resolve();
        };
        tts.resolveCurrent = finish;
        u.onend = finish;
        u.onerror = finish;
        try {
            window.speechSynthesis.speak(u);
        }
        catch {
            finish();
        }
    });
}
function requestTts(text) {
    return fetch('/api/tts', {
        method: 'POST',
        headers: apiHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ text }),
    })
        .then(async (res) => {
        const ct = res.headers.get('content-type') || '';
        if (!res.ok || !ct.startsWith('audio')) {
            let detail = '';
            try {
                detail = (await res.text()).slice(0, 100);
            }
            catch {
                /* ignore */
            }
            throw new Error(detail || 'HTTP ' + res.status);
        }
        return await res.blob();
    })
        .catch((err) => {
        tts.lastError = err;
        return null;
    });
}
export function speak(text) {
    if (!state.speakOn) {
        toast('自动播报已关闭');
        return;
    }
    const t = (text || '').trim();
    if (!t)
        return;
    tts.queue.push(t);
    pumpTts();
}
export function enqueueSpeechChunk(text) {
    if (!state.speakOn)
        return;
    const t = (text || '').trim();
    if (!t)
        return;
    tts.queue.push(t);
    pumpTts();
}
export function stopSpeaking() {
    tts.queue.length = 0;
    tts.token++;
    resetServerAudio();
    if (tts.source) {
        try {
            tts.source.stop();
        }
        catch {
            /* ignore */
        }
        tts.source = null;
    }
    if (tts.audio) {
        try {
            tts.audio.pause();
        }
        catch {
            /* ignore */
        }
        tts.audio = null;
    }
    if (tts.resolveCurrent) {
        tts.resolveCurrent();
        tts.resolveCurrent = null;
    }
    tts.playing = false;
    if ('speechSynthesis' in window)
        window.speechSynthesis.cancel();
    if (ui.voiceOpen)
        ui.phase = 'idle';
}
async function pumpTts() {
    if (tts.playing || !tts.queue.length)
        return;
    tts.playing = true;
    const myToken = tts.token;
    let current = null;
    while (myToken === tts.token) {
        if (!current) {
            const text = tts.queue.shift();
            if (!text)
                break;
            current = { text, audio: state.cfg.tts_model ? requestTts(text) : Promise.resolve(null) };
        }
        // 当前这段在播时，下一段的合成已经并发跑起来了，句与句之间不留空档
        let next = null;
        if (tts.queue.length && state.cfg.tts_model) {
            const t = tts.queue.shift();
            next = { text: t, audio: requestTts(t) };
        }
        if (ui.voiceOpen) {
            ui.phase = 'speaking';
            ui.voiceText = current.text;
        }
        let ok = false;
        const blob = await current.audio;
        if (myToken !== tts.token)
            break;
        if (blob) {
            ok = await playBlob(blob);
            if (!ok && !tts.warned) {
                tts.warned = true;
                toast('语音播放失败（解码或播放被拦截）');
            }
        }
        else if (!tts.warned) {
            tts.warned = true;
            toast('云端语音失败：' + ((tts.lastError && tts.lastError.message) || '无返回'));
        }
        if (myToken !== tts.token)
            break;
        if (!ok) {
            await speakLocal(current.text);
            if (myToken !== tts.token)
                break;
        }
        current = next;
    }
    tts.playing = false;
    if (myToken !== tts.token)
        return;
    if (ui.voiceOpen && !tts.queue.length)
        ui.phase = 'idle';
    if (tts.queue.length)
        pumpTts();
}
export function ttsBusy() {
    return tts.playing || tts.queue.length > 0 || srvAudio.playing || srvAudio.map.size > 0;
}
export async function waitTtsIdle() {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 600 && ttsBusy(); i++)
        await sleep(150);
}
