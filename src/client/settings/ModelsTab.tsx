/**
 * 设置页「模型」标签（适配 `dsh-provider-ui@1.0.1` `ModelList`）。
 */

import type { ModelItem } from 'dsh-provider-ui'
import { ModelList, Notice, Stack } from 'dsh-provider-ui'
import { compareModelDisplayGroups, type ModelDisplayGroup, modelDisplayGroup } from '../../shared/model-groups.js'
import type { ModelRowView } from '../../shared/rpc-contract.js'
import { createStaticTranslator, type TranslateFn } from '../i18n.js'

const DEFAULT_T = createStaticTranslator('zh')

export function ModelsTab({
  models,
  hiddenModels,
  disabled,
  refreshing,
  onToggle,
  onBatchToggle,
  onRefresh,
  t = DEFAULT_T,
}: {
  models: readonly ModelRowView[]
  hiddenModels: readonly string[]
  disabled: boolean
  refreshing: boolean
  onToggle: (id: string, enabled: boolean) => void
  onBatchToggle?: (ids: readonly string[], enabled: boolean) => void
  onRefresh: () => void
  t?: TranslateFn
}) {
  const hiddenSet = new Set(hiddenModels)
  const known = new Set(models.map((m) => m.id))
  const rows: Array<ModelRowView & { inCatalog: boolean }> = [
    ...models.map((m) => ({ ...m, inCatalog: true })),
    ...hiddenModels.filter((id) => !known.has(id)).map((id) => ({ id, name: id, inCatalog: false })),
  ]

  const otherName = t('models.otherFamily')
  const grouped = new Map<string, { meta: ModelDisplayGroup; rows: Array<ModelRowView & { inCatalog: boolean }> }>()
  for (const row of rows) {
    const meta = modelDisplayGroup(row.id, otherName)
    const existing = grouped.get(meta.key)
    if (existing) existing.rows.push(row)
    else grouped.set(meta.key, { meta, rows: [row] })
  }

  const orderedGroups = [...grouped.values()].sort((a, b) => compareModelDisplayGroups(a.meta, b.meta))
  const items: ModelItem[] = []
  const enabledIds = new Set<string>()
  for (const { meta, rows: groupRows } of orderedGroups) {
    for (const row of groupRows) {
      const enabled = !hiddenSet.has(row.id)
      if (enabled) enabledIds.add(row.id)
      items.push({
        id: row.id,
        name: row.name,
        group: meta.name,
        description: row.id,
        tags: row.inCatalog ? undefined : [{ label: t('models.notInCatalog'), tone: 'warn' }],
        disabled,
      })
    }
  }

  const allHidden = rows.length > 0 && enabledIds.size === 0

  return (
    <Stack gap="10px">
      <span className="dpui-muted">{t('models.hint')}</span>
      {allHidden ? <Notice kind="warn">{t('models.allHiddenWarn')}</Notice> : null}
      <ModelList
        models={items}
        enabledIds={enabledIds}
        searchable={rows.length > 6}
        searchPlaceholder={t('models.searchPlaceholder')}
        collapsibleGroups
        onToggle={onToggle}
        onBatchToggle={disabled ? undefined : onBatchToggle}
        onRefresh={onRefresh}
        refreshing={refreshing}
        refreshLabel={t('models.refresh')}
        refreshingLabel={t('models.refreshing')}
        enableAllLabel={t('models.selectAll')}
        disableAllLabel={t('models.selectNone')}
        emptyState={<span className="dpui-muted">{t('models.empty')}</span>}
      />
    </Stack>
  )
}
