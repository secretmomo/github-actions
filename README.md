# github-actions

用于 CI/CD 和开发流程的 GitHub Actions 集合。所有 Action 共享仓库版本。

| Action | 用途 |
| --- | --- |
| [feishu-ci-failure-action](actions/feishu-ci-failure-action/) | 指定的 CI 检查步骤失败时，向飞书发送脱敏日志和运行链接 |
| [feishu-release-notify](actions/feishu-release-notify/) | npm 发包成功后，向飞书发送包名、版本和对应的 npm 链接 |

```yaml
uses: secretmomo/github-actions/actions/feishu-ci-failure-action@v1
```

使用 `@v1` 跟随 1.x 发布。使用 `@v1.0.0` 或完整提交 SHA 固定版本。飞书 Action 原有仓库的引用可继续使用。迁移时将 `uses` 换成上面的路径，保留现有 `with` 参数。

## 开发

在仓库根目录使用 Node.js `26.13.1` 和 pnpm `12.23.0`。Node 版本管理器可读取 `.node-version`，pnpm 版本由根 `package.json` 的 `packageManager` 指定。安装和 CI 均校验工具版本。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm check
```

新 Action 放在 `actions/<name>/`，目录下包含 `action.yml`、README 和私有 `package.json`。在子包中定义 `test` 和 `check` 脚本，统一版本由根清单维护。新增或修改 workspace 依赖后运行 `pnpm install --no-frozen-lockfile --ignore-scripts`，同时提交更新后的 `pnpm-lock.yaml`。

飞书通知 Action 使用 GitHub Actions Runner 自带的 Node.js 24。仓库的 `.node-version` 用于开发和发布检查。

## 自动发布

用户可见改动随代码提交一份 changeset。兼容修复用 `patch`，兼容功能用 `minor`，破坏性更新用 `major`。统一以 `secret-momo-github-actions` 为目标，在说明中注明受影响的 Action。

```sh
pnpm change secret-momo-github-actions --bump patch --summary "修复飞书通知的日志展示"
pnpm change status
```

推送到 `main` 后，[CI and release](.github/workflows/ci.yml) 从最新 `main` 读取 changeset。pnpm 取同批最高升版级别，更新根 `package.json` 和 `CHANGELOG.md`，并将已消费的 changeset 记入账本。首次发布生成 `v1.0.0` 和 `v1`。没有待发布的 changeset 时，工作流照常检查代码。

Ubuntu 和 macOS 验证同一份待发布内容。全部通过后，工作流用仓库自带的 `GITHUB_TOKEN` 原子推送版本提交、附注标签 `vX.Y.Z` 和浮动标签 `vX`。仓库规则需要允许该工作流写入 `main` 和对应标签。发布过程中如果 `main` 前进，下轮会从最新提交重新计算。可在 Actions 中对 `main` 手动运行 **CI and release**，或重跑失败的 job。

仓库自己的 CI 失败通知可通过 Actions Secret `FEISHU_CI_FAILURE_WEBHOOK` 启用。此工作流在 `main` 的推送和手动运行中报告发布准备、检查或检查接线失败。发布准备失败时仍检查本次触发的提交。
