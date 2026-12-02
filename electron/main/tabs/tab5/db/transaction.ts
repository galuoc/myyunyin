import type { DatabaseSync } from 'node:sqlite'

/**
 * 在 BEGIN IMMEDIATE 事务中执行 fn，成功提交，抛错回滚并继续抛出
 */
export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}
