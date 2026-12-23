/** 工具调用结构化明细：后端在 tool 事件的 detail 字段下发，前端按类型渲染对应的布局卡片
 *  （Kimi Code 式：grep 按文件分组、glob 文件清单、read 代码片段、MCP 请求/结果对照）。 */
export type ToolDetail =
  | {
      t: 'grep'
      pattern: string
      matches: number
      files: { path: string; count: number; total: number; more?: number; lines: { n: number; text: string }[] }[]
      moreFiles?: number
      truncated?: boolean
    }
  | { t: 'glob'; pattern: string; files: string[]; truncated?: boolean }
  | { t: 'read'; path: string; total: number; from: number; to: number; snippet?: string }
  | { t: 'reqres'; title: string; ok?: boolean; req?: string; res?: string }
