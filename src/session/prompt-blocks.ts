/**
 * 消息编码、图像附件解析、MCP 工具结果与步间宿主通知内容块构建。
 */
import type { ContentBlock } from '@agentclientprotocol/sdk'
import type { ImageAttachmentRef, StoredImageAttachment } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock as DshContentBlock, ImageBlock, RequestMessage } from '@deepseek-ai/dsh-llm'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { withAbort } from '../runtime/abort.js'

const MESSAGE_OPEN_PREFIX = '<dsh-message role="'
const MESSAGE_OPEN_SUFFIX = '">'
const MESSAGE_CLOSE = '</dsh-message>'

export const MID_TURN_EVENTS_OPEN = '<dsh-mid-turn-events>'
export const MID_TURN_EVENTS_CLOSE = '</dsh-mid-turn-events>'
export const MID_TURN_EVENTS_NOTICE_TEXT =
  '以下是本步工具执行期间 DSH 投递的宿主事件与上下文通知（例如子智能体完成汇报、后台任务结果、技能内容或环境更新），它们并非上述工具自身的返回内容，请一并阅读并处理：'

export const OFFLOADED_MEDIA_HINT_TEXT =
  '[DSH 图像查看提示：仅当你无法直接看到图像像素且结果被 agy 卸载为 `[Resource offloaded to file://.../.system_generated/steps/.../media_*]` 时，才调用原生 `read_file` 只读打开该落盘图片路径查看像素，不要重复调用 DSH `read_image`。]'

const ALLOWED_IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export type ImageReader = (ref: ImageAttachmentRef, signal?: AbortSignal) => Promise<StoredImageAttachment>

export interface ImageContentOptions {
  readImage?: ImageReader
  supported: boolean
  signal?: AbortSignal
}

export function textBlock(text: string): ContentBlock {
  return { type: 'text', text }
}

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

export function encodeMessage(message: RequestMessage): string {
  // 纯文本 system 消息直接以可读多行正文输出，省去 JSON 包装与 \n / \" 转义噪音（正文一字不改）；
  // 若含信封闭合标签或非纯文本块，则安全回退到 JSON 序列化。
  if (
    message.role === 'system' &&
    message.content.length > 0 &&
    message.content.every((block) => block.type === 'text')
  ) {
    const plain = message.content
      .map((block) => (block as { readonly type: 'text'; readonly text: string }).text)
      .join('\n\n')
    if (!plain.includes(MESSAGE_CLOSE)) {
      return `${MESSAGE_OPEN_PREFIX}system${MESSAGE_OPEN_SUFFIX}\n${plain}\n${MESSAGE_CLOSE}`
    }
  }
  const payload =
    message.role === 'tool'
      ? { toolCallId: message.toolCallId, isError: message.isError === true, content: message.content }
      : message.content
  const json = JSON.stringify(payload).replaceAll(MESSAGE_CLOSE, '\\u003c/dsh-message>')
  return `${MESSAGE_OPEN_PREFIX}${message.role}${MESSAGE_OPEN_SUFFIX}${json}${MESSAGE_CLOSE}`
}

export async function imageContent(block: ImageBlock, options: ImageContentOptions): Promise<ContentBlock> {
  if (options.signal?.aborted) throw new LlmError('图像读取已取消', 'ABORTED')
  if (block.offloaded) return textBlock('[此图像已由 DSH 卸载，本次没有发送图像像素。]')
  if (!options.supported || !options.readImage) {
    throw LlmError.fromFailure({
      message: '当前 ACP 连接或 DSH 附件服务不支持图像读取，无法发送这张图片；请连接支持图像的 ACP 服务后重试',
      code: 'AGY_IMAGE_UNAVAILABLE',
    })
  }
  const stored = await withAbort(options.readImage(block.attachment, options.signal), options.signal, '图像读取已取消')
  if (
    stored.ref.attachmentId !== block.attachment.attachmentId ||
    stored.ref.mediaType !== block.attachment.mediaType ||
    !(stored.data instanceof Uint8Array) ||
    stored.data.byteLength !== block.attachment.bytes ||
    stored.data.byteLength === 0 ||
    !ALLOWED_IMAGE_MEDIA_TYPES.has(stored.ref.mediaType)
  ) {
    throw LlmError.fromFailure({
      message: 'DSH 附件读取结果与图像引用不一致，已停止发送',
      code: 'AGY_INVALID_IMAGE',
    })
  }
  return { type: 'image', mimeType: stored.ref.mediaType, data: Buffer.from(stored.data).toString('base64') }
}

