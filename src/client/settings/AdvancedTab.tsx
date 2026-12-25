/**
 * 设置页「连接与高级」标签（适配 `dsh-provider-ui@1.2.3` `SettingsGroup` + `SettingsRow` + `Switch`）。
 */

import {
  Button,
  ConfirmButton,
  Notice,
  Row,
  SettingsGroup,
  SettingsRow,
  Stack,
  Switch,
  TextInput,
} from 'dsh-provider-ui'
import React from 'react'
import { errorMessage } from '../../shared/guards.js'
import type { StorageMaintenanceAction, StorageStatsResult } from '../../shared/rpc-contract.js'
import { resolveLocalizedMessage, type TranslateFn } from '../i18n.js'
import type { AntigravityClientApi } from '../remote.js'

export interface AdvancedSettingsDraft {
  proxyUrl: string
  agyCliPath: string
  resumeSessions: boolean
  showComposerQuota: boolean
  enableNativeImageGeneration: boolean
  idleRecycleMs: string
  cancelGraceMs: string
}

export function extractAdvancedSettings(value: Record<string, unknown> | undefined): AdvancedSettingsDraft {
  const idleRaw =
    typeof value?.idleRecycleMs === 'number' && Number.isFinite(value.idleRecycleMs)
      ? String(Math.trunc(value.idleRecycleMs))
      : '900000'
  const graceRaw =
    typeof value?.cancelGraceMs === 'number' && Number.isFinite(value.cancelGraceMs)
      ? String(Math.trunc(value.cancelGraceMs))
      : '30000'
  return {
    proxyUrl: typeof value?.proxyUrl === 'string' ? value.proxyUrl : '',
    agyCliPath: typeof value?.agyCliPath === 'string' ? value.agyCliPath : '',
    resumeSessions: value?.resumeSessions !== false,
    showComposerQuota: value?.showComposerQuota !== false,
    enableNativeImageGeneration: value?.enableNativeImageGeneration === true,
    idleRecycleMs: idleRaw,
    cancelGraceMs: graceRaw,
  }
}

