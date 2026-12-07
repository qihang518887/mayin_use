# OmniRoute 免费额度同步

每天从 OmniRoute 最新的 `release/vX.Y.Z` 分支提取免费额度的 provider，生成 CLIProxyAPI 的 `openai-compatibility` 配置片段。

## 文件

| 文件 | 说明 |
| --- | --- |
| `sync.mjs` | 零依赖生成脚本：解析 OmniRoute 的 `freeModelCatalog.data.ts` 和 `providers/registry/**`。 |
| `apply.mjs` | 把生成结果通过 v8 Management API 合并进运行中的 CLIProxyAPI（保留已有 key）。 |
| `providers.yaml` | 生成结果，可直接并入 CLIProxyAPI 的 `config.yaml`。 |
| `snapshot.json` | 上次生成的状态，用于判断有无变化；内容不变时 workflow 不会提交。 |
| `report.md` | 本次运行的差异报告（未纳入 git）。 |

工作流见 [omniroute_free_tiers.yml](../.github/workflows/omniroute_free_tiers.yml)。

## 筛选规则

只保留同时满足以下条件的 provider：

- OmniRoute 免费目录中仍有有效免费行（`freeType` 不是 `discontinued`）
- `format` 为 `openai`、`executor` 为 `default`
- `authType` 为 `apikey` / `optional` / `none`
- 有静态 `/chat/completions` 端点（支持同文件常量与 `${VAR}` 模板），没有 `urlBuilder` 和 OAuth
- `headers` / `extraHeaders` 可静态解析，会合并为 CLIProxyAPI 的 `headers`
- 未被 OmniRoute 标记 `tos: avoid`

模型列表来自免费目录里的 `modelId`，不包含已下架的模型或 Navy 的 `shared-pool` 额度统计项。OAuth、web-session、自定义 executor、非标准端点（例如 Free-ai 的 `/v1/chat/`）及无法静态解析请求头的 provider 会被跳过，原因写在 `report.md`。

免费类型和账号门槛保存在 `snapshot.json` 的 `freeTypes` / `gates`，并写入 YAML 注释。**免费额度不等于永久免费或自动限额**：包含 `one-time-initial` 的供应商可能在赠额耗尽后收费，例如 Scaleway；脚本不会查询余额或阻止扣费。Meldport 会补上促销资金请求头，但仍需在账户和 API key 设置中关闭钱包回退。

## 使用方式

把 `providers.yaml` 的内容合并进 CLIProxyAPI 的 `config.yaml`（v8 布局，provider 组挂在 `api-keys` 下）：

```yaml
api-keys:
  openai-compatibility:
    - name: "groq"
      base-url: "https://api.groq.com/openai/v1"
      prefix: "groq"
      keys: []
      models:
        - name: "openai/gpt-oss-120b"
```

如果 `config.yaml` 里已经有 `api-keys:` 根，只把 `openai-compatibility` 列表合并进去，不要重复写 `api-keys:`。更推荐直接用下面的 `apply.mjs`，这些细节它都会处理。

所有新增 provider 都显式输出 `keys: []`，不会自动写入任何上游 key（包括匿名 key）。启动后在 CLIProxyAPI Management Center 的「AI Providers → OpenAI 兼容」里点对应 provider 卡片添加 key；后续同步会保留你填写的 key。空数组只代表配置合法，需要认证的供应商必须填 key 后才能调用。客户端调用模型时使用 `provider/model`，例如 `groq/openai/gpt-oss-120b`；设置了 alias 时使用 `provider/alias`。

## 自动合并（推荐）

前提：CLIProxyAPI 的 `config.yaml` 已设置 `management.secret-key`，管理 API 才会启用。

```powershell
$env:CLIPROXY_API="http://127.0.0.1:8317"
$env:CLIPROXY_MANAGEMENT_KEY="<management.secret-key>"

node omniroute_free_tiers/apply.mjs --dry-run   # 只预览，不写入
node omniroute_free_tiers/apply.mjs             # 合并并写回
```

也可以直接传参：`--api http://... --key ...`。

合并行为：

- 按 `name` 匹配已有 provider，不存在才追加
- 同步 `base-url`、`prefix`、`models`，并补齐缺失的默认请求头
- 保留已有 `keys`、`priority`、`disabled` 等字段；自定义请求头优先，同名匹配不区分大小写
- 同一模型的多个 `alias` 和每行的 `display-name`、`max-context-length` 等覆盖都会保留；移除不在当前清单中的模型
- `snapshot.json` 用 `retiredProviders` 累计记录以前生成、现在已退出的供应商；匹配其 `name` 和自动生成的同名 `prefix` 后，仅设置 `disabled: true`，保留 key、模型及其他设置，不碰无关 provider
- 退役供应商重新进入目录时仍保留停用状态，需要你在设置界面手动启用
- `--dry-run` 只读取配置，不写入；写入携带 ETag，遇到并发修改会失败而非覆盖

如果 CLIProxyAPI 在远端且管理 API 可访问，也可以把 `apply.mjs` 放进 GitHub Actions，用 secrets 提供地址和管理密钥。

## 在 GitHub Actions 里直接写入

在仓库 `Settings → Secrets and variables → Actions` 添加两个 Repository secret：

| Secret | 示例 | 说明 |
| --- | --- | --- |
| `CLIPROXY_API` | `https://cpa.example.com:8317` | 管理 API 根地址，不要带 `/v8/management` |
| `CLIPROXY_MANAGEMENT_KEY` | `...` | `config.yaml` 里的 `management.secret-key` |

配置后，每日 workflow 在提交变更后会直接调用 `apply.mjs` 写回；没配置时该步骤自动跳过，不影响同步。

服务端要求：

- `management.secret-key` 非空
- GitHub 的请求不是 localhost，需要 `management.allow-remote: true`
- 建议用 HTTPS 反向代理（Caddy / Nginx / Cloudflare Tunnel），不要裸 HTTP 暴露管理端口
- 管理 key 等同于完整配置权限，泄露后立即轮换

如果不想把管理端口暴露到公网，用下面的本地计划任务方案更稳妥。

## 全自动

在运行 CLIProxyAPI 的机器上加一个每日计划任务（Windows 计划任务 / cron）：

```powershell
git -C "D:\Program file\work\mayin_use" pull
node "D:\Program file\work\mayin_use\omniroute_free_tiers\apply.mjs"
```

这样 GitHub 每天更新仓库，本机每天拉取并合并，失败时脚本会以非零退出码结束。

## 手动运行

```bash
node omniroute_free_tiers/sync.mjs /path/to/OmniRoute
```

生成器会修复缺失或旧格式的 YAML；目录不变时保持 `snapshot.json` 字节不变，避免每日产生空更新。

回归测试不需要安装依赖，仅使用临时目录和本机模拟管理 API：

```bash
node --test omniroute_free_tiers/sync.test.mjs
```
