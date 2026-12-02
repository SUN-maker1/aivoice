const CJK = /[\u2e80-\u9fff\u3040-\u30ff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/;
export function estimateTokens(text) {
    if (!text)
        return 0;
    let cjk = 0;
    let other = 0;
    for (const ch of text) {
        if (CJK.test(ch))
            cjk++;
        else
            other++;
    }
    return Math.ceil(cjk * 0.75 + other / 3.6);
}
export function messagesTokens(messages, systemPrompt = '') {
    let total = systemPrompt ? estimateTokens(systemPrompt) + 8 : 0;
    for (const m of messages) {
        total += 4;
        total += estimateTokens(m.content || '');
        if (m.images?.length)
            total += m.images.length * 850;
    }
    return total;
}
/** 12345 → 12.3k */
export function fmtTokens(n) {
    if (n >= 1_000_000)
        return (n / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
    if (n >= 1000)
        return (n / 1000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, '') + 'k';
    return String(n);
}
