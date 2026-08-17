import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { createModels, getSupportedThinkingLevels } from '@earendil-works/pi-ai'
import {
  catalogModels,
  catalogProvider,
  catalogProviderIds,
  catalogProviderTakesApiKey,
} from '../src/catalog.ts'
import {
  CLINE_PASS_API_KEY_ENV,
  CLINE_PASS_PROVIDER,
  CLINE_PASS_PUBLIC_BASE_URL,
  clinePassCatalogProvider,
  withClinePassCatalogIds,
} from '../src/clinepass.ts'
import { resolveProfiles } from '../src/config.ts'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'

const KEY_ENV = 'PI_TEST_KEY'

beforeEach(() => {
  vi.stubEnv(KEY_ENV, 'test-key')
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await closeMockServers()
})

async function harness(config: LlmPiAi.Config): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LlmPiAi, config)
  return ctx
}

describe('ClinePass catalog ids', () => {
  it('appends the route when pi-ai does not ship it, and leaves a shipped id in place', () => {
    expect(withClinePassCatalogIds(['openai', 'anthropic']))
      .toEqual(['openai', 'anthropic', CLINE_PASS_PROVIDER])
    const shipped = ['openai', CLINE_PASS_PROVIDER, 'anthropic']
    expect(withClinePassCatalogIds(shipped)).toBe(shipped)
  })
})

