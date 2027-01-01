# Vibe Learning：给维护它的 AI 看

新开一个会话，先读这一页：产品是什么、怎么运转、改东西要守的规矩。在这个目录里开会话，Claude Code 会自动读到它（`CLAUDE.md` 引用了它），Codex 也会读。给人看的说明在 `README.md`；页面和回答为什么是现在这样，在 `docs/design.md`。

**本机如果有 `local/` 文件夹**（不进 git），里面是维护者自己的笔记，先读 `local/NOTES.md`，它补充、也优先于这一页。

学习者用中文，回复也用中文，用大白话，少用缩写和行话。

## 当前主形态与运行约束（优先于下文上游说明）

本仓库在原上游（本机 Mac Claude Code / Windows Antigravity 插件）基础上，**当前核心产品形态是部署在自有低配 Linux 服务器上的公网自托管 Web 服务**，通过自配置的 LLM API 驱动问答与出图。改代码、做性能/安全决策时，请优先按此形态考虑：

- **运行环境**：Node.js 22 单进程常驻（`serve.mjs run`），由 `systemd` 托管（`NoNewPrivileges=yes`、`Restart=on-failure`），监听本机回环端口，经由反向代理 / Tunnel 对外提供 HTTPS 服务。
- **严格内存红线**：宿主机内存紧张，服务进程受限于 **`MemoryMax=200M`** 与 **`--max-old-space-size=150`**。所有缓存、队列、并发与静态资源处理必须有明确上界，禁止常驻重型依赖或在服务端拉起浏览器进程。
- **存储与热路径**：数据保存在本机 JSON 目录（`~/.vibe-learning/`），避免热路径同步文件 I/O、全量序列化和阻塞 Event Loop。
- **公网访问安全**：Web 端通过密码门（password gate）与安全响应头保护；按 IP 限流、跳转校验（`safeNext`）需兼容反代/Tunnel 链路。远程只读 MCP（`/mcp`）按上游做法作为**可选能力**保留，默认不作为主入口，但若启用须保证 OAuth/DCR 鉴权与防滥用边界。
- **发布与监控**：支持接入 Sentry 监控线上异常；`main` 分支具备自动化门禁（ESLint、单测、渲染边界、无障碍）与自动合并护栏（修改检查规则需人工审核），真模型出图评测每天最多在 `main` 上跑一次，不拦合并，测过后自动部署并在健康检查失败时自动回滚。
- **上游本机形态降权**：下文关于 Mac `install.sh`、Windows `install.ps1` 及本机插件的说明保留作参考，除非明确要求，不作为核心优化目标。

## 一分钟了解（上游本机形态参考）

一个在自己电脑上运行的学习小产品。学习者在首页写一句想学的，AI 回答，每个回答配一张 AI 自己画的图（SVG），帮他在脑子里搭起模型；讲的是有先后的事，这张图分几页亮出来，边讲边画：每页出一个变化，讲它的话就画在图里、挨着它（`answer-spec.md`「一步步翻」）。回答里哪段没懂，选中它接着问，问答挂在旁边的备注里，备注还能展开成整页；左边的目录、顶上的地图记着一路是怎么问下来的。想检查自己懂没懂，点白框右上角的图标开一页复述，用自己的话讲，讲得含糊或者讲错了，AI 先追问一句让他自己发现，再把他讲的模型画出来、和正确的对比、改正；改好的图可以收进首页的「思维模型」。

```
浏览器里的页面  ⇄  serve.mjs（本机服务，127.0.0.1:4178）  ⇄  claude -p（学习者自己的 Claude Code 登录和额度）
                         │
                  ~/.vibe-learning/<项目>/：topic.json、data/qa/<id>.json、files/
```

