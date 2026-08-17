/**
 * Dual-auth for the harness-owned ClinePass catalog route: a pasted or
 * environment API key, or a Cline CLI/IDE WorkOS OAuth session already on
 * disk. Cline's public API accepts both as `Authorization: Bearer` ([Cline
 * authentication](https://docs.cline.bot/api/authentication)). This module
 * does not start a new OAuth client; it reuses Cline's stored account token
 * and refreshes it through Cline's documented `/api/v1/auth/refresh`.
 *
 * @module dsh-llm-pi-ai/clinepass-auth
 */

import { rename, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ApiKeyAuth, AuthContext } from '@earendil-works/pi-ai'

/** Cline's documented API-key environment variable. */
export const CLINE_PASS_API_KEY_ENV = 'CLINE_API_KEY'

/** Prefix Cline puts on WorkOS account access tokens. */
export const WORKOS_TOKEN_PREFIX = 'workos:'

/** Cline CLI provider store, tilde form so AuthContext.fileExists can see it. */
export const CLINE_CLI_PROVIDERS_PATH = '~/.cline/data/settings/providers.json'

/** pi coding-agent auth store, same tilde form. */
export const PI_AGENT_AUTH_PATH = '~/.pi/agent/auth.json'

const AUTH_FILES = [CLINE_CLI_PROVIDERS_PATH, PI_AGENT_AUTH_PATH] as const
const CLINE_PROVIDER_KEYS = ['cline-pass', 'cline'] as const
const REFRESH_URL = 'https://api.cline.bot/api/v1/auth/refresh'
const WORKOS_TOKEN_LIFETIME_MS = 55 * 60 * 1000
const WORKOS_REFRESH_MARGIN_MS = 5 * 60 * 1000
const WORKOS_REFRESH_TIMEOUT_MS = 15_000

/** One resolved bearer token plus the label Models/status can show. */
export interface ClinePassResolvedAuth {
  /** Bearer token value (API key or `workos:` access token). */
  apiKey: string
  /** Human-readable origin of the token. */
  source: string
}

/** WorkOS account tokens taken from one on-disk Cline store. */
interface StoredOAuth {
  accessToken: string
  refreshToken: string
  expiresAt: number
  path: string
  kind: 'cline-cli' | 'pi-agent'
  providerKey?: 'cline-pass' | 'cline'
}

/** Injectable I/O so unit tests never touch the operator's Cline files. */
export interface ClinePassAuthIo {
  /** Auth-store paths to read, in preference order. */
  authPaths?: readonly string[]
  /** Read one UTF-8 auth file after {@link fileExists} returned true. */
  readFile: (path: string) => string
  /** Persist rotated OAuth tokens back to the store they came from. */
  writeFile: (path: string, contents: string) => Promise<void>
  /** HTTP implementation used only for token refresh. */
  fetch: typeof globalThis.fetch
  /** Clock for expiry checks, milliseconds since epoch. */
  now: () => number
}

const defaultIo: ClinePassAuthIo = {
  readFile: path => readFileSync(expandUserPath(path), 'utf8'),
  writeFile: atomicWrite,
  fetch: (...args) => globalThis.fetch(...args),
  now: () => Date.now(),
}

/**
 * Expand a leading `~/` to the process home directory.
 * @param path - a path that may start with `~/`.
 * @returns the absolute path.
 */
export function expandUserPath(path: string): string {
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function expiresAtOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function isWorkosToken(token: string): boolean {
  return token.startsWith(WORKOS_TOKEN_PREFIX)
}

function withWorkosPrefix(token: string): string {
  return isWorkosToken(token) ? token : `${WORKOS_TOKEN_PREFIX}${token}`
}

async function atomicWrite(path: string, contents: string): Promise<void> {
  const absolute = expandUserPath(path)
  const temp = `${absolute}.${process.pid}.tmp`
  await writeFile(temp, contents, { encoding: 'utf8', mode: 0o600 })
  await rename(temp, absolute)
}

function parseJsonFile(io: ClinePassAuthIo, path: string): Record<string, unknown> | undefined {
  let text: string
  try {
    text = io.readFile(path)
  } catch {
    // Unreadable auth file (permissions, race with Cline rewriting it). Skip
    // this store; another file or the API-key path may still succeed.
    return undefined
  }
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    // Malformed JSON is not a credential. Skip rather than failing the request.
    return undefined
  }
}

