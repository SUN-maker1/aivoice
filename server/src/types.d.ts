// 无官方类型的纯 JS 依赖补充声明
declare module 'word-extractor' {
  export interface ExtractedDocument {
    getBody(): string
    getFootnotes?(): string
    getEndnotes?(): string
    getHeaders?(): string[]
    getFooters?(): string[]
    getAnnotations?(): string
  }
  export default class WordExtractor {
    extract(input: string | Buffer): Promise<ExtractedDocument>
  }
}
