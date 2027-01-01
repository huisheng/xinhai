/**
 * 测试进程隔离 DSH_HOME / DSH_FISH_HOME：一律指向一次性临时目录。
 * 父进程（DSH 宿主、插件加载器、外部终端）可能已设置 DSH_HOME / DSH_FISH_HOME 指向现役状态与数据；
 * 测试进程不能沿用它，否则会读写 / 删除现役 settings.json、帧库等。显式传入的 env 由用例自己
 * 在子进程上覆盖，不靠继承父进程。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const base = mkdtempSync(join(tmpdir(), 'xinhai-test-env-'))
const dshHome = join(base, '.dsh')
const fishHome = join(base, '.dsh-fish')
mkdirSync(dshHome, { recursive: true })
mkdirSync(fishHome, { recursive: true })
process.env.DSH_HOME = dshHome
process.env.DSH_FISH_HOME = fishHome
process.on('exit', () => {
  try { rmSync(base, { recursive: true, force: true }) } catch { /* 清理失败不影响测试结果 */ }
})
