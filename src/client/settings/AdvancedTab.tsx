/**
 * 设置页「连接与高级」标签（全面适配 `dsh-provider-ui@1.5.0`：
 * `useOptimisticSettings` 乐观即时更新 + `useCommittedInput` CJK 安全输入 + `SettingsRow` 行内 `busy` / `error` / `onRetry`）。
 */

import {
  Button,
  Card,
  ConfirmButton,
  Notice,
  type OptimisticSettingsState,
  Row,
  SettingsGroup,
  SettingsRow,
  Stack,
  Switch,
  Text,
  TextInput,
  useCommittedInput,
} from 'dsh-provider-ui'
import React from 'react'
import { errorMessage } from '../../shared/guards.js'
import type { StorageMaintenanceAction, StorageStatsResult } from '../../shared/rpc-contract.js'
import type { AntigravitySettingsValues } from '../hooks.js'
import { resolveLocalizedMessage, type TranslateFn } from '../i18n.js'
import type { AntigravityClientApi } from '../remote.js'

export function parseBoundedInt(raw: string, min: number, max: number): number | undefined {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const num = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(num) || num < min || num > max) return undefined
  return num
}

function formatRowError(error: unknown): string | undefined {
  if (!error) return undefined
  return errorMessage(error)
}

function useBoundedIntInput(value: number, min: number, max: number, onCommit: (next: number) => void) {
  const committedStr = String(value)
  const [invalidDraft, setInvalidDraft] = React.useState<{ base: string; text: string } | null>(null)
  const activeInvalid = invalidDraft?.base === committedStr ? invalidDraft.text : null

  const input = useCommittedInput({
    value: activeInvalid ?? committedStr,
    trim: true,
    onCommit: (raw) => {
      const parsed = parseBoundedInt(raw, min, max)
      if (parsed === undefined) {
        setInvalidDraft({ base: committedStr, text: raw })
        return
      }
      setInvalidDraft(null)
      if (parsed !== value) onCommit(parsed)
    },
  })

  const valid = parseBoundedInt(input.value, min, max) !== undefined

  const onKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing && activeInvalid !== null) {
        event.preventDefault()
        input.revert()
        setInvalidDraft(null)
        return
      }
      input.inputProps.onKeyDown(event)
    },
    [input, activeInvalid],
  )

  return {
    valid,
    inputProps: {
      ...input.inputProps,
      onKeyDown,
    },
  }
}

