/**
 * 流式 ASR（按住说话边说边出字）：
 * 麦克风 PCM16/16kHz → /api/asr/ws（鉴权中继）→ 上游 step-asr-*-stream，
 * 增量转写实时回传；松开手指时返回累计文本。
 *
 * 上游协议（OpenAI Realtime 风格，StepFun 文档）：
 * - 客户端：input_audio_buffer.append（base64 pcm_s16le/16k/单声道）
 * - 服务端：conversation.item.input_audio_transcription.delta / .completed
 */
import { state, toast } from './state';
const WORKLET_CODE = 'class PCMCapture extends AudioWorkletProcessor{process(inputs){const ch=inputs[0]&&inputs[0][0];if(ch)this.port.postMessage(ch.slice(0));return true}}registerProcessor(\'pcm-capture\',PCMCapture)';
export async function startAsrStream(opts) {
    if (!state.accessToken)
        return null;
    let stream;
    try {
        stream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        });
    }
    catch (e) {
        toast('无法使用麦克风：' + (e.name === 'NotAllowedError' ? '请允许麦克风权限' : e.name));
        return null;
    }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const url = `${proto}://${location.host}/api/asr/ws?token=${encodeURIComponent(state.accessToken)}`;
    let ws;
    try {
        ws = new WebSocket(url);
    }
    catch {
        stream.getTracks().forEach((t) => t.stop());
        return null;
    }
    try {
        await new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('连接超时')), 8000);
            ws.onopen = () => {
                clearTimeout(t);
                resolve();
            };
            ws.onerror = () => {
                clearTimeout(t);
                reject(new Error('连接失败'));
            };
        });
    }
    catch {
        stream.getTracks().forEach((t) => t.stop());
        return null;
    }
    // 等服务端 ready（上游已连上、会话已配置），超时视为不可用
    const opened = await new Promise((resolve) => {
        const t = setTimeout(() => resolve(false), 10000);
        const onMsg = (ev) => {
            try {
                const d = JSON.parse(ev.data);
                if (d.type === 'ready') {
                    clearTimeout(t);
                    ws.removeEventListener('message', onMsg);
                    resolve(true);
                }
                else if (d.type === 'error') {
                    clearTimeout(t);
                    ws.removeEventListener('message', onMsg);
                    resolve(false);
                }
            }
            catch {
                /* ignore */
            }
        };
        ws.addEventListener('message', onMsg);
        ws.onclose = () => {
            clearTimeout(t);
            resolve(false);
        };
    });
    if (!opened) {
        try {
            ws.close();
        }
        catch {
            /* ignore */
        }
        stream.getTracks().forEach((t) => t.stop());
        return null;
    }
    // 转写累计：每个 utterance 一个 item，completed 事件用二遍纠错结果覆盖增量
    const items = new Map();
    const order = [];
    const display = () => order.map((id) => items.get(id) || '').join('').trim();
    ws.onmessage = (ev) => {
        let d = null;
        try {
            d = JSON.parse(ev.data);
        }
        catch {
            return;
        }
        const type = String(d.type || '');
        if (type === 'conversation.item.input_audio_transcription.delta') {
            const id = String(d.item_id || 'x');
            if (!items.has(id)) {
                items.set(id, '');
                order.push(id);
            }
            items.set(id, (items.get(id) || '') + String(d.text || ''));
            opts.onDelta(display());
        }
        else if (type === 'conversation.item.input_audio_transcription.completed') {
            const id = String(d.item_id || 'x');
            if (!order.includes(id))
                order.push(id);
            items.set(id, String(d.transcript || items.get(id) || ''));
            opts.onDelta(display());
        }
        else if (type === 'error') {
            toast('流式识别：' + String(d.message || d.error?.message || '错误').slice(0, 100), 3200);
        }
    };
    // 采集：AudioWorklet → 线性重采样到 16k → PCM16/base64 → ~100ms 一片上行
    const Ctx = (window.AudioContext || window.webkitAudioContext);
    const ctx = new Ctx();
    if (ctx.state === 'suspended')
        await ctx.resume().catch(() => { });
    const src = ctx.createMediaStreamSource(stream);
    let node = null;
    let proc = null;
    let zero = null;
    let buf = [];
    let bufLen = 0;
    const resample = (data, fromRate, toRate = 16000) => {
        if (fromRate === toRate)
            return data;
        const ratio = fromRate / toRate;
        const outLen = Math.max(1, Math.floor(data.length / ratio));
        const out = new Float32Array(outLen);
        for (let i = 0; i < outLen; i++) {
            const pos = i * ratio;
            const j = Math.floor(pos);
            const frac = pos - j;
            const a = data[j] ?? 0;
            const b = data[Math.min(j + 1, data.length - 1)] ?? a;
            out[i] = a + (b - a) * frac;
        }
        return out;
    };
    const toPcm16 = (f) => {
        const out = new Int16Array(f.length);
        for (let i = 0; i < f.length; i++) {
            const s = Math.max(-1, Math.min(1, f[i]));
            out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        return out;
    };
    const b64 = (pcm) => {
        const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
            bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)));
        }
        return btoa(bin);
    };
    const handleChunk = (f32) => {
        const r = resample(f32, ctx.sampleRate, 16000);
        buf.push(r);
        bufLen += r.length;
        if (bufLen >= 1600) {
            // ~100ms @16k：兼顾消息量与 VAD 实时性
            const merged = new Float32Array(bufLen);
            let off = 0;
            for (const piece of buf) {
                merged.set(piece, off);
                off += piece.length;
            }
            buf = [];
            bufLen = 0;
            if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: b64(toPcm16(merged)) }));
            }
        }
    };
    try {
        const blobUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: 'application/javascript' }));
        await ctx.audioWorklet.addModule(blobUrl);
        URL.revokeObjectURL(blobUrl);
        node = new AudioWorkletNode(ctx, 'pcm-capture');
        node.port.onmessage = (ev) => handleChunk(ev.data);
        src.connect(node);
    }
    catch {
        // 老浏览器兜底：ScriptProcessor（输出过零增益避免回声）
        proc = ctx.createScriptProcessor(4096, 1, 1);
        proc.onaudioprocess = (ev) => handleChunk(new Float32Array(ev.inputBuffer.getChannelData(0)));
        zero = ctx.createGain();
        zero.gain.value = 0;
        src.connect(proc);
        proc.connect(zero);
        zero.connect(ctx.destination);
    }
    const cleanup = () => {
        try {
            node?.disconnect();
        }
        catch {
            /* ignore */
        }
        node = null;
        try {
            proc?.disconnect();
        }
        catch {
            /* ignore */
        }
        proc = null;
        try {
            zero?.disconnect();
        }
        catch {
            /* ignore */
        }
        zero = null;
        try {
            src.disconnect();
        }
        catch {
            /* ignore */
        }
        try {
            ctx.close();
        }
        catch {
            /* ignore */
        }
        stream.getTracks().forEach((t) => t.stop());
    };
    return {
        stream,
        stop: () => new Promise((resolve) => {
            const text = display();
            try {
                ws.onclose = () => { };
                ws.close();
            }
            catch {
                /* ignore */
            }
            setTimeout(cleanup, 50);
            resolve(text);
        }),
    };
}
