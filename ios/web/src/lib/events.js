import { toast, syncToServer, state } from './state';
/**
 * 手机端实时事件：连后端 /api/events WebSocket。
 * 定位：手机是「看进展 + 下发指令」的遥控器——
 *   - 电脑端处理手机发来的指令时，会话一落库就广播 convs-changed，
 *     这里 1 秒内拉取同步，手机不用等回前台/下一条消息才知道结果。
 *   - 桌面自己发起的任务、另设备写的文件，也会立刻出现在手机上。
 * 断线指数退避重连；页面隐藏时暂停，切回前台立即恢复（省电）。
 */
let ws = null;
let retry = 0;
let timer = null;
function wsUrl() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    return `${proto}://${location.host}/api/events?token=${encodeURIComponent(state.accessToken || '')}`;
}
function scheduleReconnect() {
    if (timer)
        return;
    const delay = Math.min(30000, 1000 * Math.pow(2, retry++));
    timer = setTimeout(() => {
        timer = null;
        if (!document.hidden)
            startEvents();
    }, delay);
}
export function startEvents() {
    if (ws)
        return;
    if (!state.accessToken) {
        scheduleReconnect(); // 口令还没就绪（配对/首次进入），稍后重试
        return;
    }
    try {
        ws = new WebSocket(wsUrl());
    }
    catch {
        ws = null;
        scheduleReconnect();
        return;
    }
    ws.onopen = () => {
        retry = 0;
    };
    ws.onmessage = (e) => {
        try {
            const j = JSON.parse(e.data);
            if (j?.type === 'convs-changed') {
                void syncToServer();
                if (document.hidden)
                    toast('电脑端有新进展', 3000);
            }
        }
        catch {
            /* 非 JSON 消息忽略 */
        }
    };
    ws.onclose = () => {
        ws = null;
        scheduleReconnect();
    };
    ws.onerror = () => {
        try {
            ws?.close();
        }
        catch {
            /* 忽略 */
        }
    };
}
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !ws) {
        retry = 0;
        startEvents();
    }
});
