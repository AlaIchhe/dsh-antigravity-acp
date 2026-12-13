/**
 * Antigravity ACP 设置卡片（账号 / 模型 / 连接与高级 三分页）。
 *
 * - 兼容带前缀的设置命名空间（如 `include:llm-antigravity-acp` 与 `llm-antigravity-acp`）；
 * - 切账号后自动联动刷新模型目录；隐藏账号分页时停止后台额度请求；
 * - 经 `remote.settings.mutate` 原子提交 `hiddenModels` 与全部热更新高级配置。
 */
import React from 'react'
import { DirtyBar, Notice, ProviderShell } from 'dsh-provider-ui'
import { canonicalHiddenModels, sameHiddenModels } from '../../shared/model-groups.js'
import { SETTINGS_ENTRY_ID, matchSettingsNamespace } from '../../shared/rpc-contract.js'
import type { ModelRowView, SettingsNamespaceLike } from '../../shared/rpc-contract.js'
import { useClientTranslator } from '../i18n.js'
import type { ClientLocaleServiceLike } from '../i18n.js'
import { unwrapEnvelope } from '../remote.js'
import type { AntigravityClientApi, ClientContextLike } from '../remote.js'
import { AccountsTab } from './AccountsTab.js'
import {
  AdvancedTab,
  extractAdvancedSettings,
  parseBoundedInt,
  sameAdvancedSettings,
} from './AdvancedTab.js'
import type { AdvancedSettingsDraft } from './AdvancedTab.js'
import { ModelsTab } from './ModelsTab.js'

export { matchSettingsNamespace }
export type SettingsNamespace = SettingsNamespaceLike

interface SettingsDocument {
  writable?: boolean
  namespaces?: SettingsNamespace[]
}

function isMatchingNamespaceId(ns: string | undefined, activeNs: string | null): boolean {
  if (!ns) return true
  if (activeNs && ns === activeNs) return true
  return ns === SETTINGS_ENTRY_ID || ns.endsWith(`:${SETTINGS_ENTRY_ID}`)
}

const DEFAULT_ADVANCED = extractAdvancedSettings(undefined)

