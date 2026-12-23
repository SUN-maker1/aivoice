import { state, ui, codeView, startNewChat, closeTopLayer, toast } from './state'
import { openSettings } from './api'
import { shell, togglePalette, toggleSidebar, togglePanel, setPanelTab } from './shell'
import { t } from './i18n'

/** 全局快捷键注册表：一条快捷键 = 一条声明，按数组顺序匹配，命中第一条就执行。
 *  App.vue 只负责把 keydown 交给 handleHotkey；帮助面板（TitleBar）直接读这张表，
 *  所以「按了能用的」和「面板里列出来的」永远是同一份数据。 */

export interface Hotkey {
  /** 展示用的按键名，如 'Ctrl K' */
  keys: string
  /** 做什么（帮助面板里显示） */
  label: string
  /** 匹配规则：mod = Ctrl / Cmd；没写的修饰键要求「没按」 */
  mod?: boolean
  shift?: boolean
  alt?: boolean
  /** e.key（小写），给几个等价写法 */
  key: string[]
  run: () => void
  /** 不在帮助面板里列出（Esc 这种人人都知道的） */
  hidden?: boolean
}

/** 有浮层开着：这些快捷键在浮层里不该再生效 */
function anyOverlay() {
  return (
    ui.settings || ui.modelSheet || ui.toolSheet || ui.kbSheet || ui.fsSheet || ui.wsSheet ||
    ui.editIndex >= 0 || !!state.pendingConfirm || !!state.pendingChoice || codeView.open
  )
}

export const HOTKEYS: Hotkey[] = [
  {
    keys: 'Ctrl K',
    label: '搜索对话与命令',
    mod: true,
    key: ['k'],
    run: togglePalette,
  },
  {
    keys: 'Ctrl Shift O',
    label: '新建对话',
    mod: true,
    shift: true,
    key: ['o'],
    run: () => {
      // 不中止当前生成：别的对话在后台继续跑，新对话可以并行开聊
      if (!anyOverlay()) startNewChat(state.folderFilter)
    },
  },
  {
    keys: 'Ctrl B',
    label: '收起 / 展开侧栏',
    mod: true,
    key: ['b'],
    run: toggleSidebar,
  },
  {
    keys: 'Ctrl Shift E',
    label: '收起 / 展开右面板',
    mod: true,
    shift: true,
    key: ['e'],
    run: togglePanel,
  },
  {
    keys: 'Ctrl F',
    label: '搜索当前对话',
    mod: true,
    key: ['f'],
    run: () => {
      // 代码阅读器打开时交给它自己的查找栏（通过事件触发），否则搜对话
      if (codeView.open) {
        window.dispatchEvent(new CustomEvent('aivoice-code-find'))
      } else if (shell.page !== 'remote' && !ui.tokenPrompt) {
        ui.findOpen = true
      }
    },
  },
  {
    // Kimi Code 式面板直达：和「+」菜单里的快捷键一一对应
    keys: 'Ctrl Shift G',
    label: '打开改动（代码）面板',
    mod: true,
    shift: true,
    key: ['g'],
    run: () => setPanelTab('code'),
  },
  {
    keys: 'Ctrl T',
    label: '打开浏览器（预览）面板',
    mod: true,
    key: ['t'],
    run: () => setPanelTab('preview'),
  },
  {
    keys: 'Ctrl `',
    label: '打开终端面板',
    mod: true,
    key: ['`'],
    run: () => setPanelTab('terminal'),
  },
  {
    keys: 'Alt Ctrl B',
    label: '侧边聊天：收起 / 展开侧栏',
    mod: true,
    alt: true,
    key: ['b'],
    run: toggleSidebar,
  },
  {
    keys: 'Ctrl O',
    label: '展开 / 收起完整过程记录',
    mod: true,
    key: ['o'],
    run: () => {
      ui.processFull = !ui.processFull
      toast(ui.processFull ? t('已展开完整过程记录') : t('已收起过程记录'))
    },
  },
  {
    keys: 'Ctrl ,',
    label: '打开设置',
    mod: true,
    key: [','],
    run: () => openSettings(false),
  },
  {
    // 按焦点逐层退出：确认卡 / 方案卡是服务端挂起的阻塞卡，Esc 也视为「拒绝 / 放弃」，
    // 与其它浮层一样走 closeTopLayer 统一收口，避免只关了命令面板 / 搜索条、其余残留。
    keys: 'Esc',
    label: '关闭当前浮层',
    hidden: true,
    key: ['escape', 'esc'],
    run: closeTopLayer,
  },
]

function match(e: KeyboardEvent, h: Hotkey): boolean {
  if (!!h.mod !== (e.ctrlKey || e.metaKey)) return false
  if (!!h.shift !== e.shiftKey) return false
  if (!!h.alt !== e.altKey) return false
  return h.key.includes(e.key.toLowerCase())
}

/** 命中就执行并返回 true（已 preventDefault）；没命中返回 false，交给调用方继续处理（如按住 Space 说话）。 */
export function handleHotkey(e: KeyboardEvent): boolean {
  const h = HOTKEYS.find((x) => match(e, x))
  if (!h) return false
  e.preventDefault()
  h.run()
  return true
}

/** 帮助面板要列出的快捷键 */
export function hotkeyHelp(): { keys: string; label: string }[] {
  return HOTKEYS.filter((h) => !h.hidden).map(({ keys, label }) => ({ keys, label: t(label) }))
}
