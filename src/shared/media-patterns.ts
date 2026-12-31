/**
 * 托管 PreToolUse 钩子预筛与终审路径守卫共用的原生只读白名单常量与正则（单一真源）。
 *
 * 位于 `src/shared/` 供 `runtime/custom-agent.ts` 与 `session/media-path-guard.ts` 共同消费，
 * 避免两处手写工具名、路径字段或正则漂移导致钩子误拒合法图片或漏放必拒路径。
 */

/** `agy 1.6.6+` 统一后的原生只读文件工具名集合（已彻底移除旧名 `view_file`）。 */
export const NATIVE_MEDIA_READ_TOOL_NAMES = ['read_file'] as const

/** 原生只读工具可能携带目标路径的参数名集合。 */
export const MEDIA_PATH_FIELDS = ['Path', 'path', 'file_path', 'filePath', 'AbsolutePath', 'absolute_path'] as const

/** agy 落盘的 MCP 工具图片相对路径（位于 `brain/<sessionId>/` 内）。 */
export const OFFLOADED_MEDIA_REL_PATTERN =
  '^\\.system_generated/steps/\\d+/media_\\d+(?:_[0-9a-f]+)?\\.(?:png|jpe?g|webp|gif)$'

/** 原生 `generate_image` 直接落盘在 `brain/<sessionId>/` 根目录的安全文件名。 */
export const SAFE_GENERATED_IMAGE_FILENAME_PATTERN = '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\\.(?:png|jpe?g|webp|gif)$'

/** 终审守卫匹配的落盘图片完整尾部正则（含 `brain/<sessionId>/` 前缀）。 */
export const OFFLOADED_MEDIA_TAIL_RE = new RegExp(`(?:^|/)brain/([^/]+)/${OFFLOADED_MEDIA_REL_PATTERN.slice(1)}`, 'i')

/** 终审守卫匹配的直接生成图片文件名正则。 */
export const SAFE_GENERATED_IMAGE_FILENAME_RE = new RegExp(SAFE_GENERATED_IMAGE_FILENAME_PATTERN, 'i')
