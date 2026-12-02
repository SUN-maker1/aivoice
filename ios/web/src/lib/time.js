/** 消息时间戳显示：同一天只显示时间，跨天显示日期分隔 */
function startOfDay(ts) {
    const d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
}
export function dayKey(ts) {
    if (!ts)
        return '';
    return String(startOfDay(ts));
}
export function dayLabel(ts) {
    const today = startOfDay(Date.now());
    const day = startOfDay(ts);
    const diff = Math.round((today - day) / 86400000);
    if (diff === 0)
        return '今天';
    if (diff === 1)
        return '昨天';
    const d = new Date(ts);
    const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()];
    const isThisYear = d.getFullYear() === new Date().getFullYear();
    // 一周内的近期消息只显示月日和星期；更早的补上年份
    if (isThisYear && diff < 7)
        return `${d.getMonth() + 1}月${d.getDate()}日 ${week}`;
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}
export function timeLabel(ts) {
    if (!ts)
        return '';
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
}
/** 该条是否要显示日期分隔（第一条，或与上一条不同天） */
export function needsDivider(messages, i) {
    const cur = messages[i]?.ts;
    if (!cur)
        return false;
    const prev = i > 0 ? messages[i - 1]?.ts : undefined;
    return !prev || dayKey(prev) !== dayKey(cur);
}