export function AdvancedTab({
  settings,
  disabled,
  api,
  active,
  t,
}: {
  settings: OptimisticSettingsState<AntigravitySettingsValues>
  disabled: boolean
  api?: AntigravityClientApi
  active?: boolean
  t: TranslateFn
}) {
  const proxyInput = useCommittedInput({
    value: settings.value.proxyUrl,
    trim: true,
    onCommit: (next) => {
      void settings.setField('proxyUrl', next)
    },
  })

  const cliPathInput = useCommittedInput({
    value: settings.value.agyCliPath,
    trim: true,
    onCommit: (next) => {
      void settings.setField('agyCliPath', next)
    },
  })

  const idleInput = useBoundedIntInput(settings.value.idleRecycleMs, 0, 3_600_000, (next) => {
    void settings.setField('idleRecycleMs', next)
  })

  const graceInput = useBoundedIntInput(settings.value.cancelGraceMs, 0, 60_000, (next) => {
    void settings.setField('cancelGraceMs', next)
  })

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
          busy={settings.isPending('proxyUrl')}
          error={formatRowError(settings.errorOf('proxyUrl'))}
          onRetry={() => {
            void settings.retry('proxyUrl')
          }}
          control={
            <TextInput
              type="text"
              aria-label={t('advanced.proxyUrl.label')}
              disabled={disabled}
              placeholder={t('advanced.proxyUrl.placeholder')}
              {...proxyInput.inputProps}
            />
          }
        />
        <SettingsRow
          title={t('advanced.agyCliPath.label')}
          controlWidth="wide"
          disabled={disabled}
          busy={settings.isPending('agyCliPath')}
          error={formatRowError(settings.errorOf('agyCliPath'))}
          onRetry={() => {
            void settings.retry('agyCliPath')
          }}
          control={
            <TextInput
              type="text"
              aria-label={t('advanced.agyCliPath.label')}
              disabled={disabled}
              placeholder={t('advanced.agyCliPath.placeholder')}
              {...cliPathInput.inputProps}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={t('advanced.group.behavior')}>
        <SettingsRow
          title={t('advanced.resumeSessions.label')}
          disabled={disabled}
          busy={settings.isPending('resumeSessions')}
          error={formatRowError(settings.errorOf('resumeSessions'))}
          onRetry={() => {
            void settings.retry('resumeSessions')
          }}
          control={
            <Switch
              aria-label={t('advanced.resumeSessions.label')}
              checked={settings.value.resumeSessions}
              disabled={disabled}
              onChange={(checked) => {
                void settings.setField('resumeSessions', checked)
              }}
            />
          }
        />
        <SettingsRow
          title={t('advanced.showComposerQuota.label')}
          disabled={disabled}
          busy={settings.isPending('showComposerQuota')}
          error={formatRowError(settings.errorOf('showComposerQuota'))}
          onRetry={() => {
            void settings.retry('showComposerQuota')
          }}
          control={
            <Switch
              aria-label={t('advanced.showComposerQuota.label')}
              checked={settings.value.showComposerQuota}
              disabled={disabled}
              onChange={(checked) => {
                void settings.setField('showComposerQuota', checked)
              }}
            />
          }
        />
        <SettingsRow
          title={t('advanced.enableNativeImageGeneration.label')}
          disabled={disabled}
          busy={settings.isPending('enableNativeImageGeneration')}
          error={formatRowError(settings.errorOf('enableNativeImageGeneration'))}
          onRetry={() => {
            void settings.retry('enableNativeImageGeneration')
          }}
          control={
            <Switch
              aria-label={t('advanced.enableNativeImageGeneration.label')}
              checked={settings.value.enableNativeImageGeneration}
              disabled={disabled}
              onChange={(checked) => {
                void settings.setField('enableNativeImageGeneration', checked)
              }}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={t('advanced.group.timeouts')}>
        <SettingsRow
          title={t('advanced.idleRecycleMs.label')}
          note={!idleInput.valid ? t('advanced.invalidRange') : undefined}
          noteTone="error"
          disabled={disabled}
          busy={settings.isPending('idleRecycleMs')}
          error={formatRowError(settings.errorOf('idleRecycleMs'))}
          onRetry={() => {
            void settings.retry('idleRecycleMs')
          }}
          control={
            <TextInput
              type="number"
              aria-label={t('advanced.idleRecycleMs.label')}
              min={0}
              max={3_600_000}
              step={60_000}
              disabled={disabled}
              aria-invalid={!idleInput.valid}
              {...idleInput.inputProps}
            />
          }
        />
        <SettingsRow
          title={t('advanced.cancelGraceMs.label')}
          note={!graceInput.valid ? t('advanced.invalidRange') : undefined}
          noteTone="error"
          disabled={disabled}
          busy={settings.isPending('cancelGraceMs')}
          error={formatRowError(settings.errorOf('cancelGraceMs'))}
          onRetry={() => {
            void settings.retry('cancelGraceMs')
          }}
          control={
            <TextInput
              type="number"
              aria-label={t('advanced.cancelGraceMs.label')}
              min={0}
              max={60_000}
              step={1_000}
              disabled={disabled}
              aria-invalid={!graceInput.valid}
              {...graceInput.inputProps}
            />
          }
        />
      </SettingsGroup>

      {api ? (
        <SettingsGroup title={t('advanced.storage.title')}>
          <Card>
            <Stack gap="8px">
              {storageBusy === 'loading' && !storage ? (
                <Text size="xs" tone="muted">
                  {t('advanced.storage.loading')}
                </Text>
              ) : storage?.status === 'error' ? (
                storage.messageKey === 'rpc.storage.accountMissing' ? (
                  <Text size="xs" tone="muted">
                    {resolveLocalizedMessage(t, storage)}
                  </Text>
                ) : (
                  <Notice kind="error">
                    {resolveLocalizedMessage(t, storage) || t('advanced.storage.readFailed')}
                  </Notice>
                )
              ) : storage ? (
                <Stack gap="4px">
                  <Text size="sm">
                    {storage.backupsSize
                      ? t('advanced.storage.summaryWithBackups', {
                          count: storage.count,
                          size: storage.totalSize,
                          backups: storage.backupsSize,
                        })
                      : t('advanced.storage.summary', { count: storage.count, size: storage.totalSize })}
                  </Text>
                  {resolveLocalizedMessage(t, storage) ? (
                    <Notice kind="ok">{resolveLocalizedMessage(t, storage)}</Notice>
                  ) : null}
                </Stack>
              ) : null}
              <Row gap="8px" wrap>
                <Button
                  loading={storageBusy === 'loading'}
                  disabled={storageBusy !== 'idle'}
                  onClick={() => {
                    void loadStorage()
                  }}
                >
                  {t('advanced.storage.refresh')}
                </Button>
                <Button
                  loading={storageBusy === 'compact'}
                  disabled={storageBusy !== 'idle' || storage?.messageKey === 'rpc.storage.accountMissing'}
                  onClick={() => {
                    void runMaintenance('compact')
                  }}
                >
                  {storageBusy === 'compact' ? t('advanced.storage.compacting') : t('advanced.storage.compact')}
                </Button>
                <ConfirmButton
                  label={storageBusy === 'clean-old' ? t('advanced.storage.cleaning') : t('advanced.storage.cleanOld')}
                  confirmLabel={t('advanced.storage.confirmCleanOld')}
                  disabled={storageBusy !== 'idle' || storage?.messageKey === 'rpc.storage.accountMissing'}
                  onConfirm={() => {
                    void runMaintenance('clean-old')
                  }}
                />
              </Row>
            </Stack>
          </Card>
        </SettingsGroup>
      ) : null}
    </Stack>
  )
}
