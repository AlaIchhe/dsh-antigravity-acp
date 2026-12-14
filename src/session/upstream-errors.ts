/**
 * `agy acp` 回合错误码与伪正文上游错误通告分类器（纯函数，无 IO）。
 *
 * `agy acp` 的 `sendStepUpdatesForGen` 会以 `\n⚠ %s\n` 正文 + `stopReason: "end_turn"`
 * 透出上游错误通告；本模块将其结构化映射为 DSH `LlmFailure`，避免误判为成功回复或令 `/goal` 空转。
 */
import type { LlmFailure } from '@deepseek-ai/dsh-llm'

export const AGY_TURN_ERROR = {
  NATIVE_ACTIVITY_REFUSED: 'AGY_NATIVE_ACTIVITY_REFUSED',
  /** 与 DSH `@deepseek-ai/dsh-llm` 内置 `ABORTED` 故障码对齐。 */
  ABORTED: 'ABORTED',
  REFUSED: 'AGY_AGENT_REFUSED',
  NO_PENDING_TOOL_CALL: 'AGY_NO_PENDING_TOOL_CALL',
  EMPTY_RESPONSE: 'AGY_EMPTY_RESPONSE',
  UPSTREAM_ERROR_NOTICE: 'AGY_UPSTREAM_ERROR_NOTICE',
  /** 与 DSH `@deepseek-ai/dsh-llm` 的 `QUOTA_EXCEEDED_CODE` 对齐（不在默认重试集合中，且立即触发 `agent/error` disarm `/goal`）。 */
  QUOTA: 'QUOTA',
} as const

export const AGY_TURN_UNEXPECTED = 'AGY_UNEXPECTED'

export function isModelNotFoundErrorText(text: string): boolean {
  return /unknown model key\s+\S+\s*:\s*model not found|Unknown model ID\b/i.test(text)
}

function clipNoticeDetail(raw: string): string {
  const trimmed = raw.trim()
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed
}

/**
 * 识别 `agy acp` 的 `sendStepUpdatesForGen` 以 `\n⚠ %s\n` 正文 + `stopReason: "end_turn"`
 * 透出的上游错误通告，返回结构化 `LlmFailure`：
 * - 额度/积分耗尽类通告统一归类到 DSH 标准 `QUOTA` 码（不触发默认重试，且立刻经 `agent/error` disarm `/goal`）；
 * - 验证、封禁/账单、模型不可用、执行器报错、高流量过载及标准 `STATUS (code NNN):` 通告归类到 `AGY_UPSTREAM_ERROR_NOTICE`。
 */
