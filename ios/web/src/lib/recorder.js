import { state, ui, toast, hooks, activeConv, saveStore } from './state';
import { sendMessage } from './chat';
import { stopSpeaking, ttsBusy } from './tts';
import { apiHeaders, withToken } from './api';
import { startAsrStream } from './asrstream';
import { startRealtime, stopRealtime, rtActive } from './realtime';
const sr = {
    stream: null,
    rec: null,
    chunks: [],
    ctx: null,
    analyser: null,
    vadTimer: null,
    speakingAt: 0,
    speechStart: 0,
    silence: 0,
    active: false,
};
/** 流式识别会话句柄（非空时 stopRecording 走流式分支） */
const asrHold = { handle: null };
function pickMime() {
    const list = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
    for (const t of list) {
        if (window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t))
            return t;
    }
    return '';
}
function extFor(mime) {
    if (mime.includes('mp4'))
        return 'm4a';
    if (mime.includes('webm'))
        return 'webm';
    if (mime.includes('ogg'))
        return 'ogg';
    return 'wav';
}
export function openVoice() {
    ui.voiceOpen = true;
    ui.toastTop = true;
    ui.phase = 'idle';
    ui.voiceDim = true;
    ui.voiceText = '';
    // 先把到上游的连接焐热，第一次合成能省一秒左右
    fetch(withToken('/api/warm')).catch(() => { });
    // 实时语音模式：进面板即开始全双工对话
    if (state.realtimeMode)
        startRealtime();
}
/** 把实时会话里的转写记录落进当前会话 */
function saveRealtimeTranscript() {
    const result = stopRealtime();
    if (!result)
        return;
    const conv = activeConv();
    if (!conv)
        return;
    const n = Math.max(result.user.length, result.assistant.length);
    let added = false;
    for (let i = 0; i < n; i++) {
        const u = result.user[i];
        const a = result.assistant[i];
        if (u) {
            conv.messages.push({ role: 'user', content: u, ts: Date.now() });
            added = true;
        }
        if (a) {
            conv.messages.push({ role: 'assistant', content: a, ts: Date.now() });
            added = true;
        }
    }
    if (added) {
        if (conv.title === '新对话' && result.user[0]) {
            conv.title = result.user[0].slice(0, 18) + (result.user[0].length > 18 ? '…' : '');
        }
        conv.ts = Date.now();
        saveStore();
    }
}
export function closeVoice() {
    ui.voiceOpen = false;
    if (rtActive())
        saveRealtimeTranscript();
    stopRecording(true);
    stopSpeaking();
    ui.toastTop = false;
}
export async function startVoiceTurn(opts = {}) {
    if (!ui.voiceOpen || sr.active)
        return;
    if (rtActive())
        return; // 实时语音模式下不需要再走录音→ASR 那套
    if (state.streamAsr) {
        // 流式识别：边说边出字；失败自动回退普通识别
        stopSpeaking();
        ui.phase = 'listening';
        ui.voiceDim = true;
        ui.voiceText = '';
        const handle = await startAsrStream({
            onDelta: (t) => {
                ui.phase = 'listening';
                ui.voiceDim = false;
                ui.voiceText = t.length > 180 ? '…' + t.slice(-180) : t;
            },
        });
        if (!handle) {
            toast('流式识别不可用，已回退普通识别');
            await startRecording(opts);
            return;
        }
        sr.active = true;
        ui.recording = true;
        sr.noSpeech = false;
        sr.stoppedSilently = false;
        asrHold.handle = handle;
        // 手指在连接建立期间就松开了：直接收尾
        if (sr.cancelStart) {
            sr.cancelStart = false;
            stopRecording(false);
            return;
        }
        startVad(handle.stream, !!opts.hold);
        ui.phase = 'listening';
        return;
    }
    if (!(state.cfg.asr_model || '').trim()) {
        toast('请先在设置里填写语音识别模型');
        ui.settings = true;
        ui.scrim = true;
        return;
    }
    stopSpeaking();
    await startRecording(opts);
}
async function startRecording(opts = {}) {
    const asrBackend = !!(state.cfg.asr_model || '').trim();
    if (!asrBackend) {
        toast('请先在设置里填写语音识别模型');
        return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        toast('浏览器不支持录音，请使用 HTTPS 打开');
        return;
    }
    let stream;
    try {
        stream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        });
    }
    catch (e) {
        toast('无法使用麦克风：' + (e.name === 'NotAllowedError' ? '请在浏览器里允许麦克风权限' : e.name));
        return;
    }
    sr.stream = stream;
    sr.chunks = [];
    sr.active = true;
    ui.recording = true;
    sr.speakingAt = 0;
    sr.speechStart = 0;
    sr.silence = 0;
    sr.noSpeech = false;
    sr.stoppedSilently = false;
    // 手指在拿麦克风权限/建流期间就松开了，直接收掉，别录一段空气
    if (sr.cancelStart) {
        sr.cancelStart = false;
        stopRecording(true);
        toast('麦克风已就绪，再按住说一次');
        return;
    }
    if (asrBackend) {
        const mime = pickMime();
        try {
            sr.rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
        }
        catch {
            sr.rec = new MediaRecorder(stream);
        }
        sr.mime = sr.rec.mimeType || mime || 'audio/webm';
        sr.rec.ondataavailable = (e) => {
            if (e.data && e.data.size)
                sr.chunks.push(e.data);
        };
        sr.rec.onstop = () => finishRecording();
        sr.rec.start(250);
    }
    startVad(stream, !!opts.hold);
    ui.phase = 'listening';
    ui.voiceDim = true;
    ui.voiceText = '';
}
function startVad(stream, hold) {
    try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        sr.ctx = new Ctx();
        if (sr.ctx.state === 'suspended')
            sr.ctx.resume().catch(() => { });
        const src = sr.ctx.createMediaStreamSource(stream);
        sr.analyser = sr.ctx.createAnalyser();
        sr.analyser.fftSize = 512;
        src.connect(sr.analyser);
        const data = new Uint8Array(sr.analyser.frequencyBinCount);
        const startedAt = Date.now();
        // 前 700ms 只采样不判定：用环境噪声自动定阈值，固定阈值在安静/嘈杂环境都会误判
        const CALIBRATE_MS = 700;
        const SILENCE_MS = 1500; // 静音多久算说完（原来 1100 太急，说话中间停顿就断）
        const MIN_SPEECH_MS = 250; // 至少说了这么久才允许自动结束
        let noise = [];
        let threshold = 0.03;
        let hot = 0;
        sr.vadTimer = setInterval(() => {
            if (!sr.analyser)
                return;
            sr.analyser.getByteTimeDomainData(data);
            let sum = 0;
            for (let i = 0; i < data.length; i++) {
                const v = (data[i] - 128) / 128;
                sum += v * v;
            }
            const rms = Math.sqrt(sum / data.length);
            sr.level = rms;
            // 麦克风能量映射到 0~1：驱动光环和球体跟着说话一起起伏
            ui.level = Math.min(1, Math.max(0, rms * 5.5));
            const total = Date.now() - startedAt;
            if (total < CALIBRATE_MS) {
                noise.push(rms);
                // 用最安静的一帧估底噪：比平均值稳，用户一开口就说话也不会被带偏
                const floor = Math.min(...noise);
                threshold = Math.min(0.055, Math.max(0.025, floor * 3.5));
            }
            else if (noise) {
                noise = null; // 校准结束，阈值固定
            }
            // 连续两帧（200ms）都超过阈值才算真的开口，避免环境噪声把录音自动点着
            hot = rms > threshold ? hot + 1 : 0;
            if (hot >= 2) {
                if (!sr.speakingAt)
                    sr.speechStart = Date.now();
                sr.speakingAt = Date.now();
                sr.silence = 0;
            }
            else if (sr.speakingAt && rms < threshold * 0.6) {
                // 只有明显低于阈值（<60%）才累计静音，轻微噪声不会把话截断
                sr.silence += 100;
            }
            // 按住说话：只做电平显示，松开手指才收尾，不做静音自动判定
            if (hold) {
                if (total > 60000)
                    stopRecording(false);
                return;
            }
            const spokeEnough = sr.speakingAt && Date.now() - (sr.speechStart || sr.speakingAt) >= MIN_SPEECH_MS;
            const quietAfterSpeech = spokeEnough && sr.silence >= SILENCE_MS;
            const tooLong = total > 45000;
            const neverSpoke = total > 12000 && !sr.speakingAt;
            if (quietAfterSpeech || tooLong || neverSpoke) {
                if (neverSpoke)
                    sr.noSpeech = true;
                stopRecording(false);
            }
        }, 100);
    }
    catch {
        /* VAD 不可用时靠手动点击结束 */
    }
}
function stopRecording(silent) {
    if (!sr.active)
        return;
    sr.active = false;
    ui.recording = false;
    ui.level = 0;
    if (sr.vadTimer)
        clearInterval(sr.vadTimer);
    sr.vadTimer = null;
    sr.analyser = null;
    if (sr.ctx) {
        try {
            sr.ctx.close();
        }
        catch {
            /* ignore */
        }
        sr.ctx = null;
    }
    // 流式识别分支：停采集拿转写，直接发送
    if (asrHold.handle) {
        const handle = asrHold.handle;
        asrHold.handle = null;
        void (async () => {
            const text = (await handle.stop()).trim();
            if (silent)
                return;
            if (!text) {
                ui.phase = ui.voiceOpen ? 'idle' : ui.phase;
                ui.voiceDim = true;
                ui.voiceText = '没听清，再说一次';
                return;
            }
            ui.phase = 'thinking';
            ui.voiceDim = false;
            ui.voiceText = text;
            await sendMessage(text);
        })();
        return;
    }
    if (sr.rec && sr.rec.state !== 'inactive') {
        sr.stoppedSilently = !!silent;
        try {
            sr.rec.stop();
        }
        catch {
            finishRecording();
        }
    }
    else {
        releaseStream();
        if (!silent)
            finishRecording();
    }
}
function releaseStream() {
    if (sr.stream) {
        sr.stream.getTracks().forEach((t) => t.stop());
        sr.stream = null;
    }
}
async function finishRecording() {
    releaseStream();
    if (sr.stoppedSilently) {
        sr.stoppedSilently = false;
        return;
    }
    if (sr.noSpeech) {
        sr.noSpeech = false;
        sr.chunks = [];
        sr.rec = null;
        ui.phase = ui.voiceOpen ? 'idle' : ui.phase;
        ui.voiceDim = true;
        ui.voiceText = '没听到声音，轻点麦克风再说一次';
        return;
    }
    const type = (sr.rec && sr.rec.mimeType) || sr.mime || 'audio/webm';
    const blob = new Blob(sr.chunks, { type });
    sr.chunks = [];
    sr.rec = null;
    if (!blob.size) {
        ui.phase = 'idle';
        return;
    }
    if (blob.size < 2200) {
        toast('声音太短了，再说一次');
        ui.phase = 'idle';
        return;
    }
    ui.phase = 'thinking';
    const fd = new FormData();
    fd.append('file', blob, 'voice.' + extFor(type));
    fd.append('language', 'zh');
    let text = '';
    try {
        const res = await fetch(withToken('/api/asr'), { method: 'POST', headers: apiHeaders(), body: fd });
        const j = await res.json();
        if (j.ok && j.text)
            text = j.text;
        else if (j.error)
            toast(j.error);
    }
    catch {
        toast('识别请求失败');
    }
    if (!text) {
        ui.phase = 'idle';
        ui.voiceDim = true;
        ui.voiceText = '没听清，再说一次';
        return;
    }
    ui.voiceDim = false;
    ui.voiceText = text;
    await sendMessage(text);
}
/* ---------------- 按住说话 ---------------- */
export function beginHold(e) {
    if (e)
        e.preventDefault();
    if (state.realtimeMode) {
        // 实时模式下点麦克风 = 结束本次对话并保存记录
        if (rtActive())
            saveRealtimeTranscript();
        closeVoice();
        return;
    }
    if (state.streaming) {
        state.abort?.abort();
        stopSpeaking();
        return;
    }
    if (ttsBusy())
        stopSpeaking();
    if (sr.active) {
        stopRecording(false);
        return;
    }
    ui.holding = true;
    startVoiceTurn({ hold: true });
}
export function endHold() {
    if (!ui.holding)
        return;
    ui.holding = false;
    if (sr.active)
        stopRecording(false);
    else
        sr.cancelStart = true; // 麦克风还没就绪就松手了，等流拿到再收尾
}
hooks.startVoiceTurn = () => startVoiceTurn();
