/**
 * 兼容导出：原子写入原语已统一迁至 `./atomic-fs.js`。
 */
export {
  type AtomicWriteOptions,
  writeAtomicFile,
  writeAtomicIfChanged,
  writeAtomicJson,
  writeAtomicJsonSync,
  writeAtomicText,
} from './atomic-fs.js'
