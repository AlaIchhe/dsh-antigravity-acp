import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import enLocale from '../locale/en.json' with { type: 'json' }
import zhLocale from '../locale/zh.json' with { type: 'json' }
import { createStaticTranslator, resolveLocalizedMessage } from '../src/client/i18n.js'
import {
  parseAccountsResult,
  parseInstallCliResult,
  parseQuotaSnapshot,
  parseStorageStatsResult,
} from '../src/shared/rpc-contract.js'

describe('i18n parity, localized RPC contracts & release notes script', () => {
  it('locale/en.json and locale/zh.json keep identical meta and ui key sets', () => {
    expect(Object.keys(enLocale.meta).sort()).toEqual(Object.keys(zhLocale.meta).sort())
    expect(Object.keys(enLocale.ui).sort()).toEqual(Object.keys(zhLocale.ui).sort())
    for (const [key, val] of Object.entries(enLocale.ui)) {
      expect(typeof val, `en.ui.${key}`).toBe('string')
      expect(val.trim().length, `en.ui.${key} non-empty`).toBeGreaterThan(0)
    }
    for (const [key, val] of Object.entries(zhLocale.ui)) {
      expect(typeof val, `zh.ui.${key}`).toBe('string')
      expect(val.trim().length, `zh.ui.${key} non-empty`).toBeGreaterThan(0)
    }
  })

  it('strict RPC parsers preserve valid messageKey/messageParams and reject malformed values', () => {
    const accounts = parseAccountsResult({
      accounts: [],
      activeAccountId: 'primary',
      auth: {
        phase: 'waiting',
        message: '中文兜底',
        messageKey: 'rpc.auth.waitingManual',
      },
      cliInstalled: true,
      message: '已删除账号「Work」',
      messageKey: 'rpc.accounts.removed',
      messageParams: { name: 'Work' },
    })
    expect(accounts.auth.messageKey).toBe('rpc.auth.waitingManual')
    expect(accounts.messageKey).toBe('rpc.accounts.removed')
    expect(accounts.messageParams).toEqual({ name: 'Work' })

    const install = parseInstallCliResult({
      installed: true,
      message: '已安装官方 CLI 1.6.4（/bin/agy）',
      messageKey: 'rpc.cli.installed',
      messageParams: { version: '1.6.4', path: '/bin/agy' },
    })
    expect(install.messageKey).toBe('rpc.cli.installed')
    expect(install.messageParams).toEqual({ version: '1.6.4', path: '/bin/agy' })

    const storage = parseStorageStatsResult({
      status: 'error',
      count: 0,
      totalSize: '0 B',
      message: '未找到官方 agy CLI',
      messageKey: 'rpc.storage.cliMissing',
    })
    expect(storage.messageKey).toBe('rpc.storage.cliMissing')

    const quota = parseQuotaSnapshot({
      status: 'error',
      updatedAt: '2026-12-25T00:00:00.000Z',
      groups: [],
      error: {
        code: 'cli-missing',
        message: '未找到官方 agy CLI',
        messageKey: 'rpc.quota.cliMissing',
      },
    })
    expect(quota.error?.messageKey).toBe('rpc.quota.cliMissing')

    expect(() =>
      parseInstallCliResult({
        installed: true,
        message: 'ok',
        messageKey: 'rpc.cli.installed',
        messageParams: { nested: { bad: true } },
      }),
    ).toThrow(TypeError)

    expect(() =>
      parseInstallCliResult({
        installed: true,
        message: 'ok',
        messageKey: 'rpc.cli.installed',
        messageParams: { count: Number.NaN },
      }),
    ).toThrow(TypeError)
  })

  it('resolveLocalizedMessage renders zh/en dictionaries and gracefully falls back to raw message', () => {
    const tEn = createStaticTranslator('en')
    const tZh = createStaticTranslator('zh')

    expect(
      resolveLocalizedMessage(tEn, {
        message: '已删除账号「Work」',
        messageKey: 'rpc.accounts.removed',
        messageParams: { name: 'Work' },
      }),
    ).toBe('Deleted account "Work".')

    expect(
      resolveLocalizedMessage(tZh, {
        message: 'fallback',
        messageKey: 'rpc.accounts.removed',
        messageParams: { name: 'Work' },
      }),
    ).toBe('已删除账号「Work」')

    expect(
      resolveLocalizedMessage(tEn, {
        message: 'Raw upstream error',
        messageKey: 'rpc.unknown.futureKey',
      }),
    ).toBe('Raw upstream error')

    expect(resolveLocalizedMessage(tEn, undefined, 'Default fallback')).toBe('Default fallback')
  })

  it('extract-release-notes script extracts matching version section from docs/changelog.md', () => {
    const scriptPath = resolve(process.cwd(), 'scripts/extract-release-notes.mjs')
    const run = (version: string) =>
      spawnSync(process.execPath, [scriptPath, version], { encoding: 'utf8', cwd: process.cwd() })

    const v252 = run('v2.5.2')
    expect(v252.status).toBe(0)
    expect(v252.stdout).toContain('## 2.5.2')
    expect(v252.stdout).toContain('dsh-live-compact')
    expect(v252.stdout).not.toContain('## 2.5.1')

    const v251 = run('2.5.1')
    expect(v251.status).toBe(0)
    expect(v251.stdout).toContain('## 2.5.1')

    const missing = run('v99.99.99')
    expect(missing.status).toBe(0)
    expect(missing.stdout.trim()).toBe('')
  })
})
