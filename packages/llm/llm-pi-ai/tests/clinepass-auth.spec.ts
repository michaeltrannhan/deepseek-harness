import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AuthContext } from '@earendil-works/pi-ai'
import {
  CLINE_CLI_PROVIDERS_PATH,
  CLINE_PASS_API_KEY_ENV,
  PI_AGENT_AUTH_PATH,
  WORKOS_TOKEN_PREFIX,
  clinePassApiKeyAuth,
  expandUserPath,
  resolveClinePassAmbientAuth,
} from '../src/clinepass-auth.ts'

const temps: string[] = []

afterEach(async () => {
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function ctx(options: {
  env?: Record<string, string | undefined>
  files?: ReadonlySet<string>
}): AuthContext {
  return {
    env: async name => options.env?.[name],
    fileExists: async path => options.files?.has(path) ?? false,
  }
}

function io(files: Record<string, string>, extra: {
  fetch?: typeof fetch
  now?: number
  writes?: string[]
  writeError?: boolean
} = {}) {
  return {
    readFile: (path: string) => {
      const text = files[path]
      if (text === undefined) throw new Error('ENOENT')
      return text
    },
    writeFile: async (path: string, contents: string) => {
      if (extra.writeError === true) throw new Error('EACCES')
      extra.writes?.push(path)
      files[path] = contents
    },
    fetch: extra.fetch ?? (async () => new Response('{}', { status: 500 })),
    now: () => extra.now ?? 1_000_000,
  }
}

function clineCliStore(options: {
  access: string
  refresh: string
  expiresAt: number
  provider?: 'cline-pass' | 'cline'
  apiKey?: string
}): string {
  const key = options.provider ?? 'cline-pass'
  return JSON.stringify({
    providers: {
      [key]: {
        settings: {
          provider: key,
          ...options.apiKey === undefined ? {} : { apiKey: options.apiKey },
          auth: {
            accessToken: options.access,
            refreshToken: options.refresh,
            expiresAt: options.expiresAt,
          },
        },
      },
    },
  })
}

describe('expandUserPath', () => {
  it('expands a leading tilde and leaves other paths alone', () => {
    expect(expandUserPath('/abs/path')).toBe('/abs/path')
    expect(expandUserPath('~/rel')).toBe(join(homedir(), 'rel'))
  })
})

describe('clinePassApiKeyAuth', () => {
  it('uses a harness-supplied key and otherwise reports unconfigured', async () => {
    const auth = clinePassApiKeyAuth({
      ...io({}),
      authPaths: [],
    })
    const empty = ctx({})
    expect(await auth.resolve({ ctx: empty })).toEqual({ auth: {}, source: 'ClinePass' })
    expect(await auth.resolve({ ctx: empty, credential: { type: 'api_key', key: '' } }))
      .toEqual({ auth: {}, source: 'ClinePass' })
    expect(await auth.resolve({ ctx: empty, credential: { type: 'api_key', key: 'k' } }))
      .toEqual({ auth: { apiKey: 'k' }, source: 'ClinePass API key' })
  })

  it('prefers CLINE_API_KEY over on-disk OAuth', async () => {
    const files = {
      [CLINE_CLI_PROVIDERS_PATH]: clineCliStore({
        access: `${WORKOS_TOKEN_PREFIX}oauth`,
        refresh: 'rt',
        expiresAt: 9_000_000,
      }),
    }
    const resolved = await resolveClinePassAmbientAuth(
      ctx({ env: { [CLINE_PASS_API_KEY_ENV]: 'env-key' }, files: new Set([CLINE_CLI_PROVIDERS_PATH]) }),
      io(files),
    )
    expect(resolved).toEqual({ apiKey: 'env-key', source: CLINE_PASS_API_KEY_ENV })
  })

  it('treats a blank CLINE_API_KEY as missing', async () => {
    const resolved = await resolveClinePassAmbientAuth(
      ctx({ env: { [CLINE_PASS_API_KEY_ENV]: '' } }),
      io({}),
    )
    expect(resolved).toBeUndefined()
  })
})

describe('ClinePass ambient OAuth', () => {
  it('reuses an unexpired WorkOS session without refreshing', async () => {
    const files = {
      [CLINE_CLI_PROVIDERS_PATH]: clineCliStore({
        access: `${WORKOS_TOKEN_PREFIX}live`,
        refresh: 'rt',
        expiresAt: 9_000_000,
      }),
    }
    const writes: string[] = []
    const resolved = await resolveClinePassAmbientAuth(
      ctx({ files: new Set([CLINE_CLI_PROVIDERS_PATH]) }),
      io(files, { writes, now: 1_000_000 }),
    )
    expect(resolved).toEqual({ apiKey: `${WORKOS_TOKEN_PREFIX}live`, source: 'ClinePass OAuth' })
    expect(writes).toEqual([])
  })

  it('picks the freshest of several stored sessions', async () => {
    const files = {
      [CLINE_CLI_PROVIDERS_PATH]: JSON.stringify({
        providers: {
          'cline-pass': {
            settings: {
              auth: {
                accessToken: `${WORKOS_TOKEN_PREFIX}old`,
                refreshToken: 'rt-old',
                expiresAt: 2_000_000,
              },
            },
          },
          cline: {
            settings: {
              auth: {
                accessToken: `${WORKOS_TOKEN_PREFIX}new`,
                refreshToken: 'rt-new',
                expiresAt: 8_000_000,
              },
            },
          },
        },
      }),
      [PI_AGENT_AUTH_PATH]: JSON.stringify({
        clinepass: {
          type: 'oauth',
          access: `${WORKOS_TOKEN_PREFIX}mid`,
          refresh: 'rt-mid',
          expires: 5_000_000,
        },
      }),
    }
    const resolved = await resolveClinePassAmbientAuth(
      ctx({ files: new Set([CLINE_CLI_PROVIDERS_PATH, PI_AGENT_AUTH_PATH]) }),
      io(files, { now: 1_000_000 }),
    )
    expect(resolved?.apiKey).toBe(`${WORKOS_TOKEN_PREFIX}new`)
  })

  it('refreshes an expired session, prefixes a bare JWT, and writes the rotation back', async () => {
    const files = {
      [CLINE_CLI_PROVIDERS_PATH]: clineCliStore({
        access: `${WORKOS_TOKEN_PREFIX}stale`,
        refresh: 'rt-old',
        expiresAt: 1_000,
        provider: 'cline',
      }),
    }
    const writes: string[] = []
    const resolved = await resolveClinePassAmbientAuth(
      ctx({ files: new Set([CLINE_CLI_PROVIDERS_PATH]) }),
      io(files, {
        writes,
        now: 1_000_000,
        fetch: async () => new Response(JSON.stringify({
          data: { accessToken: 'bare-jwt', refreshToken: 'rt-new' },
        }), { status: 200 }),
      }),
    )
    expect(resolved).toEqual({ apiKey: `${WORKOS_TOKEN_PREFIX}bare-jwt`, source: 'ClinePass OAuth' })
    expect(writes).toEqual([CLINE_CLI_PROVIDERS_PATH])
    expect(JSON.parse(files[CLINE_CLI_PROVIDERS_PATH] ?? '{}')).toMatchObject({
      providers: { cline: { settings: { auth: { refreshToken: 'rt-new' } } } },
    })
  })

  it('keeps the refreshed token when writing the store fails', async () => {
    const files = {
      [PI_AGENT_AUTH_PATH]: JSON.stringify({
        clinepass: {
          type: 'oauth',
          access: `${WORKOS_TOKEN_PREFIX}stale`,
          refresh: 'rt',
          expires: 1,
        },
      }),
    }
    const resolved = await resolveClinePassAmbientAuth(
      ctx({ files: new Set([PI_AGENT_AUTH_PATH]) }),
      io(files, {
        writeError: true,
        now: 1_000_000,
        fetch: async () => new Response(JSON.stringify({
          accessToken: `${WORKOS_TOKEN_PREFIX}fresh`,
          refreshToken: 'rt2',
        }), { status: 200 }),
      }),
    )
    expect(resolved?.apiKey).toBe(`${WORKOS_TOKEN_PREFIX}fresh`)
  })

  it('falls through to a stored static key when OAuth refresh fails', async () => {
    const files = {
      [CLINE_CLI_PROVIDERS_PATH]: clineCliStore({
        access: `${WORKOS_TOKEN_PREFIX}stale`,
        refresh: 'rt',
        expiresAt: 1,
        apiKey: 'file-key',
      }),
    }
    const resolved = await resolveClinePassAmbientAuth(
      ctx({ files: new Set([CLINE_CLI_PROVIDERS_PATH]) }),
      io(files, {
        now: 1_000_000,
        fetch: async () => new Response('nope', { status: 401 }),
      }),
    )
    expect(resolved).toEqual({ apiKey: 'file-key', source: 'ClinePass API key' })
  })

  it('names a failed refresh that has no static-key fallback', async () => {
    const files = {
      [CLINE_CLI_PROVIDERS_PATH]: clineCliStore({
        access: `${WORKOS_TOKEN_PREFIX}stale`,
        refresh: 'rt',
        expiresAt: 1,
      }),
    }
    await expect(resolveClinePassAmbientAuth(
      ctx({ files: new Set([CLINE_CLI_PROVIDERS_PATH]) }),
      io(files, { now: 1_000_000, fetch: async () => new Response('nope', { status: 401 }) }),
    )).rejects.toThrow(/OAuth refresh failed \(401\)/)
  })

  it('names a refresh that returns no tokens, times out, or cannot reach the endpoint', async () => {
    const files = {
      [CLINE_CLI_PROVIDERS_PATH]: clineCliStore({
        access: `${WORKOS_TOKEN_PREFIX}stale`,
        refresh: 'rt',
        expiresAt: 1,
      }),
    }
    const run = (fetch: typeof globalThis.fetch) => resolveClinePassAmbientAuth(
      ctx({ files: new Set([CLINE_CLI_PROVIDERS_PATH]) }),
      io(files, { now: 1_000_000, fetch }),
    )
    await expect(run(async () => new Response('{}', { status: 200 })))
      .rejects.toThrow(/returned no tokens/)
    await expect(run(async () => new Response('[]', { status: 200 })))
      .rejects.toThrow(/returned no tokens/)
    await expect(run(async () => new Response('not-json', { status: 200 })))
      .rejects.toThrow(/returned no tokens/)
    const abort = new Error('aborted')
    abort.name = 'AbortError'
    await expect(run(async () => { throw abort })).rejects.toThrow(/timed out/)
    const timeout = new Error('timed out')
    timeout.name = 'TimeoutError'
    await expect(run(async () => { throw timeout })).rejects.toThrow(/timed out/)
    await expect(run(async () => { throw new Error('ECONNREFUSED') })).rejects.toThrow(/refresh failed/)
  })

  it('skips unreadable or malformed stores and non-WorkOS tokens', async () => {
    const files: Record<string, string> = {
      [CLINE_CLI_PROVIDERS_PATH]: 'not-json',
      [PI_AGENT_AUTH_PATH]: JSON.stringify({
        clinepass: { access: 'not-workos', refresh: 'rt', expires: 9_000_000 },
        apiKey: 'direct-key',
      }),
    }
    const throwingIo = io(files)
    throwingIo.readFile = (path: string) => {
      if (path === CLINE_CLI_PROVIDERS_PATH) return files[path] ?? ''
      throw new Error('EACCES')
    }
    const resolved = await resolveClinePassAmbientAuth(
      ctx({ files: new Set([CLINE_CLI_PROVIDERS_PATH, PI_AGENT_AUTH_PATH]) }),
      throwingIo,
    )
    // CLI file is malformed; pi file throws on read, so nothing is collected.
    expect(resolved).toBeUndefined()

    const fromPi = await resolveClinePassAmbientAuth(
      ctx({ files: new Set([PI_AGENT_AUTH_PATH]) }),
      io({
        [PI_AGENT_AUTH_PATH]: JSON.stringify({
          clinepass: { access: 'not-workos', refresh: 'rt' },
          apiKey: 'direct-key',
        }),
      }),
    )
    expect(fromPi).toEqual({ apiKey: 'direct-key', source: 'ClinePass API key' })
  })

  it('reads a static key from Cline CLI settings and a string clinepass field', async () => {
    const fromCli = await resolveClinePassAmbientAuth(
      ctx({ files: new Set([CLINE_CLI_PROVIDERS_PATH]) }),
      io({
        [CLINE_CLI_PROVIDERS_PATH]: JSON.stringify({
          providers: { 'cline-pass': { settings: { apiKey: 'cli-static' } } },
        }),
      }),
    )
    expect(fromCli).toEqual({ apiKey: 'cli-static', source: 'ClinePass API key' })

    const fromPi = await resolveClinePassAmbientAuth(
      ctx({ files: new Set([PI_AGENT_AUTH_PATH]) }),
      io({ [PI_AGENT_AUTH_PATH]: JSON.stringify({ clinepass: 'pi-static' }) }),
    )
    expect(fromPi).toEqual({ apiKey: 'pi-static', source: 'ClinePass API key' })
  })

  it('skips incomplete OAuth records and non-numeric expiry', async () => {
    const resolved = await resolveClinePassAmbientAuth(
      ctx({ files: new Set([CLINE_CLI_PROVIDERS_PATH]) }),
      io({
        [CLINE_CLI_PROVIDERS_PATH]: JSON.stringify({
          providers: {
            'cline-pass': { settings: { auth: { accessToken: `${WORKOS_TOKEN_PREFIX}x` } } },
            cline: { notSettings: true },
          },
        }),
      }),
    )
    expect(resolved).toBeUndefined()

    const files = {
      [PI_AGENT_AUTH_PATH]: JSON.stringify({
        clinepass: {
          access: `${WORKOS_TOKEN_PREFIX}stale`,
          refresh: 'rt',
          expires: 'soon',
        },
      }),
    }
    const refreshed = await resolveClinePassAmbientAuth(
      ctx({ files: new Set([PI_AGENT_AUTH_PATH]) }),
      io(files, {
        fetch: async () => new Response(JSON.stringify({
          accessToken: `${WORKOS_TOKEN_PREFIX}fresh`,
          refreshToken: 'rt2',
        }), { status: 200 }),
      }),
    )
    expect(refreshed?.apiKey).toBe(`${WORKOS_TOKEN_PREFIX}fresh`)
  })

  it('ignores WorkOS-shaped static keys and empty provider dicts', async () => {
    const resolved = await resolveClinePassAmbientAuth(
      ctx({ files: new Set([CLINE_CLI_PROVIDERS_PATH, PI_AGENT_AUTH_PATH]) }),
      io({
        [CLINE_CLI_PROVIDERS_PATH]: JSON.stringify({
          providers: {
            'cline-pass': { settings: { apiKey: `${WORKOS_TOKEN_PREFIX}not-static` } },
            other: { settings: {} },
          },
        }),
        [PI_AGENT_AUTH_PATH]: JSON.stringify([]),
      }),
    )
    expect(resolved).toBeUndefined()
  })
})

describe('ClinePass default filesystem I/O', () => {
  it('reads and atomically rewrites a temp auth file through the default I/O', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-clinepass-auth-'))
    temps.push(dir)
    const path = join(dir, 'auth.json')
    await writeFile(path, JSON.stringify({
      clinepass: {
        type: 'oauth',
        access: `${WORKOS_TOKEN_PREFIX}stale`,
        refresh: 'rt',
        expires: 1,
      },
    }), { encoding: 'utf8', mode: 0o600 })

    const fetchStub = (async () => new Response(JSON.stringify({
      data: { accessToken: `${WORKOS_TOKEN_PREFIX}fresh`, refreshToken: 'rt2' },
    }), { status: 200 })) as typeof fetch
    vi.stubGlobal('fetch', fetchStub)
    try {
      const resolved = await resolveClinePassAmbientAuth(
        ctx({ files: new Set([path]) }),
        { authPaths: [path] },
      )
      expect(resolved?.apiKey).toBe(`${WORKOS_TOKEN_PREFIX}fresh`)
      const stored = JSON.parse(await readFile(path, 'utf8')) as { clinepass: { refresh: string } }
      expect(stored.clinepass.refresh).toBe('rt2')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
