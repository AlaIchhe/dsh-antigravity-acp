/**
 * 官方 `agy` 目录结构常量与路径计算（零向上依赖，打破 `accounts ↔ runtime` 循环依赖）。
 */
import { join } from 'node:path'

export const APP_DATA_DIR_NAME = 'antigravity-cli'
export const CLI_TOKEN_FILENAME = 'antigravity-oauth-token'
export const CLI_TOKEN_SUBPATH = ['.gemini', APP_DATA_DIR_NAME, CLI_TOKEN_FILENAME] as const
export const CLI_USER_CONFIG_DIR_NAME = 'config'
export const CLI_USER_CONFIG_FILENAME = 'config.json'
export const CLI_USER_CONFIG_SUBPATH = ['.gemini', CLI_USER_CONFIG_DIR_NAME, CLI_USER_CONFIG_FILENAME] as const

export function geminiDirOf(accountDir: string): string {
  return join(accountDir, '.gemini')
}

export function appDataDirOf(accountDir: string): string {
  return join(accountDir, '.gemini', APP_DATA_DIR_NAME)
}

export function userConfigDirOf(accountDir: string): string {
  return join(accountDir, '.gemini', CLI_USER_CONFIG_DIR_NAME)
}

export function userConfigPathOf(accountDir: string): string {
  return join(accountDir, ...CLI_USER_CONFIG_SUBPATH)
}