function walkClineSettings(
  parsed: Record<string, unknown>,
  visit: (settings: Record<string, unknown>, key: 'cline-pass' | 'cline') => void,
): void {
  const providers = isRecord(parsed.providers) ? parsed.providers : undefined
  if (providers === undefined) return
  for (const key of CLINE_PROVIDER_KEYS) {
    const provider = isRecord(providers[key]) ? providers[key] : undefined
    const settings = provider !== undefined && isRecord(provider.settings) ? provider.settings : undefined
    if (settings !== undefined) visit(settings, key)
  }
}

function collectStaticKeys(parsed: Record<string, unknown>): string[] {
  const keys: string[] = []
  walkClineSettings(parsed, (settings) => {
    const apiKey = stringValue(settings.apiKey)
    if (apiKey !== undefined && !isWorkosToken(apiKey)) keys.push(apiKey)
  })
  const direct = stringValue(parsed.apiKey)
  if (direct !== undefined && !isWorkosToken(direct)) keys.push(direct)
  const clinepass = parsed.clinepass
  if (typeof clinepass === 'string' && clinepass.length > 0 && !isWorkosToken(clinepass)) {
    keys.push(clinepass)
  } else if (isRecord(clinepass)) {
    const access = stringValue(clinepass.access)
    if (access !== undefined && !isWorkosToken(access)) keys.push(access)
  }
  return keys
}

function collectOAuth(parsed: Record<string, unknown>, path: string): StoredOAuth[] {
  const found: StoredOAuth[] = []
  walkClineSettings(parsed, (settings, providerKey) => {
    const auth = isRecord(settings.auth) ? settings.auth : undefined
    const accessToken = auth === undefined ? undefined : stringValue(auth.accessToken)
    const refreshToken = auth === undefined ? undefined : stringValue(auth.refreshToken)
    if (accessToken === undefined || refreshToken === undefined || !isWorkosToken(accessToken)) return
    found.push({
      accessToken,
      refreshToken,
      expiresAt: expiresAtOf(auth?.expiresAt),
      path,
      kind: 'cline-cli',
      providerKey,
    })
  })
  const clinepass = parsed.clinepass
  if (isRecord(clinepass)) {
    const accessToken = stringValue(clinepass.access)
    const refreshToken = stringValue(clinepass.refresh)
    if (accessToken !== undefined && refreshToken !== undefined && isWorkosToken(accessToken)) {
      found.push({
        accessToken,
        refreshToken,
        expiresAt: expiresAtOf(clinepass.expires),
        path,
        kind: 'pi-agent',
      })
    }
  }
  return found
}

function persistOAuth(parsed: Record<string, unknown>, stored: StoredOAuth, next: StoredOAuth): string {
  // collectOAuth only records a session when these nested records exist on
  // the same object; persist writes back into that structure.
  if (stored.kind === 'pi-agent') {
    const clinepass = parsed.clinepass as Record<string, unknown>
    clinepass.access = next.accessToken
    clinepass.refresh = next.refreshToken
    clinepass.expires = next.expiresAt
    return `${JSON.stringify(parsed, null, 2)}\n`
  }
  const providers = parsed.providers as Record<string, unknown>
  const provider = providers[stored.providerKey as 'cline-pass' | 'cline'] as Record<string, unknown>
  const settings = provider.settings as Record<string, unknown>
  const auth = settings.auth as Record<string, unknown>
  auth.accessToken = next.accessToken
  auth.refreshToken = next.refreshToken
  auth.expiresAt = next.expiresAt
  return `${JSON.stringify(parsed, null, 2)}\n`
}

async function refreshOAuth(stored: StoredOAuth, io: ClinePassAuthIo): Promise<StoredOAuth> {
  let response: Response
  try {
    response = await io.fetch(REFRESH_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ granttype: 'refresh_token', refreshToken: stored.refreshToken }),
      signal: AbortSignal.timeout(WORKOS_REFRESH_TIMEOUT_MS),
    })
  } catch (error: unknown) {
    const timedOut = error instanceof Error
      && (error.name === 'TimeoutError' || error.name === 'AbortError')
    throw new Error(
      timedOut
        ? 'ClinePass OAuth refresh timed out; run `cline auth` or paste an API key from app.cline.bot'
        : 'ClinePass OAuth refresh failed; run `cline auth` or paste an API key from app.cline.bot',
      { cause: error },
    )
  }
  if (!response.ok) {
    throw new Error(
      `ClinePass OAuth refresh failed (${String(response.status)}); run \`cline auth\` or paste an API key from app.cline.bot`,
    )
  }
  let body: unknown
  try {
    body = await response.json()
  } catch (error: unknown) {
    throw new Error(
      'ClinePass OAuth refresh returned no tokens; run `cline auth` or paste an API key from app.cline.bot',
      { cause: error },
    )
  }
  const envelope = isRecord(body) ? body : undefined
  const tokens = envelope !== undefined && isRecord(envelope.data) ? envelope.data : envelope
  const accessToken = tokens === undefined ? undefined : stringValue(tokens.accessToken)
  const refreshToken = tokens === undefined ? undefined : stringValue(tokens.refreshToken)
  if (accessToken === undefined || refreshToken === undefined) {
    throw new Error(
      'ClinePass OAuth refresh returned no tokens; run `cline auth` or paste an API key from app.cline.bot',
    )
  }
  return {
    ...stored,
    accessToken: withWorkosPrefix(accessToken),
    refreshToken,
    expiresAt: io.now() + WORKOS_TOKEN_LIFETIME_MS - WORKOS_REFRESH_MARGIN_MS,
  }
}

