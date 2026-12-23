/**
 * 统一 CI 入口：语法检查所有 JS/MJS，然后运行 tools/ 下全部 *-selftest.mjs。
 * 新增脚本会被自动发现，避免 ci.yml 与 publish.yml 的清单再次漂移。
 */
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const toolsDir = join(root, 'tools')

const syntaxTargets = [
  'index.js',
  'lib/client.js',
  ...readdirSync(join(root, 'lib'))
    .filter((name) => name.endsWith('.mjs'))
    .sort()
    .map((name) => `lib/${name}`),
  ...readdirSync(toolsDir)
    .filter((name) => name.endsWith('.mjs'))
    .sort()
    .map((name) => `tools/${name}`),
]

function run(args) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' })
  if (result.error) throw result.error
  return result.status === null ? 1 : result.status
}

for (const target of syntaxTargets) {
  if (run(['--check', target]) !== 0) {
    console.error(`syntax check failed: ${target}`)
    process.exit(1)
  }
}
console.log(`syntax ok: ${syntaxTargets.length} files`)

const selftests = readdirSync(toolsDir)
  .filter((name) => name.endsWith('-selftest.mjs'))
  .sort()
for (const name of selftests) {
  console.log(`\n=== ${name}`)
  if (run([`tools/${name}`]) !== 0) {
    console.error(`selftest failed: ${name}`)
    process.exit(1)
  }
}
console.log(`\nall checks passed (${selftests.length} selftests)`)
