# feishu-ci-failure-action

当指定的 CI 检查步骤失败时，向飞书群发送通知，包含检查日志末尾和 GitHub Actions 运行链接。

只关注一个检查步骤，默认 ID 为 `check`。安装依赖、配置环境等其他阶段失败时不会通知；检查步骤成功、取消或被跳过时也不会通知。

## 快速接入

1. 在飞书群添加自定义机器人，将 webhook 保存为调用仓库的 Actions Secret：`FEISHU_CI_FAILURE_WEBHOOK`。
2. 为检查步骤设置 `id: check`，用 `tee` 保存日志。
3. 在同一个 Job 中，在检查步骤之后添加通知步骤。

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

jobs:
  check:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: '26.13.1'
          package-manager-cache: false
      - uses: pnpm/action-setup@v5
      - run: pnpm install --frozen-lockfile --ignore-scripts
      - id: check
        shell: bash
        run: pnpm check 2>&1 | tee "$RUNNER_TEMP/ci-check.log"
      - name: 通知飞书 CI 失败
        if: ${{ failure() && steps.check.outcome == 'failure' }}
        uses: secretmomo/github-actions/actions/feishu-ci-failure-action@v1
        with:
          webhook: ${{ secrets.FEISHU_CI_FAILURE_WEBHOOK }}
          outcome: ${{ steps.check.outcome }}
          check-step: check
          log-file: ${{ runner.temp }}/ci-check.log
```

仓库的自动发布流程同时维护具体版本标签（例如 `v1.0.1`）和主版本浮动标签（例如 `v1`）。使用 `@v1` 会跟随之后发布的 1.x 版本；使用 `@v1.0.0` 固定首发版本。首次发布前也可使用已提交代码的完整 commit SHA 验证。

明确设置 `shell: bash` 会启用 GitHub Actions 的 `pipefail`，确保检查命令的失败不会被 `tee` 的成功退出码覆盖。使用其他执行方式时，也需要保留原始命令的退出码。

示例中的 Node.js 和 pnpm 安装供调用仓库的业务检查使用，`pnpm/action-setup` 默认读取调用仓库的 `packageManager`。通知步骤使用 Runner 自带的 Node.js 24，调用 Job 的其他步骤继续使用项目配置的 Node.js。通知步骤可单独接入。未填写 webhook 时返回 `skipped`。

## 输入

| 输入 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `webhook` | 否 | 空 | 飞书自定义机器人 webhook；为空时跳过 |
| `outcome` | 否 | 空 | 推荐传入 `${{ steps.check.outcome }}`；非空时优先于 `steps` |
| `steps` | 否 | 空 | 兼容旧调用的 `${{ toJSON(steps) }}`；未提供 `outcome` 时读取目标步骤状态 |
| `check-step` | 否 | `check` | 步骤 ID，空白值回落为 `check`；使用 `steps` 时选择目标步骤，使用 `outcome` 时只影响卡片展示，换用其他步骤 ID 时必须同步设置 |
| `log-file` | 否 | 空 | 一个 UTF-8 日志文件；支持绝对路径或相对于 `GITHUB_WORKSPACE` 的路径 |
| `redact-values` | 否 | 空 | 需要隐藏的值，每行一个；忽略空白行，保留有效值的首尾空格，按原文匹配 |
| `redact-env-file` | 否 | 空 | 可选的可信 `.env` 文件路径；支持绝对路径，相对路径以 `GITHUB_WORKSPACE` 为基准，未设置时使用 cwd；仅提取长度 ≥8 的值 |

没有日志、文件不存在、无法读取或内容为空时，仍发送失败步骤和运行链接。步骤 ID 不存在、输入 JSON 无效、webhook 无效或发送失败时输出 warning，通知步骤保持成功。请求超时为 10 秒，不自动重试，避免重复通知。

`outcome` 与 `steps` 至少提供一个。有效状态为 `success`、`failure`、`cancelled`、`skipped`；缺少或无效时告警并跳过。优先使用 `outcome`，避免其他步骤的大体量 outputs 经 `toJSON(steps)` 进入环境变量，超出系统的进程启动限制。使用 `outcome` 后不要再传入完整 `steps`，否则仍会占用环境变量空间。

输出 `status` 为 `sent`、`skipped` 或 `warning`，可通过 `${{ steps.<通知步骤ID>.outputs.status }}` 读取。未预期的内部异常也保持 warning，并在步骤调试日志中记录固定的异常类型，不输出异常原文或请求载荷。

### 自定义检查步骤和日志脱敏

```yaml
- id: test
  shell: bash
  run: pnpm test 2>&1 | tee "$RUNNER_TEMP/test.log"