/**
 * Resolve a ClinePass bearer token from ambient stores when the harness did
 * not supply a key. Order: `CLINE_API_KEY` → Cline/pi WorkOS OAuth (refresh
 * if expired) → a static API key stored in those same files.
 * @param ctx - pi-ai auth context (env + tilde file existence).
 * @param io - filesystem and HTTP; tests inject fakes.
 * @returns the token, or `undefined` when nothing is configured.
 * @throws when a stored OAuth session must refresh and Cline's refresh
 *   endpoint fails, unless a static API key is also present in the same stores.
 */
export async function resolveClinePassAmbientAuth(
  ctx: AuthContext,
  io: Partial<ClinePassAuthIo> = {},
): Promise<ClinePassResolvedAuth | undefined> {
  const resolved: ClinePassAuthIo = { ...defaultIo, ...io }
  const fromEnv = await ctx.env(CLINE_PASS_API_KEY_ENV)
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return { apiKey: fromEnv, source: CLINE_PASS_API_KEY_ENV }
  }

  const oauth: StoredOAuth[] = []
  const staticKeys: string[] = []
  const parsedByPath = new Map<string, Record<string, unknown>>()
  for (const path of resolved.authPaths ?? AUTH_FILES) {
    if (!await ctx.fileExists(path)) continue
    const parsed = parseJsonFile(resolved, path)
    if (parsed === undefined) continue
    parsedByPath.set(path, parsed)
    oauth.push(...collectOAuth(parsed, path))
    staticKeys.push(...collectStaticKeys(parsed))
  }

  const session = oauth.reduce<StoredOAuth | undefined>(
    (best, current) => best === undefined || current.expiresAt > best.expiresAt ? current : best,
    undefined,
  )
  if (session !== undefined) {
    try {
      const fresh = session.expiresAt > resolved.now() + WORKOS_REFRESH_MARGIN_MS
        ? session
        : await refreshOAuth(session, resolved)
      if (fresh === session) {
        return { apiKey: session.accessToken, source: 'ClinePass OAuth' }
      }
      try {
        await resolved.writeFile(
          session.path,
          persistOAuth(parsedByPath.get(session.path) as Record<string, unknown>, session, fresh),
        )
      } catch {
        // Rotation already happened server-side; keep the in-memory token
        // for this request even if the on-disk store cannot be updated.
      }
      return { apiKey: fresh.accessToken, source: 'ClinePass OAuth' }
    } catch (error: unknown) {
      if (staticKeys[0] === undefined) throw error
    }
  }

  const staticKey = staticKeys[0]
  if (staticKey !== undefined) return { apiKey: staticKey, source: 'ClinePass API key' }
  return undefined
}

/**
 * Api-key auth that honours a harness-resolved override, then Cline ambient
 * discovery (env, OAuth session, stored key).
 * @param io - filesystem and HTTP; omitted in production.
 * @returns the catalog provider's api-key method.
 */
export function clinePassApiKeyAuth(io: Partial<ClinePassAuthIo> = {}): ApiKeyAuth {
  return {
    name: 'ClinePass',
    resolve: async ({ ctx, credential }) => {
      if (credential?.key !== undefined && credential.key.length > 0) {
        return { auth: { apiKey: credential.key }, source: 'ClinePass API key' }
      }
      const ambient = await resolveClinePassAmbientAuth(ctx, io)
      if (ambient === undefined) return { auth: {}, source: 'ClinePass' }
      return { auth: { apiKey: ambient.apiKey }, source: ambient.source }
    },
  }
}
