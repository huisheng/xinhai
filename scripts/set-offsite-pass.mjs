#!/usr/bin/env node
/**
 * 生成 / 设置异地副本口令（2026-12-18）。
 *
 * 口令是加密 7z 的唯一钥匙：**本机丢了、口令没另存，异地那份就打不开**。
 * 所以这个脚本只做一件事——产生一串人能抄下来的口令，写到 ACL 收紧的文件里，
 * 然后把它打在屏幕上一次，让人自己抄进密码管理器。
 *
 * 用法：
 *   node scripts/set-offsite-pass.mjs                 生成新口令（20 位，分 4 组）
 *   node scripts/set-offsite-pass.mjs --pass <口令>    用自己指定的口令
 *   node scripts/set-offsite-pass.mjs --show           只看当前口令（调试/抄写用）
 *
 * 输出文件：<dsh-home>/state/dsh-fish-xinhai/offsite.pass（仅当前用户可读）
 */

import { randomInt } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const passFile = join(dshHome, 'state', 'dsh-fish-xinhai', 'offsite.pass')

const argv = process.argv.slice(2)
const passIdx = argv.indexOf('--pass')
const show = argv.includes('--show')

// 去掉容易看错的 0/O/1/I/l
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'
function generate() {
  const groups = []
  for (let g = 0; g < 4; g++) {
    let s = ''
    for (let i = 0; i < 5; i++) s += ALPHABET[randomInt(ALPHABET.length)]
    groups.push(s)
  }
  return groups.join('-')
}

function restrict(file) {
  if (process.platform !== 'win32') {
    chmodSync(file, 0o600)
    return
  }
  const user = process.env.USERNAME
  const res = spawnSync('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], { encoding: 'utf8' })
  return res.status === 0
}

if (show) {
  if (!existsSync(passFile)) {
    console.log(`还没有口令文件：${passFile}`)
    process.exit(0)
  }
  console.log(`当前口令（${passFile}）：`)
  console.log(readFileSync(passFile, 'utf8').split(/\r?\n/)[0].trim())
  process.exit(0)
}

const password = passIdx >= 0 ? String(argv[passIdx + 1] ?? '').trim() : generate()
if (password.length < 12) {
  console.error('口令太短（至少 12 位）——异地备份的钥匙，别图省事')
  process.exit(1)
}

mkdirSync(dirname(passFile), { recursive: true })
writeFileSync(passFile, password + '\n', 'utf8')
const aclOk = restrict(passFile)

console.log('口令已写入：' + passFile + (aclOk ? '（权限已收紧到当前用户）' : '（权限收紧失败，自己看一眼文件权限）'))
console.log('')
console.log('  口令：' + password)
console.log('')
console.log('现在把它抄进密码管理器，或写在纸上收好。本机盘坏了的时候，')
console.log('这串是你唯一的钥匙——丢了它，网盘上那份加密备份就永远打不开。')