export async function appendMessageContent(
  content: ContentBlock[],
  messages: readonly RequestMessage[],
  options: ImageContentOptions,
): Promise<void> {
  for (const message of messages) {
    if (options.signal?.aborted) throw new LlmError('图像读取已取消', 'ABORTED')
    content.push(textBlock(encodeMessage(message)))
    for (const block of message.content) {
      if (block.type === 'image') content.push(await imageContent(block, options))
      else if (block.type === 'file') throw new LlmError('文件引用必须先由 DSH 投影为可读文本', 'UNSUPPORTED_CONTENT')
    }
  }
}

export async function buildToolResultContent(
  blocks: readonly DshContentBlock[],
  options: ImageContentOptions,
): Promise<CallToolResult['content']> {
  const content: CallToolResult['content'] = []
  let hasImage = false
  for (const block of blocks) {
    if (options.signal?.aborted) throw new LlmError('图像读取已取消', 'ABORTED')
    if (block.type === 'image') {
      const image = await imageContent(block, options)
      if (image.type === 'image') {
        content.push({ type: 'image', data: image.data, mimeType: image.mimeType })
        hasImage = true
      } else if (image.type === 'text') {
        content.push({ type: 'text', text: image.text })
      }
    } else if (block.type === 'text') {
      content.push({ type: 'text', text: block.text })
    } else {
      throw new LlmError(`工具结果包含尚不支持的内容类型：${block.type}`, 'UNSUPPORTED_CONTENT')
    }
  }
  if (hasImage) content.push({ type: 'text', text: OFFLOADED_MEDIA_HINT_TEXT })
  return content
}

/**
 * 将工具续轮步间到达的宿主事件/上下文消息编码为可随 MCP 工具回包附带透传的内容块。
 *
 * 使用 `<dsh-mid-turn-events>` 显式隔离边界，并保留标准的 `<dsh-message role="...">` 编码；
 * 若步间通知附带图像块，同步转为 MCP image content block 一并透传。
 */
export async function buildMidTurnHostContent(
  messages: readonly RequestMessage[],
  options: ImageContentOptions,
): Promise<CallToolResult['content']> {
  if (messages.length === 0) return []
  const encoded = messages.map((message) => encodeMessage(message)).join('\n')
  const content: CallToolResult['content'] = [
    {
      type: 'text',
      text: `${MID_TURN_EVENTS_OPEN}\n${MID_TURN_EVENTS_NOTICE_TEXT}\n${encoded}\n${MID_TURN_EVENTS_CLOSE}`,
    },
  ]
  let hasImage = false
  for (const message of messages) {
    for (const block of message.content) {
      if (options.signal?.aborted) throw new LlmError('图像读取已取消', 'ABORTED')
      if (block.type === 'image') {
        const image = await imageContent(block, options)
        if (image.type === 'image') {
          content.push({ type: 'image', data: image.data, mimeType: image.mimeType })
          hasImage = true
        } else if (image.type === 'text') {
          content.push({ type: 'text', text: image.text })
        }
      } else if (block.type === 'file') {
        throw new LlmError('文件引用必须先由 DSH 投影为可读文本', 'UNSUPPORTED_CONTENT')
      }
    }
  }
  if (hasImage) content.push({ type: 'text', text: OFFLOADED_MEDIA_HINT_TEXT })
  return content
}
