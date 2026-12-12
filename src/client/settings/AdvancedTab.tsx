/**
 * 设置页「连接与高级」标签：可视化编辑全部热更新配置项
 * （proxyUrl、agyCliPath、resumeSessions、showComposerQuota、idleRecycleMs、cancelGraceMs）
 * 及官方 CLI 会话磁盘维护（查看占用 / 压缩冗余 / 清理旧会话）。
 */
import React from 'react'
import { Button, Card, ConfirmButton, Field, Notice, SwitchRow, TextInput } from 'dsh-provider-ui'
import type { StorageMaintenanceAction, StorageStatsResult } from '../../shared/rpc-contract.js'
import type { TranslateFn } from '../i18n.js'
import type { AntigravityClientApi } from '../remote.js'

export interface AdvancedSettingsDraft {
  proxyUrl: string
  agyCliPath: string
  resumeSessions: boolean
  showComposerQuota: boolean
  idleRecycleMs: string
  cancelGraceMs: string
}

export function extractAdvancedSettings(value: Record<string, unknown> | undefined): AdvancedSettingsDraft {
  const idleRaw = typeof value?.idleRecycleMs === 'number' && Number.isFinite(value.idleRecycleMs)
    ? String(Math.trunc(value.idleRecycleMs))
    : '900000'
  const graceRaw = typeof value?.cancelGraceMs === 'number' && Number.isFinite(value.cancelGraceMs)
    ? String(Math.trunc(value.cancelGraceMs))
    : '30000'
  return {
    proxyUrl: typeof value?.proxyUrl === 'string' ? value.proxyUrl : '',
    agyCliPath: typeof value?.agyCliPath === 'string' ? value.agyCliPath : '',
    resumeSessions: value?.resumeSessions !== false,
    showComposerQuota: value?.showComposerQuota !== false,
    idleRecycleMs: idleRaw,
    cancelGraceMs: graceRaw,
  }
}

export function sameAdvancedSettings(a: AdvancedSettingsDraft, b: AdvancedSettingsDraft): boolean {
  return (
    a.proxyUrl.trim() === b.proxyUrl.trim()
    && a.agyCliPath.trim() === b.agyCliPath.trim()
    && a.resumeSessions === b.resumeSessions
    && a.showComposerQuota === b.showComposerQuota
    && a.idleRecycleMs.trim() === b.idleRecycleMs.trim()
    && a.cancelGraceMs.trim() === b.cancelGraceMs.trim()
  )
}

export function parseBoundedInt(raw: string, min: number, max: number): number | undefined {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const num = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(num) || num < min || num > max) return undefined
  return num
}

