/**
 * `agy acp` 回合错误码与伪正文上游错误通告分类器（纯函数，无 IO）。
 *
 * `agy acp` 的 `sendStepUpdatesForGen` 会以 `\n⚠ %s\n` 正文 + `stopReason: "end_turn"`
 * 透出上游错误通告；本模块将其结构化映射为 DSH `LlmFailure`，避免误判为成功回复或令 `/goal` 空转。
 */
import type { LlmFailure } from '@deepseek-ai/dsh-llm'
import { AGY_TURN_ERROR, AGY_TURN_UNEXPECTED } from '../core/errors.js'

export { AGY_TURN_ERROR, AGY_TURN_UNEXPECTED }

export function isModelNotFoundErrorText(text: string): boolean {
  return /unknown model key\s+\S+\s*:\s*model not found|Unknown model ID\b/i.test(text)
}

function clipNoticeDetail(raw: string): string {
  const trimmed = raw.trim()
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed
}

// #32/#33：必须明确说耗尽的是额度或积分。不能把「Resource has been exhausted」
// 和后面的举例「(e.g. check quota)」跨短语拼成额度耗尽，带状态前缀和裸通告使用同一规则。
function isQuotaExhaustion(detail: string): boolean {
  const normalized = detail.replace(/[ \t]+/g, ' ')
  return (
    /\b(?:quota(?: limit)?|usage limit|ai credits?(?: balance)?) (?:has been |have been |is |are )?(?:reached|exhausted|exceeded|empty|depleted|too low)\b/i.test(
      normalized,
    ) ||
    /\b(?:reached|exhausted|exceeded|out of) (?:your |the )?(?:model |individual |prepaid )?(?:quota|usage limit|ai credits?)\b/i.test(
      normalized,
    )
  )
}

const RESOURCE_HINT = '这不一定表示额度耗尽。请检查账号额度和官方客户端是否可用，或稍后重试。'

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
  const warning = /^⚠[ \t]*([^\r\n]+)$/.exec(text.trim())?.[1]
  const statusMatch = warning?.match(/^([A-Z][A-Z0-9_]*)\s+\(code\s+(\d{3})\)\s*:\s*(.*)$/)
  if (statusMatch) {
    const [, status, code, rawDetail = ''] = statusMatch
    const isQuota = status === 'RESOURCE_EXHAUSTED' && isQuotaExhaustion(rawDetail)
    const detail = clipNoticeDetail(rawDetail)
    return {
      code: isQuota ? AGY_TURN_ERROR.QUOTA : AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE,
      ...(code === '429' ? { status: 429 } : {}),
      message:
        `上游以 ${status} (HTTP ${code}) 结束了本轮，未产生有效回复：${detail} ` +
        (code === '429' && !isQuota ? RESOURCE_HINT : '请根据上游提示处理或稍后重试。'),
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
  if (warning && isQuotaExhaustion(warning)) {
    const detail = clipNoticeDetail(warning)
    return {
      code: AGY_TURN_ERROR.QUOTA,
      message: `上游返回了额度耗尽通告（${detail}），当前账号或模型可用额度已耗尽；请等待重置、切换其它模型或升级套餐后再继续`,
    }
  }
  if (warning && /^Resource has been exhausted\b/i.test(warning)) {
    return {
      code: AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE,
      message: `上游返回资源耗尽通告，未产生有效回复：${clipNoticeDetail(warning)} ${RESOURCE_HINT}`,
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

/**
 * 提取单行 `⚠ …` 通告里紧跟警示符的原文（警示符后允许换行；去掉首尾空白，最长 200 字符）；
 * 不是这种形状时返回 `undefined`。
 * 供调用方在推翻文案分类后，仍然只转述上游原话而不带上已被否定的判断。
 */
export function upstreamNoticeDetail(text: string): string | undefined {
  const warning = /^⚠[ \t]*\r?\n?[ \t]*([^\r\n]+)$/.exec(text.trim())?.[1]
  return warning === undefined ? undefined : clipNoticeDetail(warning)
}

/** 单行 `⚠ …` 通告缓冲上限：超出即判定为正常回复并立即透传流式文本。 */
const MAX_SINGLE_LINE_WARNING_BUFFER_CHARS = 1024

/**
 * 判断本步迄今累积的文本是否仍可能是一条单行 `⚠ …` 上游错误通告。
 *
 * 用于在 `end_turn` 结算前轻量暂缓可疑的 `⚠` 单行碎片：
 * - 首非空字符不是 `⚠` 的普通正文立即返回 `false`（零流式延迟）；
 * - 出现第二行非空正文或超长时立即返回 `false` 并透传；
 * - 确认是错误通告后丢弃暂缓文本，避免探测挂起期间聊天区闪现原文或用户取消时经宿主 `interruptedBlocks()` 写入正式对话历史。
 */
export function couldBeSingleLineWarningNotice(text: string): boolean {
  if (text.length > MAX_SINGLE_LINE_WARNING_BUFFER_CHARS) return false
  const trimmedStart = text.trimStart()
  if (trimmedStart.length === 0) return true
  if (!trimmedStart.startsWith('⚠')) return false
  const afterMark = trimmedStart.slice(1).replace(/^[ \t]*\r?\n?[ \t]*/, '')
  const nlIdx = afterMark.search(/[\r\n]/)
  if (nlIdx === -1) return true
  return afterMark.slice(nlIdx + 1).trim().length === 0
}

/**
 * 判断已分类的上游错误通告是否属于「429 / 额度 / 资源耗尽」候选，需在收尾前做一次实时额度交叉校验。
 * 覆盖：
 * - 显式 `QUOTA` 通告；
 * - 带 `status: 429` 的状态前缀通告（如 `RESOURCE_EXHAUSTED (code 429): ...`）；
 * - 不带状态前缀的裸 `⚠ Resource has been exhausted ...` 通告。
 */
export function isQuotaCrossCheckCandidate(text: string, notice: LlmFailure): boolean {
  if (notice.code === AGY_TURN_ERROR.QUOTA || notice.status === 429) return true
  if (notice.code !== AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE) return false
  const detail = upstreamNoticeDetail(text)
  return detail !== undefined && /^Resource has been exhausted\b/i.test(detail)
}
