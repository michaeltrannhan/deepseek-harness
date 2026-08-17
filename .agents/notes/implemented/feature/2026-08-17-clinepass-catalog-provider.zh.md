# Agent Note: 将 ClinePass 作为 harness 自有 catalog 提供方

Status: implemented

[English](2026-08-17-clinepass-catalog-provider.md) | 中文

## 问题

ClinePass 是 Cline 为 ClinePass 订阅模型集合提供的 OpenAI 兼容 Chat Completions 网关。已经持有 ClinePass 密钥的 DeepSeek Harness 运维方，必须把公开端点、`openai-completions` 以及每个 `cline-pass/` 模型 slug 手工声明为自定义提供方。pi-ai 0.82.1 不附带 `cline-pass` 内置项，因此设置 → 模型 → 添加提供方无法像提供 Anthropic 或 OpenAI 那样提供它。Cline 的产品登录是 OAuth（Sign In / `cline auth`）；Cline 也为第三方工具文档化了控制台 API 密钥。仅支持 API 密钥的 catalog 路由会拒绝用户已经持有的会话。

## 决策

`dsh-llm-pi-ai` 用 harness 自有的 `cline-pass` 提供方补充已安装 catalog。该路由继承 `https://api.cline.bot/api/v1`、`openai-completions`，以及 [Cline 的 ClinePass 文档](https://docs.cline.bot/getting-started/clinepass) 中的模型 slug。添加提供方列出 `cline-pass`，且 `declared: false`。catalog 认证方法是 `clinepass-auth.ts` 中的 `clinePassApiKeyAuth`：harness 提供的密钥（模型页粘贴，或 `apiKeyEnv: CLINE_API_KEY`）优先；未点名凭据时，解析顺序是环境中的 `CLINE_API_KEY`，然后是 `~/.cline/data/settings/providers.json`（先 `cline-pass` 再 `cline`）与 `~/.pi/agent/auth.json` 中最新的 WorkOS 会话（距过期不足五分钟则经 `POST https://api.cline.bot/api/v1/auth/refresh` 刷新），最后是这些文件中的静态 API 密钥。刷新会把轮换后的 token 写回，以免 Cline CLI/IDE 失效。DeepSeek Harness 不启动新的 WorkOS 客户端。模型页把粘贴的密钥存到 Cline 文档中的 `CLINE_API_KEY` 下，而不是通用的 `CLINE_PASS_API_KEY` 拼写。`$DSH_HOME/settings.yaml` 中的 profile：

```yaml
llm-pi-ai:
  providers:
    # OAuth: reuse `cline auth` / the Cline extension.
    cline-pass: {}
    # API key fallback:
    # cline-pass:
    #   apiKeyEnv: CLINE_API_KEY
```

产品组合面仍然以休眠姿态挂载 `llm-pi-ai`；加入 ClinePass 不会创建一条已激活路由，也不会新增专用适配器包。如果后续 pi-ai 版本附带 `cline-pass`，harness catalog 仍会覆盖该 id，使本适配器继续服务文档中的 ClinePass 端点与 slug。

## 测试

`packages/llm/llm-pi-ai/tests/clinepass.spec.ts` 断言 catalog 成员身份、继承的模型、api-key 解析、无网络调用的发现、一次 mock Chat Completions 往返，以及未点名凭据的 profile 下的环境 `CLINE_API_KEY`。`packages/llm/llm-pi-ai/tests/clinepass-auth.spec.ts` 断言环境优先于 OAuth、未过期复用、刷新并写回、刷新失败回退，以及临时文件上的默认文件系统 I/O。测试注入 `fileExists: false` 或自定义 `authPaths`，因此不会读取运维方的 `~/.cline`。`packages/client/ui-settings-models` 断言 `deriveKeyRef('cline-pass')` 为 `CLINE_API_KEY`。Web 添加提供方快照在 pi-ai 内置项之后包含 `option "cline-pass"`。

## 考虑过的替代方案

**像 `llm-deepseek` 那样新增始终启用的专用 `llm-clinepass` 包。** 否决，因为始终启用的卡片会改动模型页空快照，以及禁用 `llm-deepseek` 的 Web 回放脚手架；ClinePass 是可选 catalog 提供方，不是产品原生卡片。

**在基础 bundle 里为 `cline-pass` 配置默认已激活的 `llm-pi-ai` profile。** 否决，因为产品以休眠姿态挂载 `llm-pi-ai`；组合面级的已激活路由会在用户添加之前就注册提供方，并搅动同一批快照。

**只把它文档化为自定义提供方。** 否决，因为公开端点、协议和模型列表已知且稳定；要求每个用户重述它们，正是添加提供方要关闭的缺口。

**再包一层 `PiAiAdapter` 实例。** 否决，因为一个适配器已经拥有 catalog 字典；第二个实例会拆分可配置提供方目录，并在路由所有权上冲突。

**只支持 OAuth，去掉 API 密钥。** 否决，因为 Cline 为第三方工具文档化了控制台密钥，生成密钥仍是有效路径。

**在 DeepSeek Harness 里启动新的 WorkOS 或 device-code 客户端。** 否决，因为那会冒充 Cline 的 OAuth 客户端。harness 内登录是在 `cline auth` 或 Cline 扩展 Sign In 之后，添加提供方并留空密钥。

## 后果

添加提供方按 catalog 顺序把 `cline-pass` 放在最后，追加在 pi-ai 内置项之后。从模型页存入的 ClinePass 密钥引用为 `CLINE_API_KEY`。省略 `apiKeyEnv` 会在磁盘上已有 Cline OAuth 会话时复用它；具名密钥不会回落到该会话。Qwen3.8 Max 使用 models.dev 上公布的 Qwen3.7 Max 上下文与输出上限，因为 models.dev 没有为 Qwen3.8 Max 列出不同窗口。默认单元套件不含对真实 Cline API 的覆盖；部署方用 Cline OAuth 会话或 `CLINE_API_KEY` 验证。
