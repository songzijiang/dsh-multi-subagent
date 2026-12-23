/**
 * 首次安装欢迎弹窗的已读状态。
 *
 * 独立于 multi-subagent.json：设置文件会被设置更新和 usage 写入反复覆盖，
 * 损坏时还会回退默认值；欢迎状态只需要一个单调的已读标记。
 * 文件：$DSH_HOME/multi-subagent-welcome.json
 */

import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { messageOf, stateDir } from './settings.mjs'

export const WELCOME_VERSION = 1

/** 欢迎状态文件绝对路径（与设置文件同目录）。 */
export function welcomeStatePath() {
  return join(stateDir(), 'multi-subagent-welcome.json')
}

function legacyWelcomeStatePath() {
  return join(stateDir(), 'antigravity-subagent-welcome.json')
}

function positiveTime(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

/**
 * 读取已读状态。
 *
 * 仅「文件不存在」或显式 `seen: false` 视为待展示；损坏、格式不符或读不了时
 * 按已读处理，避免每次启动都弹一个关不掉的窗口。
 */
export function readWelcomeStatus(file = welcomeStatePath(), { log } = {}) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { pending: true, acknowledgedAt: 0 }
    log?.warn?.(`读取欢迎弹窗状态失败，按已读处理：${messageOf(error)}`)
    return { pending: false, acknowledgedAt: 0 }
  }
  try {
    const raw = JSON.parse(text)
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.seen === 'boolean') {
      return { pending: raw.seen !== true, acknowledgedAt: positiveTime(raw.acknowledgedAt) }
    }
    log?.warn?.('欢迎弹窗状态格式不符，按已读处理')
  } catch (error) {
    log?.warn?.(`解析欢迎弹窗状态失败，按已读处理：${messageOf(error)}`)
  }
  return { pending: false, acknowledgedAt: 0 }
}

/** 原子写入已读记录；失败时清掉临时文件并把异常抛给调用方。 */
export function writeWelcomeAcknowledged(file = welcomeStatePath(), acknowledgedAt = Date.now()) {
  const payload = {
    version: WELCOME_VERSION,
    seen: true,
    acknowledgedAt: positiveTime(acknowledgedAt) || Date.now(),
  }
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch {
      /* ignore */
    }
    throw error
  }
  try {
    chmodSync(file, 0o600)
  } catch {
    /* Windows / 权限不支持时忽略 */
  }
  return payload
}

/** 进程内缓存 + 幂等确认。写盘失败时内存态保持待展示，避免假装已保存。 */
export function createWelcomeStore({ file = welcomeStatePath(), log, now = () => Date.now() } = {}) {
  let readTarget = file
  if (file === welcomeStatePath() && !existsSync(file) && existsSync(legacyWelcomeStatePath())) {
    readTarget = legacyWelcomeStatePath()
  }
  let state = readWelcomeStatus(readTarget, { log })
  return {
    status() {
      return { pending: state.pending === true, acknowledgedAt: state.acknowledgedAt }
    },
    acknowledge() {
      if (state.pending !== true) {
        return { pending: false, changed: false, acknowledgedAt: state.acknowledgedAt }
      }
      const acknowledgedAt = positiveTime(now()) || Date.now()
      writeWelcomeAcknowledged(file, acknowledgedAt)
      state = { pending: false, acknowledgedAt }
      return { pending: false, changed: true, acknowledgedAt }
    },
  }
}
