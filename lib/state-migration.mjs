/**
 * 旧版（agy 时代）状态文件的单向迁移。
 *
 * 插件原名 dsh-antigravity-subagent，早期把设置、欢迎标记、终态记录、自检记录都写在
 * $DSH_HOME/antigravity-*.json。改名后统一使用 multi-subagent-*；这里在新文件不存在时
 * 复制旧文件过去（不删除旧文件，便于用户回退），之后所有读写都只走新路径。
 *
 * 日志不迁移（体积大且只是排障用途）；会话映射由 session-store.mjs 按需回退读取旧表，
 * 写入改为按会话哈希拆分的独立文件，避免多会话并发读改写互相覆盖。
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { stateDir } from './settings.mjs'

/** [旧文件名, 新文件名]；只复制、不删除旧文件。 */
export const LEGACY_STATE_FILES = Object.freeze([
  ['antigravity-subagent.json', 'multi-subagent.json'],
  ['antigravity-subagent-welcome.json', 'multi-subagent-welcome.json'],
  ['antigravity-subagent-outcomes.json', 'multi-subagent-outcomes.json'],
  ['antigravity-preflight.json', 'multi-subagent-preflight.json'],
])

function copyIfMissing(source, target) {
  if (!existsSync(source) || existsSync(target)) return false
  mkdirSync(dirname(target), { recursive: true })
  const temp = `${target}.${process.pid}.migrate.tmp`
  try {
    copyFileSync(source, temp)
    renameSync(temp, target)
    try {
      chmodSync(target, 0o600)
    } catch {
      /* Windows / 权限不允许时忽略 */
    }
    return true
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch {
      /* ignore */
    }
    throw error
  }
}

/**
 * 复制所有尚未迁移的旧状态文件。
 * @param {{ dir?: string, log?: { warn?: (message: string) => void, info?: (message: string) => void } }} [options]
 */
export function migrateLegacyState({ dir = stateDir(), log } = {}) {
  const migrated = []
  for (const [legacyName, currentName] of LEGACY_STATE_FILES) {
    try {
      if (copyIfMissing(join(dir, legacyName), join(dir, currentName)) === true) migrated.push(currentName)
    } catch (error) {
      log?.warn?.(`迁移旧状态文件 ${legacyName} 失败（忽略，继续用旧文件回退读取）：${error?.message ?? error}`)
    }
  }
  if (migrated.length > 0) log?.info?.(`已迁移旧状态文件：${migrated.join('、')}`)
  return migrated
}