export function sameAdvancedSettings(a: AdvancedSettingsDraft, b: AdvancedSettingsDraft): boolean {
  return (
    a.proxyUrl.trim() === b.proxyUrl.trim() &&
    a.agyCliPath.trim() === b.agyCliPath.trim() &&
    a.resumeSessions === b.resumeSessions &&
    a.showComposerQuota === b.showComposerQuota &&
    a.enableNativeImageGeneration === b.enableNativeImageGeneration &&
    a.idleRecycleMs.trim() === b.idleRecycleMs.trim() &&
    a.cancelGraceMs.trim() === b.cancelGraceMs.trim()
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
    return () => {
      aliveRef.current = false
    }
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
          message: errorMessage(error),
        })
      }
    } finally {
      if (aliveRef.current && reqId === storageReqRef.current) setStorageBusy('idle')
    }
  }, [api])

  const runMaintenance = React.useCallback(
    async (action: StorageMaintenanceAction) => {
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
            message: errorMessage(error),
          })
        }
      } finally {
        if (aliveRef.current && reqId === storageReqRef.current) setStorageBusy('idle')
      }
    },
    [api],
  )

  React.useEffect(() => {
    if (!api) return
    if (active && (!storageLoadedRef.current || storageDirtyRef.current)) {
      storageLoadedRef.current = true
      storageDirtyRef.current = false
      void loadStorage()
    }
  }, [active, api, loadStorage])

  React.useEffect(() => {
    if (!api) return
    return api.subscribeAccountChanged(() => {
      if (activeRef.current) {
        storageLoadedRef.current = true
        storageDirtyRef.current = false
        void loadStorage()
      } else {
        storageDirtyRef.current = true
      }
    })
  }, [api, loadStorage])

  return (
    <Stack gap="16px">
      <SettingsGroup title={t('advanced.group.connection')}>
        <SettingsRow
          title={t('advanced.proxyUrl.label')}
          controlWidth="wide"
          disabled={disabled}
          control={
            <TextInput
              type="text"
              aria-label={t('advanced.proxyUrl.label')}
              disabled={disabled}
              placeholder={t('advanced.proxyUrl.placeholder')}
              value={draft.proxyUrl}
              onChange={(e) => onChange({ ...draft, proxyUrl: e.target.value })}
            />
          }
        />
        <SettingsRow
          title={t('advanced.agyCliPath.label')}
          controlWidth="wide"
          disabled={disabled}
          control={
            <TextInput
              type="text"
              aria-label={t('advanced.agyCliPath.label')}
              disabled={disabled}
              placeholder={t('advanced.agyCliPath.placeholder')}
              value={draft.agyCliPath}
              onChange={(e) => onChange({ ...draft, agyCliPath: e.target.value })}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={t('advanced.group.behavior')}>
        <SettingsRow
          title={t('advanced.resumeSessions.label')}
          disabled={disabled}
          control={
            <Switch
              aria-label={t('advanced.resumeSessions.label')}
              checked={draft.resumeSessions}
              disabled={disabled}
              onChange={(checked) => onChange({ ...draft, resumeSessions: checked })}
            />
          }
        />
        <SettingsRow
          title={t('advanced.showComposerQuota.label')}
          disabled={disabled}
          control={
            <Switch
              aria-label={t('advanced.showComposerQuota.label')}
              checked={draft.showComposerQuota}
              disabled={disabled}
              onChange={(checked) => onChange({ ...draft, showComposerQuota: checked })}
            />
          }
        />
        <SettingsRow
          title={t('advanced.enableNativeImageGeneration.label')}
          disabled={disabled}
          control={
            <Switch
              aria-label={t('advanced.enableNativeImageGeneration.label')}
              checked={draft.enableNativeImageGeneration}
              disabled={disabled}
              onChange={(checked) => onChange({ ...draft, enableNativeImageGeneration: checked })}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={t('advanced.group.timeouts')}>
        <SettingsRow
          title={t('advanced.idleRecycleMs.label')}
          note={!idleValid ? t('advanced.invalidRange') : undefined}
          noteTone="warn"
          disabled={disabled}
          control={
            <TextInput
              type="number"
              aria-label={t('advanced.idleRecycleMs.label')}
              min={0}
              max={3_600_000}
              step={60_000}
              disabled={disabled}
              aria-invalid={!idleValid}
              value={draft.idleRecycleMs}
              onChange={(e) => onChange({ ...draft, idleRecycleMs: e.target.value })}
            />
          }
        />
        <SettingsRow
          title={t('advanced.cancelGraceMs.label')}
          note={!graceValid ? t('advanced.invalidRange') : undefined}
          noteTone="warn"
          disabled={disabled}
          control={
            <TextInput
              type="number"
              aria-label={t('advanced.cancelGraceMs.label')}
              min={0}
              max={60_000}
              step={1_000}
              disabled={disabled}
              aria-invalid={!graceValid}
              value={draft.cancelGraceMs}
              onChange={(e) => onChange({ ...draft, cancelGraceMs: e.target.value })}
            />
          }
        />
      </SettingsGroup>

      {api ? (
        <SettingsGroup title={t('advanced.storage.title')}>
          <SettingsRow title={t('advanced.storage.title')} layout="block">
            <Stack gap="8px">
              {storageBusy === 'loading' && !storage ? (
                <span className="dp2-field-description">{t('advanced.storage.loading')}</span>
              ) : storage?.status === 'error' ? (
                <Notice kind="error">{resolveLocalizedMessage(t, storage) || t('advanced.storage.readFailed')}</Notice>
              ) : storage ? (
                <Stack gap="4px">
                  <span>
                    {storage.backupsSize
                      ? t('advanced.storage.summaryWithBackups', {
                          count: storage.count,
                          size: storage.totalSize,
                          backups: storage.backupsSize,
                        })
                      : t('advanced.storage.summary', { count: storage.count, size: storage.totalSize })}
                  </span>
                  {resolveLocalizedMessage(t, storage) ? (
                    <Notice kind="ok">{resolveLocalizedMessage(t, storage)}</Notice>
                  ) : null}
                </Stack>
              ) : null}
              <Row gap="8px" wrap>
                <Button
                  disabled={storageBusy !== 'idle'}
                  onClick={() => {
                    void loadStorage()
                  }}
                >
                  {t('advanced.storage.refresh')}
                </Button>
                <Button
                  disabled={storageBusy !== 'idle'}
                  onClick={() => {
                    void runMaintenance('compact')
                  }}
                >
                  {storageBusy === 'compact' ? t('advanced.storage.compacting') : t('advanced.storage.compact')}
                </Button>
                <ConfirmButton
                  label={storageBusy === 'clean-old' ? t('advanced.storage.cleaning') : t('advanced.storage.cleanOld')}
                  confirmLabel={t('advanced.storage.confirmCleanOld')}
                  disabled={storageBusy !== 'idle'}
                  onConfirm={() => {
                    void runMaintenance('clean-old')
                  }}
                />
              </Row>
            </Stack>
          </SettingsRow>
        </SettingsGroup>
      ) : null}
    </Stack>
  )
}