describe('ClinePass catalog provider', () => {
  it('offers cline-pass as a catalog route, not a hand-declared one', async () => {
    const ctx = await harness({})
    expect(catalogProviderIds()).toContain(CLINE_PASS_PROVIDER)
    expect(catalogProviderIds().at(-1)).toBe(CLINE_PASS_PROVIDER)
    expect(catalogProviderTakesApiKey(CLINE_PASS_PROVIDER)).toBe(true)
    expect(ctx.llm.listConfigurableProviders()).toContainEqual({
      provider: CLINE_PASS_PROVIDER,
      displayName: CLINE_PASS_PROVIDER,
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', CLINE_PASS_PROVIDER],
      declared: false,
    })
  })

  it('ships the public Cline Chat Completions prefix and api-key auth', () => {
    const provider = catalogProvider(CLINE_PASS_PROVIDER)
    expect(provider?.baseUrl).toBe(CLINE_PASS_PUBLIC_BASE_URL)
    expect(provider?.auth.apiKey?.name).toBe('ClinePass')
    expect(clinePassCatalogProvider().baseUrl).toBe(CLINE_PASS_PUBLIC_BASE_URL)
  })

  it('resolves a harness-supplied key and reports unconfigured without one', async () => {
    const auth = catalogProvider(CLINE_PASS_PROVIDER)?.auth.apiKey
    if (auth === undefined) throw new Error('ClinePass catalog auth is missing')
    const ctx = { env: async () => undefined, fileExists: async () => false }

    expect(await auth.resolve({ ctx })).toEqual({ auth: {}, source: 'ClinePass' })
    expect(await auth.resolve({ ctx, credential: { type: 'api_key', key: 'k' } }))
      .toEqual({ auth: { apiKey: 'k' }, source: 'ClinePass API key' })
  })

  it('inherits the catalog models when a profile lists none', () => {
    const resolved = resolveProfiles({
      [CLINE_PASS_PROVIDER]: { apiKeyEnv: CLINE_PASS_API_KEY_ENV },
    })
    const built = resolved.get(CLINE_PASS_PROVIDER)?.piProvider
    const catalog = [...catalogModels(CLINE_PASS_PROVIDER).values()]
    const models = built?.getModels() ?? []

    expect(catalog.map(model => model.id)).toEqual(expect.arrayContaining([
      'cline-pass/deepseek-v4-flash',
      'cline-pass/deepseek-v4-pro',
      'cline-pass/qwen3.7-max',
      'cline-pass/qwen3.8-max',
    ]))
    expect(models.map(model => model.id)).toEqual(catalog.map(model => model.id))
    expect(models.every(model => model.baseUrl === CLINE_PASS_PUBLIC_BASE_URL)).toBe(true)
    expect(models.every(model => model.api === 'openai-completions')).toBe(true)
    const flash = models.find(model => model.id === 'cline-pass/deepseek-v4-flash')
    if (flash === undefined) throw new Error('ClinePass catalog ships no deepseek-v4-flash')
    expect(getSupportedThinkingLevels(flash)).toEqual(['off', 'high', 'max'])
  })

  it('lists and resolves catalog models through the llm seam', async () => {
    const ctx = await harness({
      providers: { [CLINE_PASS_PROVIDER]: { apiKeyEnv: KEY_ENV } },
    })

    const listed = await ctx.llm.listModels(CLINE_PASS_PROVIDER)
    expect(listed.map(model => model.id)).toContain('cline-pass/deepseek-v4-flash')
    const info = await ctx.llm.resolveModelInfo(CLINE_PASS_PROVIDER, 'cline-pass/deepseek-v4-flash')
    expect(info).toMatchObject({
      provider: CLINE_PASS_PROVIDER,
      id: 'cline-pass/deepseek-v4-flash',
      name: 'DeepSeek V4 Flash',
      context: { contextWindow: 1_000_000 },
    })
  })

  it('answers model discovery from the catalog with no network call', async () => {
    const server = await mockServer([])
    const ctx = await harness({})

    const models = await ctx.llm.discoverModels('llm-pi-ai', {
      provider: CLINE_PASS_PROVIDER,
      baseURL: server.url,
    })

    expect(models.map(model => model.id)).toContain('cline-pass/deepseek-v4-flash')
    expect(models.every(model => (model.contextWindow ?? 0) > 0 && (model.maxTokens ?? 0) > 0)).toBe(true)
    expect(server.paths).toEqual([])
  })

  it('streams Chat Completions against a local stand-in of the public prefix', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness({
      providers: {
        [CLINE_PASS_PROVIDER]: {
          apiKeyEnv: KEY_ENV,
          baseURL: `${server.url}/api/v1`,
        },
      },
    })

    const result = await assemble(ctx, {
      provider: CLINE_PASS_PROVIDER,
      model: 'cline-pass/deepseek-v4-flash',
      messages: [],
    })

    expect(result.finish).toEqual({ kind: 'stop' })
    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(server.paths).toEqual(['/api/v1/chat/completions'])
    expect(server.headers[0]?.authorization).toBe('Bearer test-key')
  })

  it('streams with CLINE_API_KEY when the profile names no credential', async () => {
    vi.stubEnv('CLINE_API_KEY', 'ambient-cline')
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness({
      providers: {
        [CLINE_PASS_PROVIDER]: { baseURL: `${server.url}/api/v1` },
      },
    })

    const result = await assemble(ctx, {
      provider: CLINE_PASS_PROVIDER,
      model: 'cline-pass/deepseek-v4-flash',
      messages: [],
    })

    expect(result.finish).toEqual({ kind: 'stop' })
    expect(server.headers[0]?.authorization).toBe('Bearer ambient-cline')
  })

  it('honours a per-request key override on the reused catalog provider', async () => {
    const resolved = resolveProfiles({ [CLINE_PASS_PROVIDER]: { apiKeyEnv: KEY_ENV } })
    const provider = resolved.get(CLINE_PASS_PROVIDER)?.piProvider
    if (provider === undefined) throw new Error('the cline-pass route built no provider')
    const models = createModels()
    models.setProvider(provider)
    const [model] = provider.getModels()
    if (model === undefined) throw new Error('the cline-pass route resolved no models')
    const auth = await models.getAuth(model, { apiKey: 'cline-token' })
    expect(auth?.auth.apiKey).toBe('cline-token')
  })
})