- **装**：`install.sh` 把这个文件夹放到 `~/.claude/skills/vibe-learning/`（它本身就是一个 Claude Code skill，`SKILL.md` 在根目录），没有合适的 Node 就下载一份放进 `~/.vibe-learning/_node/`，再运行 `setup.mjs`：做 Mac 图标、桌面放快捷方式、打开首页。再运行一次 `install.sh` 就是更新。
- **打开**：点「Vibe Learning」图标，或者 `node serve.mjs`，两者一样：服务没开就在后台开起来，再在浏览器里打开首页 `http://127.0.0.1:4178/`。服务一直开到关机。在 Claude Code 里打 `/vibe-learning` 也行（照 `SKILL.md` 打开图标）。
- **开新项目**：首页写一句话 → `POST /api/new` 建好 `<项目>/topic.json`（带 `preparing`，原话和附图记在 `first`）→ 页面跳到 `/<项目>/`，自己开始回答 `first` 里的那句话；问出去后 `first` 就去掉，在那之前刷新、换设备打开都接得上。同时服务在后台（`prepareTopic`）照 `topic-spec.md` 让 AI 起标题、写底稿、找资料、想几个接着问的问题，写回 `topic.json`；页面发现它变了，不刷新就换上新标题。
- **提问**：`template.html` 里的 `buildPrompt()` 把材料拼成一条消息：学习者是谁、项目、资料在哪、底稿、`answer-spec.md` 全文、这一页是怎么一路长出来的、这一页最近 5 个问答、是不是在备注卡片里问的、问题本身。发到 `api/ask`，服务用 `runAgent()` 起 `claude -p`（Opus，思考力度 high）。回答是一行一个 JSON（文字块、图块），服务边收边转给页面，页面边收边画，写完存成 `data/qa/<id>.json`。
- **AI 能碰什么**：能上网查；默认只读得到这个项目的文件夹和 `sources` 里写的路径（数据目录的 `settings.json` 里 `readAnywhere: true` 时整台电脑都读得到）；只能往项目的 `files/` 里写；不能运行命令。见 `serve.mjs` 的 `CLAUDE_TOOLS`。
- **页面自己更新**：开着的页面每两秒问一次 `api/rev`。`template.html`、`home.html`、`answer-spec.md` 改了就刷新；`topic.json` 变了就重新取项目信息。

## 换成别的 AI（Codex 等）

已经接了 Antigravity：`startAgent()` 按 `VIBE_LEARNING_AGENT` 或数据目录 `settings.json` 的 `agent`（`claude` | `agy` | `app`）分给 `startClaude()`、`startAgy()` 或 `startApp()`。`app` 是 Antigravity 2.0 插件模式：题目排进队列，2.0 里的面板（`antigravity/app.html`，MCP Apps 视图）经 `mcp-server.mjs` 的 `next_request` 取走，用 `ui/message` 交给 2.0 的 agent，agent 调 `submit_answer` 交回；插件清单是 `plugin.json` 和 `mcp_config.json`。都没写时，找得到 `claude` 用 claude，否则找得到 `agy` 用 agy。`startAgy()` 用 `--input-format stream-json --output-format stream-json --mode accept-edits` 从 stdin 发一条消息，读 `step_update` 的 `text_delta` 和 tool 步骤、`result` 收尾。agy 没有按次的工具白名单，权限差异见 `docs/install.md`「在 Windows 上用 Antigravity」。Windows 安装是 `install.ps1`。

原来只有 `startAgent()` 在调 `claude -p`：输入是一段文字（提示词），输出要边写边交出文字（`onDelta`），查资料时报个状态（`onStatus`），最后给出全文。换成别的命令行 AI，改这一个函数，再照 `CLAUDE_TOOLS` 的意思给它同样的权限（能上网、只读项目文件夹、只写 `files/`、不能运行命令）。画图的质量要实际问几个问题看看，回答格式在 `answer-spec.md`。

## 文件

