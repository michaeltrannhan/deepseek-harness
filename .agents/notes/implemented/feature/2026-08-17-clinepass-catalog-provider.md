# Agent Note: ClinePass as a harness-owned catalog provider

Status: implemented

English | [中文](2026-08-17-clinepass-catalog-provider.zh.md)

## Problem

ClinePass is Cline's OpenAI-compatible Chat Completions gateway for the ClinePass subscription model set. Operators of DeepSeek Harness who already hold a ClinePass key had to hand-declare the public endpoint, `openai-completions`, and every `cline-pass/` model slug as a custom provider. pi-ai 0.82.1 does not ship a `cline-pass` builtin, so Settings → Models → Add provider could not offer it the way it offers Anthropic or OpenAI. Cline's product login is OAuth (Sign In / `cline auth`); Cline also documents a dashboard API key for third-party tools. An API-key-only catalog route would reject the session the user already has.

## Decision

`dsh-llm-pi-ai` supplements the installed catalog with a harness-owned `cline-pass` provider. The route inherits `https://api.cline.bot/api/v1`, `openai-completions`, and the ClinePass model slugs from [Cline's ClinePass docs](https://docs.cline.bot/getting-started/clinepass). Add provider lists `cline-pass` with `declared: false`. The catalog auth method is `clinePassApiKeyAuth` in `clinepass-auth.ts`: a harness-supplied key (Models page paste, or `apiKeyEnv: CLINE_API_KEY`) wins; with no named credential, resolution is `CLINE_API_KEY` in the environment, then the freshest WorkOS session in `~/.cline/data/settings/providers.json` (`cline-pass` then `cline`) and `~/.pi/agent/auth.json`, refreshed through `POST https://api.cline.bot/api/v1/auth/refresh` when within five minutes of expiry, then a static API key in those same files. Refresh writes the rotated tokens back so Cline CLI/IDE keep working. DeepSeek Harness does not start a new WorkOS client. The Models page stores a pasted key under Cline's documented `CLINE_API_KEY` rather than the generic `CLINE_PASS_API_KEY` spelling. A `$DSH_HOME/settings.yaml` profile:

```yaml
llm-pi-ai:
  providers:
    # OAuth: reuse `cline auth` / the Cline extension.
    cline-pass: {}
    # API key fallback:
    # cline-pass:
    #   apiKeyEnv: CLINE_API_KEY
```

The product composition still mounts `llm-pi-ai` dormant; adding ClinePass does not create a live route or a dedicated adapter package. If a later pi-ai release ships `cline-pass`, the harness catalog still overwrites that id so the documented ClinePass endpoint and slugs remain the ones this adapter serves.

## Testing

`packages/llm/llm-pi-ai/tests/clinepass.spec.ts` asserts catalog membership, inherited models, api-key resolve, discovery without a network call, a mock Chat Completions round-trip, and ambient `CLINE_API_KEY` with a profile that names no credential. `packages/llm/llm-pi-ai/tests/clinepass-auth.spec.ts` asserts env-over-OAuth, unexpired reuse, refresh + write-back, refresh failure fallback, and default filesystem I/O on a temp file. Tests inject `fileExists: false` or custom `authPaths` so they never read the operator's `~/.cline`. `packages/client/ui-settings-models` asserts `deriveKeyRef('cline-pass')` is `CLINE_API_KEY`. The web Add provider snapshots include `option "cline-pass"` after the pi-ai builtins.

## Alternatives considered

**Dedicated `llm-clinepass` package, always-on like `llm-deepseek`.** Rejected because an always-on card would change the Models-page empty snapshot and the web replay scaffold that disables `llm-deepseek`; ClinePass is an optional catalog provider, not a product-native card.

**Default live `llm-pi-ai` profile for `cline-pass` in the base bundle.** Rejected because the product mounts `llm-pi-ai` dormant; a composition-level live route would register a provider before the user adds one and would churn the same snapshots.

**Document only as a custom provider.** Rejected because the public endpoint, protocol, and model list are known and stable; requiring every user to restate them is the gap Add provider exists to close.

**Wrap a second `PiAiAdapter` instance.** Rejected because one adapter already owns the catalog dict; a second instance would split the configurable-provider directory and collide on route ownership.

**OAuth-only, drop API keys.** Rejected because Cline documents dashboard keys for third-party tools, and generating a key remains a valid path.

**Start a new WorkOS or device-code client in DeepSeek Harness.** Rejected because that would impersonate Cline's OAuth client. In-harness login is Add provider with an empty key after `cline auth` or Cline extension Sign In.

## Consequences

Add provider offers `cline-pass` last in catalog order, appended after pi-ai builtins. A ClinePass key stored from the Models page is referenced as `CLINE_API_KEY`. Omitting `apiKeyEnv` reuses a Cline OAuth session when one exists on disk; a named key never falls through to that session. Qwen3.8 Max uses the Qwen3.7 Max context and output caps published on models.dev, because models.dev does not list a distinct window for Qwen3.8 Max. Live Cline API coverage is not part of the default unit suite; a deployment verifies with a Cline OAuth session or `CLINE_API_KEY`.
