# 日记

纯静态的日记网页，托管在 GitHub Pages 上。**这个仓库里没有任何日记内容**：日记存放在一个私有的数据仓库里，网页在打开时用你填入的 token，通过 GitHub API 读写那里的文件。没有 token 的人打开网页，只会看到一个锁住的页面。

保存就只是保存。只有在日记里写了 `@claude`，数据仓库里的 GitHub Action 才会调用 Claude，结合以前相关的日记点评两句，一两分钟后出现在这一篇下面。

- **网页**：`https://<你的用户名>.github.io/diary/`
- **试用**：在网址后面加上 `?demo`，用几篇虚构的日记体验界面，不需要 token，也不会连接任何仓库
- **依赖**：没有。不需要构建，不引用任何第三方脚本

## 数据放在哪里

数据仓库（私有）里：

```
diary/
  entries/2026-12.json    每个月一个文件，由这个网页写入
  comments/2026-12.json   Claude 的点评，只由数据仓库的 Action 写入，网页只读
  comment/                生成点评的脚本和提示词
```

网页和 Action 各写各的文件，所以不会互相冲突。每次保存就是一次 commit，提交历史就是版本记录，删掉的日记也能从历史里找回。

## 设置

### 1. 打开 GitHub Pages

本仓库 **Settings → Pages → Build and deployment**：Source 选 **Deploy from a branch**，分支选 `main`，目录选 `/ (root)`。一两分钟后网页就能打开了。

### 2. 给网页一个 token

[Fine-grained token](https://github.com/settings/personal-access-tokens/new)：

| 项目 | 填什么 |
| --- | --- |
| Repository access | Only select repositories → 只选数据仓库 |
| Permissions | Repository permissions → **Contents: Read and write**，其他都不给 |
| Expiration | 自己定，过期后在网页设置里换一个新的 |

打开网页 → 填入数据仓库（`owner/ledger-data`）、分支（`main`）和 token。

token 只保存在当前浏览器的 localStorage 里。手机和电脑各填一次。

### 3. 让 Action 能调用 Claude

点评用的是你的 Claude 订阅，不需要 API key，也不用绑信用卡。

在**你自己的电脑**上（需要已经安装 Claude Code）运行：

```bash
claude setup-token
```

按提示登录后，它会打印一个长期有效的 token。把它存到**数据仓库**的
**Settings → Secrets and variables → Actions → New repository secret**，名字写 `CLAUDE_CODE_OAUTH_TOKEN`。

可选：在同一页的 **Variables** 里加一个 `DIARY_MODEL`，可以换模型（默认 `opus`，也可以填 `sonnet` 等）。

## 什么时候会有点评

- 默认没有。保存就只是保存，Action 会运行一下，发现没有 `@claude` 就结束，不调用 Claude。
- 标题或正文里写了 `@claude`（大小写都行，全角 `＠` 也行），保存后 Action 先等一分钟，如果这期间你又保存了，就只针对最后的版本点评。`@claude` 后面可以接具体的问题。
- 点评时，Claude 会读到这一篇之前所有允许 AI 读的日记，从中找出相关的内容串起来。
- 每篇只点评一次。想重新点评，就点日记下面的**重新点评**。把 `@claude` 删掉，下次 Action 运行时这条点评也会被删掉。
- 编辑时取消勾选「允许 AI 读这篇」，这一篇就不会发给 AI：写了 `@claude` 也不会点评，也不会作为其他点评的背景。
- 点评的语气写在数据仓库的 `diary/comment/PROMPT.md` 里。
- 十分钟后还没有点评，多半是 Action 失败了，去数据仓库的 **Actions** 页面看看。最常见的原因是 `CLAUDE_CODE_OAUTH_TOKEN` 没设或者过期了。

## 安全

- 页面带有 Content-Security-Policy：只加载本站自己的文件，只连接 `api.github.com`。Markdown 用的是自己写的一个小渲染器，所有内容都先转义再加格式。
- 网页的 token 只有 Contents 权限，改不了数据仓库的 `.github/workflows/`（那需要另外的 Workflows 权限）。所以即使这个 token 泄露，别人也没法通过改 workflow 拿走 `CLAUDE_CODE_OAUTH_TOKEN`。
- 但这个 token 能读写整个数据仓库，不只是 `diary/`。fine-grained token 只能按仓库授权，不能按目录授权。
- `<你的用户名>.github.io` 下的所有 Pages 网站共用同一个浏览器存储，彼此能读到对方保存在 localStorage 里的东西。目前这些网站都是你自己的代码，问题不大；但不要在这个域名下部署你不信任的代码。
- 写了 `@claude` 时，这一篇和以前所有允许 AI 读的日记会发给 Anthropic 用来生成点评。没写 `@claude` 的时候，什么都不会发送。

## 开发

```bash
npm test                      # lib.js 的单元测试，不需要安装任何依赖
python3 -m http.server 8000   # 然后打开 http://localhost:8000/?demo
```
