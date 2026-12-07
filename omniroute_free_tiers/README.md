# OmniRoute 免费额度同步

每天从 OmniRoute 最新的 `release/vX.Y.Z` 分支提取免费额度的 provider，生成 CLIProxyAPI 的 `openai-compatibility` 配置片段。

## 文件

| 文件 | 说明 |
| --- | --- |
| `sync.mjs` | 零依赖生成脚本：解析 OmniRoute 的 `freeModelCatalog.data.ts` 和 `providers/registry/**`。 |
| `providers.yaml` | 生成结果，可直接并入 CLIProxyAPI 的 `config.yaml`。 |
| `snapshot.json` | 上次生成的状态，用于判断有无变化；内容不变时 workflow 不会提交。 |
| `report.md` | 本次运行的差异报告（未纳入 git）。 |

工作流见 [omniroute_free_tiers.yml](../.github/workflows/omniroute_free_tiers.yml)。

## 筛选规则

只保留同时满足以下条件的 provider：

- OmniRoute 免费目录中仍有有效免费行（`freeType` 不是 `discontinued`）
- `format` 为 `openai`、`executor` 为 `default`
- `authType` 为 `apikey` / `optional` / `none`
- 有静态 `baseUrl`（支持同文件常量与 `${VAR}` 模板），没有 `urlBuilder` 和 OAuth
- 未被 OmniRoute 标记 `tos: avoid`

模型列表来自免费目录里的 `modelId`，不包含已下架的模型。OAuth、web-session 和自定义 executor 的 provider 会被跳过，原因写在 `report.md`。

## 使用方式

把 `providers.yaml` 的内容合并进 CLIProxyAPI 的 `config.yaml`：

```yaml
openai-compatibility:
  - name: "groq"
    base-url: "https://api.groq.com/openai/v1"
    prefix: "groq"
    models:
      - name: "openai/gpt-oss-120b"
```

`keys` 留空，启动后在 CLIProxyAPI Management Center 的「AI Providers → OpenAI 兼容」里点对应 provider 卡片添加 key。客户端调用模型时使用 `provider/model`，例如 `groq/openai/gpt-oss-120b`。

## 手动运行

```bash
node omniroute_free_tiers/sync.mjs /path/to/OmniRoute
```
