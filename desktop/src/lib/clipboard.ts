import { uiSound } from './sound'

/** 复制到剪贴板：成功时给一声轻反馈。
 *  失败照旧抛出去，调用方原来的 try / catch 提示不用改。 */
export async function copyText(text: string): Promise<void> {
  await navigator.clipboard.writeText(text)
  uiSound('copy')
}
