// 二维码生成：复用项目已有的 qrcode 依赖，纯本地生成 SVG。作为 widget 卡片渲染给用户直接扫。
import QRCode from 'qrcode'

export type QrResult = { ok: boolean; for_model?: string; error?: string; widget?: any; svg?: string }
export async function qrcode(args: Record<string, any> = {}): Promise<QrResult> {
  const text = String(args.text || args.content || args.url || args.q || '').trim()
  if (!text) return { ok: false, error: '缺少要编码的 text（文字或链接）。' }
  if (text.length > 1200) return { ok: false, error: '内容过长（上限 1200 字符），二维码会难以扫描。' }
  const title = String(args.title || '二维码').trim().slice(0, 40)
  const size = Math.max(160, Math.min(Number(args.size) || 260, 480))
  try {
    const svg = await QRCode.toString(text, { type: 'svg', margin: 1, width: size, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#ffffff' } })
    // 包一层居中卡片，作为 widget 展示
    const widgetCode = `<div style="display:flex;flex-direction:column;align-items:center;gap:10px;padding:8px">
<div style="font-size:14px;font-weight:500">${escapeHtml(title)}</div>
<div style="background:#fff;padding:12px;border-radius:12px;line-height:0">${svg}</div>
<div style="font-size:12px;opacity:.7;max-width:420px;word-break:break-all;text-align:center">${escapeHtml(text.length > 80 ? text.slice(0, 80) + '…' : text)}</div>
</div>`
    return {
      ok: true,
      for_model: `已生成二维码并展示给用户（内容：${text.slice(0, 60)}）。正文不用再描述二维码本身。`,
      svg,
      widget: { title, code: widgetCode, loading: ['正在生成二维码'], conv_id: String(args.conv_id || '') },
    }
  } catch (e: any) {
    return { ok: false, error: `二维码生成失败：${e?.message || e}` }
  }
}
function escapeHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c))
}
