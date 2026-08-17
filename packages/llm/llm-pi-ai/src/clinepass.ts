/**
 * Harness-owned ClinePass catalog: Cline's OpenAI-compatible Chat Completions
 * gateway for the ClinePass subscription model set. pi-ai does not ship this
 * provider; the adapter supplies the public endpoint and model ids from
 * Cline's ClinePass docs so Settings → Models → Add provider can offer it
 * the same way it offers Anthropic or OpenAI. Auth is a Cline API key or a
 * reused Cline OAuth session; see `clinepass-auth.ts`.
 *
 * @module dsh-llm-pi-ai/clinepass
 */

import { createProvider } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import type { Model, OpenAICompletionsCompat, Provider, ThinkingLevelMap } from '@earendil-works/pi-ai'
import { clinePassApiKeyAuth } from './clinepass-auth.ts'

export { CLINE_PASS_API_KEY_ENV } from './clinepass-auth.ts'

/** Provider route id and Models-page picker key. */
export const CLINE_PASS_PROVIDER = 'cline-pass'

/** Public Cline Chat Completions prefix, including `/api/v1`. */
export const CLINE_PASS_PUBLIC_BASE_URL = 'https://api.cline.bot/api/v1'

/** Pricing is unused by the harness; this is the absence of a rate, not $0. */
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

/**
 * Offers Off (send nothing), High, and Max. Undeclared pi-ai levels stay
 * unsupported so a ClinePass model is not advertised with efforts the gateway
 * does not document.
 */
const REASONING_MAP: ThinkingLevelMap = {
  minimal: null,
  low: null,
  medium: null,
  high: 'high',
  xhigh: null,
  max: 'max',
}

/** Cline's OpenAI-compatible reasoning dialect (`delta.reasoning`). */
const COMPAT: OpenAICompletionsCompat = {
  thinkingFormat: 'openai',
  supportsReasoningEffort: true,
}

/** One ClinePass catalog row: official model id plus selector metadata. */
interface ClinePassModelSpec {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
}

/**
 * ClinePass subscription models from
 * https://docs.cline.bot/getting-started/clinepass — context and output caps
 * from models.dev where published; Qwen3.8 Max uses the Qwen3.7 Max window.
 */
const MODEL_SPECS: readonly ClinePassModelSpec[] = [
  { id: 'cline-pass/glm-5.2', name: 'GLM-5.2', contextWindow: 1_000_000, maxTokens: 131_072 },
  { id: 'cline-pass/kimi-k3', name: 'Kimi K3', contextWindow: 1_048_576, maxTokens: 131_072 },
  { id: 'cline-pass/kimi-k2.7-code', name: 'Kimi K2.7 Code', contextWindow: 262_144, maxTokens: 262_144 },
  { id: 'cline-pass/kimi-k2.6', name: 'Kimi K2.6', contextWindow: 262_144, maxTokens: 262_144 },
  { id: 'cline-pass/deepseek-v4-pro', name: 'DeepSeek V4 Pro', contextWindow: 1_000_000, maxTokens: 384_000 },
  { id: 'cline-pass/deepseek-v4-flash', name: 'DeepSeek V4 Flash', contextWindow: 1_000_000, maxTokens: 384_000 },
  { id: 'cline-pass/mimo-v2.5', name: 'MiMo-V2.5', contextWindow: 1_048_576, maxTokens: 131_072 },
  { id: 'cline-pass/mimo-v2.5-pro', name: 'MiMo-V2.5-Pro', contextWindow: 1_048_576, maxTokens: 131_072 },
  { id: 'cline-pass/minimax-m3', name: 'MiniMax M3', contextWindow: 512_000, maxTokens: 128_000 },
  { id: 'cline-pass/qwen3.8-max', name: 'Qwen3.8 Max', contextWindow: 1_000_000, maxTokens: 65_536 },
  { id: 'cline-pass/qwen3.7-max', name: 'Qwen3.7 Max', contextWindow: 1_000_000, maxTokens: 65_536 },
  { id: 'cline-pass/qwen3.7-plus', name: 'Qwen3.7 Plus', contextWindow: 1_000_000, maxTokens: 64_000 },
]

function clinePassModel(spec: ClinePassModelSpec): Model<'openai-completions'> {
  return {
    id: spec.id,
    name: spec.name,
    api: 'openai-completions',
    provider: CLINE_PASS_PROVIDER,
    baseUrl: CLINE_PASS_PUBLIC_BASE_URL,
    reasoning: true,
    thinkingLevelMap: REASONING_MAP,
    input: ['text'],
    cost: NO_COST,
    contextWindow: spec.contextWindow,
    maxTokens: spec.maxTokens,
    compat: COMPAT,
  }
}

/**
 * Join ClinePass onto a pi-ai builtin id list without duplicating it when a
 * future pi-ai release ships the same route.
 * @param shipped - `getBuiltinProviders()` (or a test double).
 * @returns shipped ids plus `cline-pass` when it is absent.
 */
export function withClinePassCatalogIds(shipped: readonly string[]): readonly string[] {
  if (shipped.includes(CLINE_PASS_PROVIDER)) return shipped
  return [...shipped, CLINE_PASS_PROVIDER]
}

/**
 * Static ClinePass provider reused by catalog routes that keep the catalog protocol.
 * @returns the catalog provider.
 */
export function clinePassCatalogProvider(): Provider<'openai-completions'> {
  return createProvider({
    id: CLINE_PASS_PROVIDER,
    name: 'ClinePass',
    baseUrl: CLINE_PASS_PUBLIC_BASE_URL,
    auth: { apiKey: clinePassApiKeyAuth() },
    models: MODEL_SPECS.map(clinePassModel),
    api: openAICompletionsApi(),
  })
}
