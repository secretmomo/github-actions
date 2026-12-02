# secret-momo-github-actions

## 1.1.2

### Patch Changes

- 修复飞书 CI 日志脱敏与通知接线，限制发布清单和卡片大小，并校验发布流程

## 1.1.1

### Patch Changes

- 修复 feishu-release-notify 修改调用 job 的 Node.js 版本的问题。通知现在使用 GitHub Actions Runner 自带的运行时。

## 1.1.0

### Minor Changes

- 新增 feishu-release-notify Action，复用 npm 发包成功的飞书通知。

## 1.0.0

### Major Changes

- 发布飞书 CI 失败通知 Action。使用 `secretmomo/github-actions/actions/feishu-ci-failure-action@v1` 接入。
