/**
 * 兼容导出：AbortSignal 原语已统一迁至 `../core/abort.js`。
 */
export {
  type AbortErrorFactory,
  AGY_ABORTED_CODE,
  createDomAbortError,
  createLlmAbortError,
  throwIfAborted,
  withAbort,
} from '../core/abort.js'