export function AntigravitySettingsCard({
  remote,
  api,
  locale,
}: {
  remote: ClientContextLike['remote']
  api: AntigravityClientApi
  locale?: ClientLocaleServiceLike
}) {
  const t = useClientTranslator(locale)
  const [tab, setTab] = React.useState<'account' | 'models' | 'advanced'>('account')
  const [models, setModels] = React.useState<ModelRowView[]>([])
  const [refreshingModels, setRefreshingModels] = React.useState(false)
  const [matchedNs, setMatchedNs] = React.useState<string | null>(null)
  const [revision, setRevision] = React.useState<number | null>(null)
  const [writable, setWritable] = React.useState(false)
  const [settingsLoaded, setSettingsLoaded] = React.useState(false)
  const [draft, setDraft] = React.useState<string[]>([])
  const [advBaseline, setAdvBaseline] = React.useState<AdvancedSettingsDraft>(DEFAULT_ADVANCED)
  const [advDraft, setAdvDraft] = React.useState<AdvancedSettingsDraft>(DEFAULT_ADVANCED)
  const [saving, setSaving] = React.useState(false)
  const [modelsError, setModelsError] = React.useState<string | null>(null)
  const [status, setStatus] = React.useState<{ kind: 'ok' | 'error' | 'busy'; text: string } | null>(null)
  const alive = React.useRef(true)
  const baselineRef = React.useRef<string[]>([])
  const desiredHiddenRef = React.useRef<string[]>([])
  const hiddenFlushingRef = React.useRef(false)
  const modelsReqRef = React.useRef(0)
  const advBaselineRef = React.useRef<AdvancedSettingsDraft>(DEFAULT_ADVANCED)
  const matchedNsRef = React.useRef<string | null>(null)
  const revisionRef = React.useRef<number | null>(null)
  const writableRef = React.useRef(false)

  React.useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  const loadSettings = React.useCallback(async () => {
    if (!remote?.settings?.describe) {
      const msg = t('settings.noDescribe')
      setStatus({ kind: 'error', text: msg })
      setModelsError(msg)
      return
    }
    try {
      const doc = unwrapEnvelope(await remote.settings.describe()) as SettingsDocument
      if (!alive.current) return
      const ns = matchSettingsNamespace(doc.namespaces)
      const nsId = typeof ns?.ns === 'string' ? ns.ns : null
      const nextWritable = doc.writable === true && nsId !== null
      const nextRevision = typeof ns?.revision === 'number' ? ns.revision : null
      matchedNsRef.current = nsId
      writableRef.current = nextWritable
      revisionRef.current = nextRevision
      setMatchedNs(nsId)
      setWritable(nextWritable)
      setRevision(nextRevision)
      setSettingsLoaded(true)

      const hidden = canonicalHiddenModels(ns?.value?.hiddenModels)
      const prevBaseline = baselineRef.current
      baselineRef.current = hidden
      if (!hiddenFlushingRef.current && sameHiddenModels(desiredHiddenRef.current, prevBaseline)) {
        desiredHiddenRef.current = hidden
        setDraft(hidden)
      }

      const nextAdv = extractAdvancedSettings(ns?.value)
      const prevAdvBaseline = advBaselineRef.current
      advBaselineRef.current = nextAdv
      setAdvBaseline(nextAdv)
      setAdvDraft((prev) => (sameAdvancedSettings(prev, prevAdvBaseline) ? nextAdv : prev))
      api.setComposerQuotaVisible(nextAdv.showComposerQuota)
    } catch (error) {
      if (alive.current) setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
    }
  }, [api, remote, t])

  const loadModels = React.useCallback(async (force = false) => {
    const reqId = ++modelsReqRef.current
    setRefreshingModels(true)
    try {
      const result = await api.listModels(force)
      if (!alive.current || reqId !== modelsReqRef.current) return
      if (result.status !== 'error' || result.models.length > 0) {
        setModels(result.models)
      }
      if (result.status === 'error' && result.message) {
        setModelsError(result.message)
      } else {
        setModelsError(null)
      }
    } catch (error) {
      if (alive.current && reqId === modelsReqRef.current) {
        setModelsError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (alive.current && reqId === modelsReqRef.current) setRefreshingModels(false)
    }
  }, [api])

  React.useEffect(() => {
    void loadSettings()
    void loadModels(false)
    const offSettings = remote?.$on?.('settings/document-updated', (ns) => {
      if (isMatchingNamespaceId(ns, matchedNsRef.current)) void loadSettings()
    })
    const offAccount = api.subscribeAccountChanged(() => {
      void loadModels(false)
    })
    return () => {
      if (typeof offSettings === 'function') offSettings()
      offAccount()
    }
  }, [api, loadSettings, loadModels, remote])

  const advDirty = !sameAdvancedSettings(advDraft, advBaseline)
  const idleParsed = parseBoundedInt(advDraft.idleRecycleMs, 0, 3_600_000)
  const graceParsed = parseBoundedInt(advDraft.cancelGraceMs, 0, 60_000)
  const advValid = idleParsed !== undefined && graceParsed !== undefined

  const mutateWithRevision = React.useCallback(async (
    ns: string,
    ops: Array<{ op: 'set'; path: string[]; value: unknown }>,
    rev: number,
  ) => {
    const mutated = unwrapEnvelope(await remote!.settings!.mutate(ns, ops, rev)) as { revision?: unknown } | undefined
    if (mutated && typeof mutated === 'object' && typeof mutated.revision === 'number') {
      revisionRef.current = mutated.revision
      if (alive.current) setRevision(mutated.revision)
      return true
    }
    return false
  }, [remote])

  const flushHiddenModels = React.useCallback(async () => {
    if (hiddenFlushingRef.current) return
    hiddenFlushingRef.current = true
    try {
      while (alive.current) {
        const target = desiredHiddenRef.current
        if (sameHiddenModels(target, baselineRef.current)) break
        const ns = matchedNsRef.current
        const rev = revisionRef.current
        if (!writableRef.current || !ns || rev === null || !remote?.settings?.mutate) break
        try {
          const gotRevision = await mutateWithRevision(ns, [{ op: 'set', path: ['hiddenModels'], value: target }], rev)
          if (!alive.current) return
          baselineRef.current = target
          setModelsError(null)
          if (!gotRevision) await loadSettings()
        } catch (firstError) {
          // 可能与外部设置更新或高级分页并发保存发生 revision 冲突：先拉最新 revision 重试一次。
          await loadSettings()
          if (!alive.current) return
          const retryNs = matchedNsRef.current
          const retryRev = revisionRef.current
          if (retryNs && retryRev !== null && retryRev !== rev && typeof remote?.settings?.mutate === 'function') {
            try {
              const latestTarget = desiredHiddenRef.current
              const gotRevision = await mutateWithRevision(retryNs, [{ op: 'set', path: ['hiddenModels'], value: latestTarget }], retryRev)
              if (!alive.current) return
              baselineRef.current = latestTarget
              setModelsError(null)
              if (!gotRevision) await loadSettings()
              continue
            } catch (retryError) {
              if (alive.current) {
                desiredHiddenRef.current = baselineRef.current
                setDraft(baselineRef.current)
                setModelsError(retryError instanceof Error ? retryError.message : String(retryError))
              }
              break
            }
          }
          if (alive.current) {
            desiredHiddenRef.current = baselineRef.current
            setDraft(baselineRef.current)
            setModelsError(firstError instanceof Error ? firstError.message : String(firstError))
          }
          break
        }
      }
    } finally {
      hiddenFlushingRef.current = false
    }
  }, [loadSettings, mutateWithRevision, remote])

  const applyHiddenModelsImmediate = React.useCallback((nextHidden: string[]) => {
    if (!writableRef.current) return
    const canonical = canonicalHiddenModels(nextHidden)
    if (sameHiddenModels(canonical, desiredHiddenRef.current)) return
    desiredHiddenRef.current = canonical
    setDraft(canonical)
    setModelsError(null)
    void flushHiddenModels()
  }, [flushHiddenModels])

  const toggleModel = (id: string) => {
    const set = new Set(desiredHiddenRef.current)
    if (set.has(id)) set.delete(id)
    else set.add(id)
    applyHiddenModelsImmediate([...set])
  }

  const selectAllModels = (visibleIds: readonly string[]) => {
    const set = new Set(desiredHiddenRef.current)
    for (const id of visibleIds) set.delete(id)
    applyHiddenModelsImmediate([...set])
  }

  const selectNoneModels = (visibleIds: readonly string[]) => {
    const set = new Set(desiredHiddenRef.current)
    for (const id of visibleIds) set.add(id)
    applyHiddenModelsImmediate([...set])
  }

  const commitOps = async (
    ops: Array<{ op: 'set'; path: string[]; value: unknown }>,
    onSuccess: () => void,
  ) => {
    const ns = matchedNs ?? matchedNsRef.current
    const rev = revisionRef.current ?? revision
    if (!writable || !ns || rev === null || !remote?.settings?.mutate || saving) return
    setSaving(true)
    setStatus({ kind: 'busy', text: t('settings.saving') })
    try {
      await mutateWithRevision(ns, ops, rev)
      if (!alive.current) return
      onSuccess()
      setStatus({ kind: 'ok', text: t('settings.saved') })
      await loadSettings()
    } catch (error) {
      if (alive.current) {
        setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
        await loadSettings()
      }
    } finally {
      if (alive.current) setSaving(false)
    }
  }

  const saveAdvanced = () => {
    if (!advDirty || !advValid || idleParsed === undefined || graceParsed === undefined) return
    const ops: Array<{ op: 'set'; path: string[]; value: unknown }> = []
    if (advDraft.proxyUrl.trim() !== advBaseline.proxyUrl.trim()) {
      ops.push({ op: 'set', path: ['proxyUrl'], value: advDraft.proxyUrl.trim() })
    }
    if (advDraft.agyCliPath.trim() !== advBaseline.agyCliPath.trim()) {
      ops.push({ op: 'set', path: ['agyCliPath'], value: advDraft.agyCliPath.trim() })
    }
    if (advDraft.resumeSessions !== advBaseline.resumeSessions) {
      ops.push({ op: 'set', path: ['resumeSessions'], value: advDraft.resumeSessions })
    }
    if (advDraft.showComposerQuota !== advBaseline.showComposerQuota) {
      ops.push({ op: 'set', path: ['showComposerQuota'], value: advDraft.showComposerQuota })
    }
    if (advDraft.idleRecycleMs.trim() !== advBaseline.idleRecycleMs.trim()) {
      ops.push({ op: 'set', path: ['idleRecycleMs'], value: idleParsed })
    }
    if (advDraft.cancelGraceMs.trim() !== advBaseline.cancelGraceMs.trim()) {
      ops.push({ op: 'set', path: ['cancelGraceMs'], value: graceParsed })
    }
    if (ops.length === 0) return
    const normalized: AdvancedSettingsDraft = {
      proxyUrl: advDraft.proxyUrl.trim(),
      agyCliPath: advDraft.agyCliPath.trim(),
      resumeSessions: advDraft.resumeSessions,
      showComposerQuota: advDraft.showComposerQuota,
      idleRecycleMs: String(idleParsed),
      cancelGraceMs: String(graceParsed),
    }
    void commitOps(ops, () => {
      advBaselineRef.current = normalized
      setAdvBaseline(normalized)
      setAdvDraft(normalized)
      api.setComposerQuotaVisible(normalized.showComposerQuota)
    })
  }

  return (
    <ProviderShell
      className="antigravity-settings-card"
      activeTab={tab}
      onTabChange={setTab}
      tablistAriaLabel={t('settings.tablist')}
      tabs={[
        {
          id: 'account',
          label: t('settings.tab.account'),
          keepMounted: true,
          content: <AccountsTab api={api} active={tab === 'account'} t={t} />,
        },
        {
          id: 'models',
          label: t('settings.tab.models'),
          keepMounted: true,
          content: (
            <>
              {modelsError ? <Notice kind="error">{modelsError}</Notice> : null}
              {settingsLoaded && !writable ? <Notice kind="busy">{t('settings.readonly')}</Notice> : null}
              <ModelsTab
                models={models}
                hiddenModels={draft}
                disabled={!writable}
                refreshing={refreshingModels}
                onToggle={toggleModel}
                onSelectAll={selectAllModels}
                onSelectNone={selectNoneModels}
                onRefresh={() => { void loadModels(true) }}
                t={t}
              />
            </>
          ),
        },
        {
          id: 'advanced',
          label: t('settings.tab.advanced'),
          keepMounted: true,
          content: (
            <>
              {status ? <Notice kind={status.kind}>{status.text}</Notice> : null}
              {settingsLoaded && !writable ? <Notice kind="busy">{t('settings.readonly')}</Notice> : null}
              <AdvancedTab
                draft={advDraft}
                disabled={!writable || saving}
                onChange={setAdvDraft}
                api={api}
                active={tab === 'advanced'}
                t={t}
              />
              <DirtyBar
                dirty={advDirty}
                saving={saving}
                canSave={advValid && writable}
                saveLabel={t('settings.saveAdvanced')}
                savingLabel={t('settings.saving')}
                discardLabel={t('settings.discard')}
                onSave={saveAdvanced}
                onDiscard={() => setAdvDraft(advBaseline)}
              />
            </>
          ),
        },
      ]}
    />
  )
}