- name: 通知飞书测试失败
  if: ${{ failure() && steps.test.outcome == 'failure' }}
  uses: secretmomo/github-actions/actions/feishu-ci-failure-action@v1
  with:
    webhook: ${{ secrets.FEISHU_CI_FAILURE_WEBHOOK }}
    outcome: ${{ steps.test.outcome }}
    check-step: test
    log-file: ${{ runner.temp }}/test.log
    redact-env-file: .env
    redact-values: |
      ${{ secrets.API_TOKEN }}
      ${{ secrets.DATABASE_PASSWORD }}
```

上例假定检查运行前已在工作区准备好 `.env`；没有此文件时请省略 `redact-env-file`。仅希望从根目录 `.env` 加载脱敏值时可使用：

```yaml
- uses: secretmomo/github-actions/actions/feishu-ci-failure-action@v1
  if: ${{ failure() && steps.check.outcome == 'failure' }}
  with:
    webhook: ${{ secrets.FEISHU_CI_FAILURE_WEBHOOK }}
    outcome: ${{ steps.check.outcome }}
    check-step: 完整检查
    log-file: ${{ runner.temp }}/ci-check.log
    redact-env-file: .env
```

`redact-env-file` 使用 Node 内建 `parseEnv`，遵循 Node 的 `.env` 语义，支持 CRLF、`export`、注释、引号和带引号的多行值。它只读取配置，不将变量加载到进程环境。仅将解析后长度 ≥8（JavaScript 字符串长度）的值加入脱敏，避免 `PORT` 等短值过度遮盖；多行值保留为一个完整值，不按行拆分。文件值与 webhook、显式 `redact-values` 合并、去重并按长度降序匹配。长度阈值只适用于文件值，显式 `redact-values` 仍可隐藏短值。

未配置 `redact-env-file` 时不读取任何配置文件，也不自动查找 `.env` 或其他文件。仅在目标步骤失败、webhook 非空且有效、需要发送通知时读取指定文件。配置文件仅接受大小不超过 1 MiB 的普通文件；FIFO、设备、超限或读取期间检测到大小变化的文件会被拒绝。显式指定的文件缺失、不可读、不符合读取限制或没有可解析配置项时，输出固定 warning，跳过检查日志读取，发送仅含回退原因、步骤信息及运行链接的失败卡片；不回退发送原始日志。此时 `status` 为 `warning`，通知步骤仍保持成功。包含可解析项但值全部为空或少于 8 字符的文件是有效配置，只是不新增脱敏值。

webhook、`redact-values` 和符合阈值的文件值会从通知内容中移除。为避免全局日志不可读，去除首尾空白后少于 4 个字符的值只在通知内容中脱敏，不登记为全局日志掩码，仅在目标步骤失败且配置了 webhook 时输出一条不含原值的提醒。纯空白值直接跳过。掩码命令会转义百分号及换行，不输出配置内容、路径或异常原文作为诊断。

初始读取普通日志文件末尾至多 64 KiB，并读取前一个字节判断是否恰好从完整行首开始，识别 LF、CR 和 CRLF 换行；若没有可安全展示的完整非空行，则向前扩大窗口，直到找到完整行、覆盖整个文件或达到 1 MiB 上限。扩大时只读取新增部分，包含边界上下文字节的累计读取不超过 1 MiB。预算内只有空白时明确提示停止回溯，不继续搜索预算外更早的错误；真正的超长单行则提示安全省略。FIFO 等非普通文件会快速跳过读取。

大文件会丢弃首个不完整行。读取到的前文仍用于判断敏感值是否跨越展示边界，包括被换行或其他控制字符分隔的普通值。需要更多前文时，在 1 MiB 预算内向前读取，上限处仍无法确认的候选后缀会被遮盖。配置值本身含 CR 或 LF 时，展示边界只用 LF。如果这导致预算内找不到可展示的完整行，卡片会说明原因。字面匹配、控制字符分隔的匹配和边界后缀先合并范围再遮盖，线性扫描也会找到同一值的重叠匹配。占位符与配置值冲突时会换用其他符号。

判断窗口是否有可展示内容时会忽略终端序列和控制字符，因此纯控制字符尾部会继续按预算扩窗。日志脱敏后最多展示末尾 25 行、2800 个 UTF-16 代码单元，并保护 UTF-8 边界及 UTF-16 代理对。CRLF 和 CR 统一为 LF。日志里的反引号会使用更长的代码围栏包裹。

原始日志文件不自动继承 GitHub 控制台的 Secret 遮盖。Action 无法自动知道所有业务凭据；请通过 `redact-env-file` 提供配置文件，并将文件之外或少于 8 字符的敏感值显式传入 `redact-values`。`redact-values` 每行是一个完整待隐藏值，不是变量名或正则表达式，不支持以多行形式传入单个值；多行值可通过 `.env` 文件提供。

脱敏会匹配被 NUL、CR、换行、制表符等 C0/C1 控制字符分隔的敏感值，并保留匹配范围外的正常换行。卡片的标题、固定文案、回退原因、诊断和按钮文字也会脱敏。

## 通知行为

- 每次调用至多发送一条消息，多个 Job / Matrix 分项分别通知。
- 卡片包含仓库、工作流、Job ID、Runner 操作系统 / 架构、失败步骤 ID、分支 / 引用、提交、触发者和运行次数。运行链接命中脱敏规则时会省略查看运行按钮。同一 OS / 架构下不同 Matrix 维度仍需进入运行详情查看。
- 使用步骤的 `outcome` 判断是否失败。对于 `continue-on-error: true` 的检查，`failure()` 可能为 false；若也需要通知，可使用 `if: ${{ !cancelled() && steps.check.outcome == 'failure' }}`。
- Fork PR 无法取得 Secret 时自动跳过，不需要提高工作流权限。
- 支持飞书 `/open-apis/bot/v2/hook/` 自定义机器人，以数字型 `code: 0` 判定成功；不承诺兼容旧版响应或代理改写的响应格式。机器人需要使用 HTTPS webhook；不支持签名校验。关键词或 IP 白名单设置仍需与实际发送内容及 Runner 网络匹配。为避免外发内容被转交到其他地址，不跟随 webhook 重定向。
- `log-file` 和 `redact-env-file` 可以读取指定的绝对路径及符号链接目标，`webhook` 决定发送目的地。这些输入必须来自维护者控制的可信 workflow 配置，不要直接透传不可信的 `inputs.*`、`github.event.*` 等值；此 Action 不提供文件系统隔离。不要允许不可信代码改写用于保护日志的配置文件；未列入文件或不满足阈值的凭据需要通过 `redact-values` 补充。
- 支持 Linux 和 macOS Runner。自托管 Runner 需为 2.327.1 或以上版本，并支持 Node.js 24 Action。
- 仓库访问权限由 GitHub 决定，调用方需要有权引用此 Action；配置 Secret 并不会授予 Action 仓库的访问权限。

## 开发与发布

从仓库根目录执行以下命令，使用 Node.js `26.13.1` 和 pnpm `12.23.0`。

```sh
pnpm --filter feishu-ci-failure-action check
```

`action.yml` 通过 Runner 执行 `src/index.mjs`。测试与源码放在同一目录，通过本地模拟验证卡片、步骤过滤、脱敏、日志降级和发送失败行为。Ubuntu 和 macOS 的 CI 另外用模拟 webhook 验证 Action 输入、`status` 输出和调用 Job 的 Node.js 版本。

版本号、标签和发布说明由仓库统一管理。参见[自动发布](../../README.md#自动发布)。
