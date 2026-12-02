/** 底部弹层下拉关闭：只在标题栏拖动，避免和内容滚动冲突 */
export function useSheetDrag(getEl, onClose) {
    let startY = 0;
    let dy = 0;
    let dragging = false;
    function down(e) {
        const t = e.target;
        // 标题栏上的按钮不参与拖动，否则会误触关闭/保存
        if (t.closest('button') || t.closest('a'))
            return;
        const el = getEl();
        if (!el)
            return;
        dragging = true;
        startY = e.clientY;
        dy = 0;
        el.style.transition = 'none';
        window.addEventListener('pointermove', move, { passive: true });
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
    }
    function move(e) {
        if (!dragging)
            return;
        const el = getEl();
        if (!el)
            return;
        dy = Math.max(0, e.clientY - startY);
        el.style.transform = `translateY(${dy}px)`;
    }
    function up() {
        if (!dragging)
            return;
        dragging = false;
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        const el = getEl();
        if (!el)
            return;
        el.style.transition = '';
        el.style.transform = '';
        if (dy > 88)
            onClose();
        dy = 0;
    }
    return { down };
}
