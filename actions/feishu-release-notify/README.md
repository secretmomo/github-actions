# feishu-release-notify

npm 发包成功后，向飞书群发送一张「NPM 包发布成功」卡片。支持单包和多包，点击包名可打开 npm 上对应版本的页面。

## 接入

把飞书群自定义机器人的 HTTPS webhook 存为调用仓库的 Actions Secret `FEISHU_WEBHOOK`。如果机器人启用了关键词校验，请允许「发布成功」。

在发包成功后调用 Action。先生成发布清单，或从上游 job 下载包含清单的 artifact。下面假设清单位于工作区的 `release-artifacts/manifest.json`。

```yaml
- name: Notify Feishu after successful publication
  uses: secretmomo/github-actions/actions/feishu-release-notify@v1
  with:
    webhook: ${{ secrets.FEISHU_WEBHOOK }}
    manifest-path: release-artifacts/manifest.json
```

Action 使用 GitHub Actions Runner 自带的 Node.js 24，调用 job 中的其他步骤继续使用项目配置的 Node.js。调用步骤只需能读取清单文件，可以放在独立的 `notify` job 中。通知配置缺失、清单无效或飞书发送失败时，该步骤会失败。独立的通知 job 可以单独重跑。手动重跑可能重复发送卡片。

## 发布清单

`manifest-path` 支持绝对路径，也支持相对调用方工作区的路径。清单必须是大小不超过 1 MiB 的普通 UTF-8 JSON 文件。`packages` 至少包含一项，每项提供实际发布的 npm `name` 和 `version`。可以保留发包工具写入的其他字段。卡片按顺序展示最多 20 个包，且整条请求体最多 16 KiB。省略明细时，卡片和 Action 日志都会显示省略数量。

```json
{
  "packages": [
    { "name": "@example/utils", "version": "1.2.0" },
    { "name": "@example/config", "version": "2.1.0" }
  ]
}
```
