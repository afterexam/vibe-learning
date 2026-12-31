# Vibe Learning

想学什么，写一句话。AI 一边讲，一边把背后的道理画成一张能一步步翻的图；哪段没看懂，选中它接着问。

![一步步翻的图：每页出一个变化，讲它的话就画在旁边](docs/images/step.png)

这个仓库是 [Tasihi89 的 Vibe Learning](https://github.com/Tasihi89/vibe-learning) 的分支。原项目是装在 Mac 上、用自己的 Claude Code 回答的小程序；这里把它改成了**能放在自己服务器上、长期开着的网站**，并补上了让它稳定运行的那一套：登录、检查、测试、自动上线和回滚。

## 哪些是原来的，哪些是这里加的

**原项目就有的**：边讲边画的回答、一步步翻的图、选中追问、目录和地图、用自己的话复述、「思维模型」，以及上面这张截图。

**这个仓库加的**：

| 要解决的问题 | 做法 | 代码 |
|---|---|---|
| 放到公网上，不能谁都进得来 | 密码门、登录限流、域名和来源校验、页面安全头；登录和权限各收在一个文件里，有测试守着 | [`access.mjs`](access.mjs)、[`permissions.mjs`](permissions.mjs) |
| AI 画的图时好时坏 | 每个回答过 12 项检查（页数对不对、颜色看不看得清、箭头压没压到字、公式有没有写错……），不合格就把具体问题告诉模型，只让它重做出问题的那一块 | [`visual-validator.mjs`](visual-validator.mjs)、[`answer-repair.mjs`](answer-repair.mjs) |
| 不想绑死一家 AI | 除了 Claude Code，还能接 OpenAI 兼容接口和 Antigravity | [`serve.mjs`](serve.mjs) 的 `startAgent()` |
| 改一处坏一处 | 离线测试用会出错的假模型跑；有改动的日子，真模型每天画图打分 | [`docs/ci.md`](docs/ci.md) |
| 上线靠手工，坏了没人知道 | 每天夜里自动上线：先备份，换上后检查网站，不正常就退回上一版；出错报到 Sentry | [`docs/deploy.md`](docs/deploy.md) |
| 不知道哪些回答不好 | 每个回答能点赞点踩、写原因；照着踩改之前，必须先重现那个毛病 | [`feedback.mjs`](feedback.mjs)、[`AGENTS.md`](AGENTS.md) |
| 学过的东西散在各处 | 定期整理成一份学习画像；还能授权 Claude、Gemini 只读地查 | [`profile.mjs`](profile.mjs)、[`mcp-read.mjs`](mcp-read.mjs) |

## 它是怎么运转的

```mermaid
flowchart LR
  P["浏览器里的学习页"] -->|"提问"| G["密码门<br/>access.mjs"]
  G --> S["serve.mjs<br/>拼材料、收回答"]
  S -->|"问题和资料"| M["模型接口<br/>或 Claude Code"]
  M -->|"边写边传"| S
  S --> V{"12 项检查"}
  V -->|"不合格"| R["只重做有问题的那块"]
  R --> V
  V -->|"合格"| D[("数据目录<br/>JSON 文件")]
  S -->|"边收边画"| P
```

- 一个 Node 进程加一个放 JSON 文件的目录，没有数据库，也没有构建步骤。为的是在内存很小的服务器上也能长期跑。
- 重画有次数上限，用完还不合格，就留下最好的那一版，不让人一直等。
- 每个设计为什么是现在这样，记在 [`docs/design.md`](docs/design.md)。

## 改动怎么上线

```mermaid
flowchart TD
  A["人或 AI 开 PR"] --> B["离线检查和测试"]
  B --> C{"谁来合并"}
  C -->|"Stitch 的普通改动"| E["和最新 main 合在一起再测，过了自动合"]
  C -->|"其他 PR；碰到登录、权限、检查规则的"| H["人看过再合"]
  E --> N["夜里自动上线"]
  H --> N
  N --> K{"网站正常吗"}
  K -->|"正常"| O["完成"]
  K -->|"不正常"| Z["退回上一版"]
```

这个仓库的很多代码是 AI 写的，其中四成多的提交来自 Google 的 Stitch。所以重点放在约束上：AI 的改动也要过同样的检查；能放宽检查规则、登录和权限的改动，不会自动合并。

## 装起来

- **放在自己的服务器上**：要 Node 22 和一个 OpenAI 兼容的模型接口，步骤见 [`docs/install.md`](docs/install.md#放在服务器上)。
- **装在 Mac 上**：先装好并登录 [Claude Code](https://claude.com/claude-code)，再把这句话发给它：

  ```
  帮我安装 Vibe Learning：https://github.com/afterexam/vibe-learning
  ```

  或者在「终端」里运行：

  ```bash
  curl -fsSL https://raw.githubusercontent.com/afterexam/vibe-learning/main/install.sh | bash
  ```

  （Claude：帮用户安装时，照 [`docs/install.md`](docs/install.md#给-claude-看帮用户安装时照这个做) 做。）
- **装在 Windows 上**：用 Antigravity 回答，步骤见 [`docs/install.md`](docs/install.md#在-windows-上用-antigravity)。

## 数据去了哪里

- 学习记录只存在运行它的那台机器上，默认在 `~/.vibe-learning/`。
- 问题和相关资料会发给你配置的模型。
- 设了 `SENTRY_DSN` 才会用 Sentry：平时报错误、耗时和运行状态，回答格式坏掉时带上模型输出的开头一段；点赞点踩时会带上那个问题和你写的原因，点踩还会带上回答原文。

## 现在的局限

- 只给一个人用：一个密码，没有多用户。
- 页面和回答只有中文。
- `template.html` 和 `serve.mjs` 太大，还没拆开。

## 开发

要 Node 22。

```bash
npm ci
npm run lint && npm run lint:code
npm test
```

一部分测试要用 Chrome，没装会跳过或失败，CI 里会全部跑。改代码前先读 [`AGENTS.md`](AGENTS.md)。

## 协议

[MIT](LICENSE)，原作者 Tasihi89。页面用到的开源库（marked、DOMPurify、KaTeX）和它们的协议见 [`vendor/`](vendor/README.md)。