| 文件 | 用途 |
|---|---|
| `SKILL.md` | Claude Code 的 skill：打开、我想学 X、更新、能读整台电脑、出问题、卸载 |
| `mcp-server.mjs`、`antigravity/app.html`、`plugin.json`、`mcp_config.json` | Antigravity 2.0 插件：MCP 服务、面板、清单 |
| `install.ps1` | 安装和更新（Windows）：选 2.0 插件（放进 `~/.gemini/config/plugins/vibe-learning/`）或 agy 命令行；后者找 agy、找或下载 Node、放到 `%LOCALAPPDATA%\vibe-learning\`、写 `"agent": "agy"`、可选放行上网、桌面快捷方式 |
| `install.sh` | 安装和更新（Mac）：下载到 `~/.claude/skills/vibe-learning/`、找或下载 Node、运行 `setup.mjs` |
| `setup.mjs` | 装好以后做的事：检查 Claude Code、做图标、桌面快捷方式、打开首页，最后打印给用户的几句用法 |
| `serve.mjs` | 本机服务，也是命令行：`node serve.mjs` 打开首页，`node serve.mjs <项目>` 打开某个项目，`stop` 关掉，`run` 前台运行。首页、开新项目（后台开题）、学习页、存取问答、提问都在这里 |
| `access.mjs` | 谁能进：开端口、密码门、只认本机和自己的页面、插件的口令、给 Claude、Antigravity、Gemini 发和验只读通行证、页面的安全头。每个请求先过这里才到 `serve.mjs` |
| `mcp-read.mjs` | 给 Claude、Antigravity、Gemini 读学习记录的远程 MCP（`/mcp`）：四个只读工具，自己不碰文件，要读的由 `serve.mjs` 递进来。和 `mcp-server.mjs`（本机的 Antigravity 插件）是两回事 |
| `permissions.mjs` | AI 能用哪些工具、能读写哪些文件，网页能从哪些目录取文件。起 `claude`、`agy` 只走这里 |
| `mastery.mjs` | 做梦怎么看出他懂没懂：把提问里的信号写进材料，管知识点清单的三档 |
| `render.mjs` | 现场把 `topic.json` 和回答格式填进 `template.html`；首页的项目列表；检查一个项目的数据格式 |
| `template.html` | 学习页，所有项目共用，不为某个项目改它。AI 画的 SVG 在这里清理（去掉脚本和外部资源、给 id 加前缀）后放进页面 |
| `profile.html`、`profile.mjs` | 学习画像页，和他改过的内容怎么跟做梦写的合在一起 |
| `home.html` | 首页：开新项目、学过的项目、收进来的思维模型 |
| `answer-spec.md` | 回答格式：页面上的 AI 每次都照它答 |
| `topic-spec.md` | 开题：新项目建好后，后台的 AI 照它起标题、写底稿、想接着问的问题 |
| `schema.md` | 数据目录、`topic.json`、`data/qa/` 的格式 |
| `check.mjs` | `node check.mjs <项目目录>`：查数据格式，再用无头 Chrome 打开学习页，宽屏、中等窗口、大屏、手机各一次，把各项交互都点一遍 |
| `e2e.mjs` | `node e2e.mjs <服务地址> <一句话> <截图目录>`：用 Chrome 调试协议按真实时间走一遍「首页写一句话 → 跳进新项目 → 等回答写完」，会真的花一次回答的额度 |
| `mac/make-app.mjs` | `node mac/make-app.mjs [文件夹]`：做「Vibe Learning.app」，点它等于运行 `node serve.mjs`。应用里记着 node、这个文件夹的位置和做的时候的 PATH；每次打开从登录 shell 里取代理设置交给 claude。名字不要改：改了，用户桌面上的快捷方式会失效 |
| `mac/icon.svg`、`mac/icon.icns` | 应用的图标。改了 `icon.svg`，用无头 Chrome 截成 1024 的透明 PNG，`sips` 缩成各个尺寸，`iconutil` 生成 `icon.icns`。图里不要自带阴影，系统会加 |
| `vendor/` | 页面用的开源库（marked、DOMPurify、KaTeX），服务从 `/_vendor/` 发给页面，不从 CDN 取 |
| `docs/install.md` | 三种用法怎么装、怎么配：服务器、Mac、Windows |
| `docs/design.md` | 设计记录 |
| `docs/learning-science.md` | 设计背后的研究证据 |
| `docs/deploy.md`、`scripts/deploy-server.mjs` | 自动上线：每天夜里把 `main` 上测过的上一次，不正常自动退回。怎么装、怎么停 |
| `docs/images/` | `README.md` 里的截图 |

服务固定在 `127.0.0.1:4178`（`VIBE_LEARNING_PORT` 可改），数据目录 `~/.vibe-learning/`（`VIBE_LEARNING_HOME` 可改），见 `schema.md`。`serve.mjs`、`render.mjs`、`access.mjs`、`permissions.mjs` 改过以后再运行 `node serve.mjs`，会自动重启服务；`template.html`、`home.html`、`answer-spec.md` 改了不用重启，开着的页面两秒内自己刷新。

## 改东西

- 对页面有意见，改 `template.html`；要改回答格式，改 `answer-spec.md`；改了数据结构，同时改 `schema.md`。改完对每个项目跑 `check.mjs`，有新交互就在 `check.mjs` 里加一项检查，并确认改之前的版本过不了这项检查。
- 想要的是少。加功能前先问学习者；页面上不放操作说明类的文字。`docs/design.md` 里记着试过、去掉了的东西。
- 回答格式和发给 AI 的材料里，不写要不要读文件、要不要上网查，让它自己安排。
- 改了 `serve.mjs`、`render.mjs`、`access.mjs` 或 `permissions.mjs`，服务又正开着（`curl --noproxy '*' 127.0.0.1:4178/__vl` 有回应、`code` 和现在的文件对不上），改完重启一次：打开「Vibe Learning」应用（`open -a "Vibe Learning"`），它发现代码变了会自己重启。页面会自己刷新，服务不会。
- 只在本地提交 git，推送前问学习者。开了 PR 也不自己合，等学习者说合；会自动合并的只有 Stitch 的 PR。提交说明、代码注释、文档会公开，不写学习者个人的事和他的原话。
- 照着 Sentry 里的踩改，动手前先重现：把事件里 `answer_1`、`answer_2`… 拼起来的回答用现在的代码画出来，亲眼看到他说的那个毛病，再找原因；重现不了就在 PR 里写明，不要猜着改。改完把同一个回答再画一遍，确认毛病没了；毛病出在 AI 怎么写的，要证明新回答再犯会被拦下或修好。还要看清他是在哪问的（整页还是备注卡片），改动得管到那里。
- 照着 Sentry 里的踩改的 PR，要带一条在旧代码上会红、改完变绿的测试；只改了提示词、写不出测试的，在 PR 里写明怎么确认变好了。PR、测试和提交说明里只写 Sentry 编号和问题是什么，不抄他写的原因、他的问题和回答原文；测试材料另编一个同类的例子。
- 登录和权限只改 `access.mjs`、`permissions.mjs`，别的文件不自己开端口、不直接起 AI；`test/access-guard.test.mjs` 守着。碰了这几个文件的 PR 不会自动合并。
- 定下来的设计决定，写进 `docs/design.md`，写清原因。

## 数据

- 学习者的问答和资料，不改不删，除非他要求。改数据前先看清 `data/qa/` 里有哪些文件、各是什么时候写的，他可能刚在页面上问过。
- 他对回答不满意（看不懂、太简略、太白话）：先找 `answer-spec.md` 里是哪一条让回答变成这样，改它。要重画已有的回答时，先把项目的 `data/` 和 `topic.json` 复制到数据目录下的 `_backup/<日期时间>-<项目>/`，再按新格式改写 `blocks`，问题和时间不动。
- 重画被备注引用过的回答：别的问答的 `anchor.text` 是在这个回答里选中的原文，页面靠它找位置。重画后要在新回答里挑对应的那一段，改掉 `anchor` 的 `text`、`start`、`end`，再用 `check.mjs` 确认备注还对得上。

## 测试

- 本机复现离线 CI 全量检查（与 `.github/workflows/ci.yml` 一致，见 `docs/ci.md`）：
  1. 静态语法检查：`npm run lint`（执行 `scripts/check-syntax.sh`，对顶层 `*.mjs`、`eval/*.mjs`、`mac/*.mjs`、`scripts/*.mjs`、`test/*.mjs` 及第一方 `vendor/vl-*.js` 逐文件跑 `node --check`，对 `install.sh`、`scripts/*.sh`、`.githooks/pre-commit` 跑 `bash -n`，用 `JSON.parse` 校验 `package.json`、`plugin.json`、`mcp_config.json`、`eval/questions.json`，并用 `pwsh` 的 `Parser::ParseFile` 校验 `install.ps1`——CI 下强制要求 `pwsh`，本机未安装时输出警告并跳过）
     代码问题检查：`npm run lint:code`（ESLint，先 `npm ci`）。覆盖顶层 `*.mjs`、`eval/*.mjs`、`mac/*.mjs`、`scripts/*.mjs`、`test/*.mjs` 及第一方 `vendor/vl-*.js` 的三件事：用了没定义的名字、写了没用到的东西、超过 150 行的函数（测试文件不限）。以前就有的问题登记在 `eslint-suppressions.json`，只拦新增的；报错就改代码，不往登记里加，也不关规则
  2. 全量测试（端口由 `scripts/unique-test-ports.mjs` 分配，不会撞，默认并发直接跑）：`npm test`
  3. 评测流水线 dry-run（假模型，不花额度）：`node eval/visual-eval.mjs --dry-run --limit 2 --out /tmp/eval-out`
  4. 四视口排版与交互检查：`node check.mjs test/fixtures/ci-sample`（与 CI 正式阻塞门禁一致）
  - 启用本地提交前检查钩子：`npm run hooks:install`（等价于 `git config core.hooksPath .githooks`，在 `git commit` 前自动运行 `scripts/check-syntax.sh`，并在已安装 ESLint 时自动运行 `npm run --silent lint:code`）。
- 截图只看得到静态画面，滚动、溢出、图有没有画出来靠 `check.mjs`。看效果用无头 Chrome 截图：`"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --screenshot=<文件> --window-size=1500,1000 --virtual-time-budget=6000 <地址>`。
- 要测真实的提问、开题，另起一个服务，用临时的数据目录和端口（`VIBE_LEARNING_HOME=<临时目录> VIBE_LEARNING_PORT=4188 node serve.mjs run`），测完删掉，别动学习者真实的数据。关这个测试服务用 `VIBE_LEARNING_PORT=4188 node serve.mjs stop`，不要用 `pkill -f "serve.mjs run"`：学习者自己的服务也是这条命令，会被一起关掉。
- 测安装：自动化回归测试运行 `node --test test/install-scripts.test.mjs`；本地端到端试装运行 `VIBE_LEARNING_SOURCE=<本地文件夹> VIBE_LEARNING_DIR=<临时目录>/skill VIBE_LEARNING_HOME=<临时目录>/data VIBE_LEARNING_APP_DIR=<临时目录>/apps VIBE_LEARNING_DESKTOP=<临时目录>/desktop VIBE_LEARNING_NO_OPEN=1 bash install.sh`（支持 `VIBE_LEARNING_VERSION` 固定发布标签与 `VIBE_LEARNING_SHA256` 校验和），不碰真的「应用程序」、桌面和 skill。
- 在 Claude Code 的 Bash 里测服务时，`curl` 加 `--noproxy '*'`，不然本机请求可能被转给代理。