export function classifyUpstreamErrorNotice(text: string, toolCallSeen: boolean): LlmFailure | undefined {
  if (toolCallSeen) return undefined
  if (/^\s*⚠\s*Verification Required\s*$/i.test(text)) {
    return {
      code: AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE,
      message:
        '上游返回了「⚠ Verification Required」，当前 Google 账号需要完成验证后才能继续对话；请在设置页点击刷新额度获取验证链接，或直接在浏览器完成账号验证后重试',
    }
  }
  const fiveHourMatch = /^\s*⚠\s*(5-hour\s+(?:third-party\s+)?usage\s+limit\s+reached[^\n]*?)\s*$/i.exec(text)
  if (fiveHourMatch !== null) {
    const detail = clipNoticeDetail(fiveHourMatch[1] ?? '')
    return {
      code: AGY_TURN_ERROR.QUOTA,
      message: `上游返回了「${detail}」，当前模型已触及 5 小时滚动额度上限；请稍后重试或切换其它模型`,
    }
  }
  const quotaExplicitMatch =
    /^\s*⚠\s*((?:individual\s+quota\s+reached|(?:model\s+)?(?:quota|usage)\s+limit\s+reached|you\s+have\s+exhausted\s+your\s+quota|out\s+of\s+ai\s+credits|organization\s+prepaid\s+ai\s+credits\b)[^\n]*?)\s*$/i.exec(
      text,
    )
  if (quotaExplicitMatch !== null) {
    const detail = clipNoticeDetail(quotaExplicitMatch[1] ?? '')
    return {
      code: AGY_TURN_ERROR.QUOTA,
      message: `上游返回了额度耗尽通告（${detail}），当前账号或模型可用额度已耗尽；请等待重置、切换其它模型或升级套餐后再继续`,
    }
  }
  if (/^\s*⚠?\s*The requested model was not found,\s*or your project does not have access to it\.?\s*$/i.test(text)) {
    return {
      code: AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE,
      message:
        '上游返回了模型不可用错误（The requested model was not found, or your project does not have access to it）：当前账号或项目无法访问所选模型，请刷新模型目录或切换其它模型',
    }
  }
  const billingOrSuspendedMatch =
    /^\s*⚠\s+([^\n]*(?:account\s+(?:has been\s+)?(?:suspended|disabled)|billing|terms of service|appeal)[^\n]*)$/im.exec(
      text,
    )
  if (billingOrSuspendedMatch !== null) {
    const detail = clipNoticeDetail(billingOrSuspendedMatch[1] ?? '')
    return {
      code: AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE,
      message: `上游返回了账号/账单拦截通告（HTTP 403）：${detail}。请按上游提示核实账号状态或账单设置后重试`,
    }
  }
  const executorMatch = /^\s*⚠\s+agent executor error\s*:\s*([^\n]+?)\s*$/i.exec(text)
  if (executorMatch !== null) {
    const rawDetail = executorMatch[1] ?? ''
    const detail = clipNoticeDetail(rawDetail)
    if (isModelNotFoundErrorText(rawDetail)) {
      return {
        code: AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE,
        message: `上游执行器报错（${detail}）：常驻 ACP 进程的模型目录缓存短暂缺失当前模型，本步未产生有效回复；请稍后重试或新开会话`,
      }
    }
    return {
      code: AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE,
      message:
        `上游执行器报错并结束了本轮，正文只有这条通告：${detail}` +
        ' 上游失败被 agent 当成正文返回，本轮没有任何产出；请稍后重试',
    }
  }
  const statusMatch = /^\s*⚠\s+([A-Z][A-Z0-9_]*)\s+\(code\s+(\d{3})\)\s*:\s*([^\n]*?)\s*$/.exec(text)
  if (statusMatch !== null) {
    const status = statusMatch[1] ?? ''
    const code = statusMatch[2] ?? ''
    const rawDetail = statusMatch[3] ?? ''
    const detail = clipNoticeDetail(rawDetail)
    const isQuotaStatus =
      status === 'RESOURCE_EXHAUSTED' && /\b(?:quota|usage\s+limit|ai\s+credits?|resets?\s+in)\b/i.test(rawDetail)
    return {
      code: isQuotaStatus ? AGY_TURN_ERROR.QUOTA : AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE,
      message:
        `上游以 ${status} (HTTP ${code}) 结束了本轮，正文只有这条通告：${detail}` +
        ' 上游失败被 agent 当成正文返回，本轮没有任何产出；先检查本轮注入的指令或稍后重试',
    }
  }
  // 泛化单行 `⚠ ...` 额度/积分耗尽兜底（防上游调整文案再次漏判导致 /goal 死循环空转）
  const genericQuotaMatch =
    /^\s*⚠\s+([^\n]*(?:\b(?:quota|ai\s+credits?)\b[^\n]*(?:reached|exhausted|exceeded|empty|depleted|resets?\s+in)|\b(?:reached|exhausted|exceeded)\b[^\n]*\b(?:quota|usage\s+limit|ai\s+credits?)\b)[^\n]*?)\s*$/i.exec(
      text,
    )
  if (genericQuotaMatch !== null) {
    const detail = clipNoticeDetail(genericQuotaMatch[1] ?? '')
    return {
      code: AGY_TURN_ERROR.QUOTA,
      message: `上游返回了额度耗尽通告（${detail}），当前账号或模型可用额度已耗尽；请等待重置、切换其它模型或升级套餐后再继续`,
    }
  }
  // 单行 `⚠ ...` 高流量/服务过载通告
  const overloadMatch =
    /^\s*⚠\s+([^\n]*(?:experiencing\s+high\s+traffic|temporarily\s+unavailable|servers?\s+(?:are\s+)?overloaded)[^\n]*?)\s*$/i.exec(
      text,
    )
  if (overloadMatch !== null) {
    const detail = clipNoticeDetail(overloadMatch[1] ?? '')
    return {
      code: AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE,
      message: `上游返回了服务繁忙/过载通告（${detail}），本轮未产生有效回复；请稍后重试`,
    }
  }
  return undefined
}

export function describeUpstreamErrorNotice(text: string, toolCallSeen: boolean): string | undefined {
  return classifyUpstreamErrorNotice(text, toolCallSeen)?.message
}
