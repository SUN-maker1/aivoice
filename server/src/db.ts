// sqlite 访问：better-sqlite3 同步 API，语义对齐 Python 的 sqlite3 用法。
// 数据库文件缺失/损坏时返回空结果而不是报错（骨架期容忍，P2 再严格化）。
import Database from 'better-sqlite3'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export function openDb(dataDir: string, name: string): Database.Database | null {
  const path = join(dataDir, name)
  if (!existsSync(path)) return null
  try {
    return new Database(path, { readonly: true, fileMustExist: true })
  } catch {
    return null
  }
}