export function AdvancedTab({
  draft,
  disabled,
  onChange,
  api,
  active,
  t,
}: {
  draft: AdvancedSettingsDraft
  disabled: boolean
  onChange: (next: AdvancedSettingsDraft) => void
  api?: AntigravityClientApi
  active?: boolean
  t: TranslateFn
}) {
  const idleValid = parseBoundedInt(draft.idleRecycleMs, 0, 3_600_000) !== undefined
  const graceValid = parseBoundedInt(draft.cancelGraceMs, 0, 60_000) !== undefined
  const [storage, setStorage] = React.useState<StorageStatsResult | null>(null)
  const [storageBusy, setStorageBusy] = React.useState<'idle' | 'loading' | StorageMaintenanceAction>('idle')
  const storageLoadedRef = React.useRef(false)
  const storageDirtyRef = React.useRef(false)
  const storageReqRef = React.useRef(0)
  const aliveRef = React.useRef(true)
  const activeRef = React.useRef(Boolean(active))
  activeRef.current = Boolean(active)

  React.useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  const loadStorage = React.useCallback(async () => {
    if (!api) return
    const reqId = ++storageReqRef.current
    setStorageBusy('loading')
    try {
      const next = await api.getStorageStats()
      if (aliveRef.current && reqId === storageReqRef.current) setStorage(next)
    } catch (error) {
      if (aliveRef.current && reqId === storageReqRef.current) {
        setStorage({
          status: 'error',
          count: 0,
          totalSize: '0 B',
          message: error instanceof Error ? error.message : String(error),
        })
      }
    } finally {
      if (aliveRef.current && reqId === storageReqRef.current) setStorageBusy('idle')
    }
  }, [api])

  const runMaintenance = React.useCallback(async (action: StorageMaintenanceAction) => {
    if (!api) return
    const reqId = ++storageReqRef.current
    setStorageBusy(action)
    try {
      const next = await api.maintainStorage(action)
      if (aliveRef.current && reqId === storageReqRef.current) setStorage(next)
    } catch (error) {
      if (aliveRef.current && reqId === storageReqRef.current) {
        setStorage({
          status: 'error',
          count: 0,
          totalSize: '0 B',
          message: error instanceof Error ? error.message : String(error),
        })
      }
    } finally {
      if (aliveRef.current && reqId === storageReqRef.current) setStorageBusy('idle')
    }
  }, [api])

  // 独立监听账号切换（不受 active 影响），确保 keepMounted 后台切号也能失效旧存储统计并在切回时重拉。
  React.useEffect(() => {
    if (!api) return
    return api.subscribeAccountChanged(() => {
      storageDirtyRef.current = true
      storageReqRef.current += 1
      if (aliveRef.current) {
        setStorage(null)
        setStorageBusy('idle')
      }
      if (activeRef.current) {
        storageLoadedRef.current = true
        storageDirtyRef.current = false
        void loadStorage()
      }
    })
  }, [api, loadStorage])

  React.useEffect(() => {
    if (!api || !active) return
    if (!storageLoadedRef.current || storageDirtyRef.current) {
      storageLoadedRef.current = true
      storageDirtyRef.current = false
      void loadStorage()
    }
  }, [api, active, loadStorage])

  return (
    <div style={{ display: 'grid', gap: '12px' }}>
      <span className="dpui-muted">{t('advanced.hint')}</span>

      <Field label={t('advanced.proxyUrl.label')} description={t('advanced.proxyUrl.desc')}>
        <TextInput
          type="text"
          disabled={disabled}
          placeholder={t('advanced.proxyUrl.placeholder')}
          value={draft.proxyUrl}
          onChange={(e) => onChange({ ...draft, proxyUrl: e.target.value })}
        />
      </Field>

      <Field label={t('advanced.agyCliPath.label')}>
        <TextInput
          type="text"
          disabled={disabled}
          placeholder={t('advanced.agyCliPath.placeholder')}
          value={draft.agyCliPath}
          onChange={(e) => onChange({ ...draft, agyCliPath: e.target.value })}
        />
      </Field>

      <SwitchRow
        label={t('advanced.resumeSessions.label')}
        description={t('advanced.resumeSessions.desc')}
        checked={draft.resumeSessions}
        disabled={disabled}
        onChange={(checked) => onChange({ ...draft, resumeSessions: checked })}
      />

      <SwitchRow
        label={t('advanced.showComposerQuota.label')}
        description={t('advanced.showComposerQuota.desc')}
        checked={draft.showComposerQuota}
        disabled={disabled}
        onChange={(checked) => onChange({ ...draft, showComposerQuota: checked })}
      />

      <div className="dpui-grid-2">
        <Field
          label={t('advanced.idleRecycleMs.label')}
          description={t('advanced.idleRecycleMs.desc')}
          error={!idleValid ? t('advanced.invalidRange') : undefined}
        >
          <TextInput
            type="number"
            min={0}
            max={3_600_000}
            step={60_000}
            disabled={disabled}
            aria-invalid={!idleValid}
            value={draft.idleRecycleMs}
            onChange={(e) => onChange({ ...draft, idleRecycleMs: e.target.value })}
          />
        </Field>

        <Field
          label={t('advanced.cancelGraceMs.label')}
          description={t('advanced.cancelGraceMs.desc')}
          error={!graceValid ? t('advanced.invalidRange') : undefined}
        >
          <TextInput
            type="number"
            min={0}
            max={60_000}
            step={1_000}
            disabled={disabled}
            aria-invalid={!graceValid}
            value={draft.cancelGraceMs}
            onChange={(e) => onChange({ ...draft, cancelGraceMs: e.target.value })}
          />
        </Field>
      </div>

      {api ? (
        <Card aria-label={t('advanced.storage.title')}>
          <div style={{ display: 'grid', gap: '8px' }}>
            <div style={{ fontWeight: 600 }}>{t('advanced.storage.title')}</div>
            <span className="dpui-muted">{t('advanced.storage.desc')}</span>
            {storageBusy === 'loading' && !storage ? (
              <span className="dpui-muted">{t('advanced.storage.loading')}</span>
            ) : storage?.status === 'error' ? (
              <Notice kind="error">{storage.message || '读取失败'}</Notice>
            ) : storage ? (
              <div style={{ display: 'grid', gap: '4px' }}>
                <div>
                  {storage.backupsSize
                    ? t('advanced.storage.summaryWithBackups', {
                        count: storage.count,
                        size: storage.totalSize,
                        backups: storage.backupsSize,
                      })
                    : t('advanced.storage.summary', { count: storage.count, size: storage.totalSize })}
                </div>
                {storage.message ? <Notice kind="ok">{storage.message}</Notice> : null}
              </div>
            ) : null}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
              <Button disabled={storageBusy !== 'idle'} onClick={() => { void loadStorage() }}>
                {t('advanced.storage.refresh')}
              </Button>
              <Button disabled={storageBusy !== 'idle'} onClick={() => { void runMaintenance('compact') }}>
                {storageBusy === 'compact' ? t('advanced.storage.compacting') : t('advanced.storage.compact')}
              </Button>
              <ConfirmButton
                label={storageBusy === 'clean-old' ? t('advanced.storage.cleaning') : t('advanced.storage.cleanOld')}
                confirmLabel={t('advanced.storage.confirmCleanOld')}
                disabled={storageBusy !== 'idle'}
                onConfirm={() => { void runMaintenance('clean-old') }}
              />
            </div>
          </div>
        </Card>
      ) : null}
    </div>
  )
}
