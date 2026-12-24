/**
 * DSH Reader Host plugin entry.
 *
 * Wires the ReaderService to real DSH capabilities through the Cordis context:
 *   - ctx.connection.fetch.register  authenticated same-origin RPC, asset, PDF.js, PDF import and PDF routes
 *   - ctx.sessionController          real session list/create/events/prompt/cancel
 *   - ctx.tools.register             ten reader_* agent tools
 *
 * No `@deepseek-ai/*` package is imported at runtime; everything is reached via ctx.
 */
import os from 'node:os'
import path from 'node:path'
import { registerReaderRoutes, type ReaderFetchRoute } from './routes.ts'
import { DshSessionBridge, type SessionControllerLike } from './session-bridge.ts'
import { ReaderService } from './service.ts'
import { registerReaderTools, type ToolRegistryLike } from './tools.ts'

export interface ReaderHostConfig {
  /** Override the reader data directory (tests or advanced deployments). */
  dataDir?: string
  /** Characters per page for newly imported books; defaults to 840 so a page fits a 1080p viewport. */
  charsPerPage?: number
}

/** Structural view of the Cordis context members this plugin uses. */
export interface HostContextLike {
  connection?: {
    fetch?: {
      register?: (route: ReaderFetchRoute) => () => Promise<void> | void
    }
  }
  sessionController?: SessionControllerLike
  tools?: ToolRegistryLike
  effect?: (callback: () => unknown, label?: string) => unknown
  get?: (name: string) => unknown
  logger?: { warn?: (message: string) => void; info?: (message: string) => void }
}

export const name = 'dsh-reader'

/** Services that must be available before the plugin activates. */
export const inject = ['connection', 'sessionController', 'tools']

/**
 * Default data directory: `DSH_READER_DATA_DIR`, else
 * `<DSH_HOME || ~/.dsh>/reader`. Always absolute so it can serve as a session cwd.
 */
export function resolveDataDir(override?: string): string {
  if (typeof override === 'string' && override.trim().length > 0) return path.resolve(override)
  const envDir = process.env.DSH_READER_DATA_DIR
  if (typeof envDir === 'string' && envDir.trim().length > 0) return path.resolve(envDir)
  const rawHome = process.env.DSH_HOME
  const home = typeof rawHome === 'string' && rawHome.trim().length > 0 ? rawHome : path.join(os.homedir(), '.dsh')
  return path.resolve(path.join(home, 'reader'))
}

/**
 * Plugin entry. Cordis awaits the returned promise; on failure any partial
 * registrations are rolled back and the error is rethrown.
 */
export async function apply(ctx: HostContextLike, config: ReaderHostConfig = {}): Promise<void> {
  const connection = ctx.connection
  const tools = ctx.tools
  const controller = ctx.sessionController
  if (connection?.fetch === undefined || typeof connection.fetch.register !== 'function') {
    throw new Error('dsh-reader: 缺少 connection.fetch 服务')
  }
  if (controller === undefined) throw new Error('dsh-reader: 缺少 sessionController 服务')
  if (tools === undefined || typeof tools.register !== 'function') throw new Error('dsh-reader: 缺少 tools 服务')

  const dataDir = resolveDataDir(config?.dataDir)
  const bridge = new DshSessionBridge(controller, {
    workspaceDir: path.join(dataDir, 'workspace'),
  })
  const service = new ReaderService({
    dataDir,
    bridge,
    ...(config?.charsPerPage === undefined ? {} : { charsPerPage: config.charsPerPage }),
  })
  await service.init()

  const cleanups: Array<() => unknown> = []
  const runCleanups = async (): Promise<void> => {
    while (cleanups.length > 0) {
      const cleanup = cleanups.pop()
      if (cleanup === undefined) continue
      try {
        await cleanup()
      } catch {
        // Continue releasing the remaining registrations even if one fails.
      }
    }
  }

  try {
    // Registers all exact routes (`/api/reader.rpc`, `/api/reader.asset`,
    // `/api/reader.pdfjs`, `/api/reader.import-pdf`, `/api/reader.pdf`) and
    // returns one disposer that releases them together.
    cleanups.push(registerReaderRoutes({
      fetch: { register: (route: ReaderFetchRoute) => connection.fetch!.register!(route) },
    }, service))
    cleanups.push(registerReaderTools(tools, service))
  } catch (error) {
    await runCleanups()
    throw error
  }

  let disposed = false
  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    await runCleanups()
  }

  if (typeof ctx.effect === 'function') {
    // Cordis owns the disposer: plugin unload/reload removes routes and tools.
    ctx.effect(() => dispose, 'dsh-reader: registrations')
  } else if (typeof ctx.get === 'function') {
    // Host context without `effect` is not expected in DSH; leave registrations in place.
  }
}

export { ReaderService, createReaderService } from './service.ts'
export { DshSessionBridge } from './session-bridge.ts'
export { createReaderTools, registerReaderTools, READER_TOOL_NAMES } from './tools.ts'
export {
  createAssetRoute,
  createImportPdfRoute,
  createPdfjsRoute,
  createPdfRoute,
  createReaderRoute,
  handleAssetRequest,
  handleImportPdfRequest,
  handlePdfRequest,
  handleRpcRequest,
  registerReaderRoutes,
} from './routes.ts'
export { handlePdfjsRequest, isAllowedPdfjsPath, resolvePdfjsAssetsDir } from './pdfjs-assets.ts'
export { extractPdfMetadata } from './pdf-meta.ts'
export type { ExtractedPdfMetadata } from './pdf-meta.ts'
export { parseByteRange } from './pdf-range.ts'
export type { ByteRange } from './pdf-range.ts'
export { buildChatPrompt, buildSyncPrompt } from './prompt.ts'
export type { SessionBridge, SessionControllerLike } from './session-bridge.ts'
export type { ReaderFetchRoute } from './routes.ts'
