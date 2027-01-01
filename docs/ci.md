# CI 和真模型出图评测

五条 GitHub Actions：

| 工作流 | 文件 | 什么时候跑 | 要不要密钥 |
|---|---|---|---|
| 离线 CI | `.github/workflows/ci.yml` | 每个 PR、合入 main、手动、被发布工作流复用（`workflow_call`） | 不要 |
| 版本发布 | `.github/workflows/release.yml` | 推送 `v*` 版本标签 | 不要（仅用内置 `GITHUB_TOKEN` 与 OIDC） |
| 自动合并 Stitch 的 PR | `.github/workflows/stitch-auto-merge.yml` | `main` 或 `stitch/**` 分支上的 `ci` 成功时、合完一个后接着、定时兜底、手动（默认只看不合） | 不要（仅用内置 `GITHUB_TOKEN`） |
| 真模型出图评测 | `.github/workflows/eval-live-visual.yml` | 每天最多一次（`main`，GitHub 实际启动常晚几个小时），影响回答和出图的代码没变就跳过；手动。PR 不会触发 | 只有真的要评时才用（放在 environment `live-eval`） |
| 自动上线 | `.github/workflows/deploy.yml` | 每天北京时间 3 点到 8 点之间一次、手动。见 `docs/deploy.md` | 要，只在 environment `production` 里 |

## 离线 CI 做什么

分成七份，各占一台 GitHub 的机器同时跑（job `part`）：测试五份（`tests 1/5` 到 `5/5`），`syntax and layout` 一份（下面第 2、5 步），`eval dry-run` 一份（第 4 步）。拆开以前一次要 7 到 9 分钟，现在两分钟左右。

最后的 `test` 是总结果，七份都成功它才成功；有一份失败、超时，它就是失败；整次运行被取消时它也是取消。自动合并只认 `test` 这个名字，所以往 `ci.yml` 加新的 job 时，要把它写进 `test` 的 `needs`。

测试怎么分：`node --test --test-shard=i/5` 按文件名排好，轮流发到五份里，每个文件恰好在一份里，新加的测试文件不用登记。同一个文件里的测试只能一个接一个跑，所以要开好几次 Chrome 的慢测试各自放一个文件（`test/visual-eval-e2e-*`、`test/visual-validator-*`），共用的函数在 `eval/harness.mjs`。

每一份都是 Ubuntu 24.04 + Node 22（`package.json` 的 engines 是 `>=18`，但测试和评测脚本用到全局 `WebSocket`，线上也是 22）：

1. 仓库根目录已提交 `package-lock.json`（可选依赖 `@sentry/node-core`，和只在开发时用的 `eslint`、`globals`），CI 在 `actions/setup-node` 中启用 `cache: 'npm'`，通过 `npm ci --no-audit --no-fund` 安装依赖；中文字体 `fonts-noto-cjk` 通过 `actions/cache` 缓存到 `~/.local/share/fonts/noto-cjk`，命中时跳过 `apt-get install`。
2. 运行 `scripts/check-syntax.sh`（本机可用 `npm run lint`）：对所有顶层 `*.mjs`、`eval/*.mjs`、`mac/*.mjs`、`scripts/*.mjs`、`test/*.mjs` 及第一方 `vendor/vl-*.js` 逐一执行 `node --check`（跳过第三方压缩库），对 `install.sh`、`scripts/*.sh`、`.githooks/pre-commit` 执行 `bash -n`，用 `JSON.parse` 校验 `package.json`、`plugin.json`、`mcp_config.json`、`eval/questions.json`，并调用 `pwsh` 的 PowerShell AST 解析器校验 `install.ps1`（CI 下缺失 `pwsh` 直接失败，本机未安装时输出警告并跳过）。本机可运行 `npm run hooks:install` 启用 `.githooks/pre-commit`，提交前自动拦截语法错误，并在已安装 ESLint 时自动运行 `npm run --silent lint:code`。
   接着运行 `npm run lint:code`（ESLint，配置在 `eslint.config.mjs`）：覆盖顶层 `*.mjs`、`eval/*.mjs`、`mac/*.mjs`、`scripts/*.mjs`、`test/*.mjs` 及第一方 `vendor/vl-*.js` 里没定义的名字、没用到的代码、超过 150 行的函数（测试文件不限）。已有的问题登记在 `eslint-suppressions.json`，只拦新增的。
3. `npm test`（即 `node --test` 默认并发，CI 里分成五份，合起来和本机跑一遍完全一样；由 `scripts/unique-test-ports.mjs` 保证同时跑的测试不会拿到同一个端口）：会跑 `test-home-index.mjs`、`test-incremental-sync.mjs`、`test/*.test.mjs`（含浏览器测试，用系统 Chrome：`CHROME=/usr/bin/google-chrome`）。所有测试的服务端口和 Chrome CDP 调试端口均由操作系统动态分配空闲端口（`port 0`），不再硬编码 `4291`/`9344` 等端口，CI 和本机直接跑 `npm test` 均可稳定并行通过；Chrome CDP 启动带就绪轮询与 `stderr` 诊断。
4. `node eval/visual-eval.mjs --dry-run --limit 2`：用本机假模型把评测整条路走一遍（见下）。
5. `node check.mjs test/fixtures/ci-sample`（再带 `VL_CHECK_SKIP_SVG_AUTOFIT=1` 跑一遍，看没有自动修正的图有没有出界）：仓库自带的排版与交互检查，覆盖宽屏、中等、大屏、手机四种窗口。作为正式阻塞门禁，任一视口失败都会阻止 PR 合并。

工作流只有 `contents: read` 权限，所有 action 都钉在提交 SHA 上。PR 推送新提交会自动取消同一 PR 上未完成的旧运行；合入 `main` 分支的提交不会互相取消，每次合入都会完整验证。同时支持 `workflow_call`，供 `.github/workflows/release.yml` 在发版前直接复用全量离线门禁。

## 版本发布（`release.yml`）做什么

推送 `v*` 标签（例如 `v1.0.0`）时触发，按三个串联阶段执行，默认顶层权限为 `contents: read`，所有第三方 action 均固定在完整提交 SHA 上：

1. **`verify`（只读门禁）**：通过 `uses: ./.github/workflows/ci.yml` 直接复用全量离线 CI（静态语法检查、`npm test`、评测流水线 dry-run、四视口排版与交互检查），仅保留 `contents: read` 权限。任一检查失败都会立刻终止流水线，阻止后续打包与发布。
2. **`build`（只读构建）**：依赖 `verify`（`needs: verify`），继承顶层 `contents: read` 权限，使用 `persist-credentials: false` 检出代码，打包与安装脚本约定一致的 `vibe-learning-${TAG}.tar.gz`、`vibe-learning-${TAG}.zip` 及 `SHA256SUMS.txt`，并通过 `actions/upload-artifact` 上传为 `release-archives-${{ github.ref_name }}`。
3. **`publish`（最小写权限发布与溯源）**：依赖 `build`（`needs: build`），仅此阶段授予 `contents: write`、`id-token: write` 与 `attestations: write`。不重新检出源码也不重新打包，直接通过 `actions/download-artifact` 下载 `build` 阶段产出的不可变文件，使用 `gh release upload --clobber` 或 `gh release create` 发布到 GitHub Releases，并调用 `actions/attest-build-provenance` 为 `.tar.gz`、`.zip` 和 `SHA256SUMS.txt` 签发 GitHub Artifact Attestations。

### 校验发布产物的构建溯源证明

终端用户除了通过安装脚本自动校验 `SHA256SUMS.txt`，还可以使用 GitHub CLI（`gh`）验证任意发布产物确实由本仓库的发布工作流构建：

```bash
gh attestation verify vibe-learning-v1.0.0.tar.gz --repo afterexam/vibe-learning
gh attestation verify vibe-learning-v1.0.0.zip --repo afterexam/vibe-learning
gh attestation verify SHA256SUMS.txt --repo afterexam/vibe-learning
```

## 真模型出图评测做什么

`eval/visual-eval.mjs`：

1. 用临时数据目录起一个 `serve.mjs run`（`agent=openai`，做梦关掉，不带 Sentry、不带密码门）。
2. 每道题（`eval/questions.json`）建一个项目，在学习页底部的输入框里问。提示词由页面自己拼、走 `api/ask`，和线上一样。
3. 答完以后用无头 Chrome（调试协议，不装 Playwright）截整页、每张图，一步步翻的图每一页也截。
4. 打几项客观分（满分 100，只看趋势）：
   - 格式与视觉门禁：30（答出来了且过 `render.mjs` 的 `checkTopic`，有格式错误直接记 0；再按 `visual-validator.mjs` 的门禁扣分：`json_format` 扣 30、`view_required` 扣 20，其余门禁每失败一项扣 15，最低 0）
   - 至少有一张图（`view`）：15
   - 实际渲染含有效图元的 SVG 且能解析：15（页面实际渲染出至少 1 个含有效几何图元的可见 DOM `<svg>`，且磁盘上的 SVG 都能被浏览器 `DOMParser` 解析）
   - 图里的字不互相压住：15（仅在有图且实际渲染出含有效几何图元的 DOM `<svg>` 时发放，否则记 0；可见 `<text>` 框重叠超过 20%，每处扣 3）
   - 字不出图框、图不比回答区宽、无渲染回退提示：10（仅在有图且实际渲染出含有效几何图元的 DOM `<svg>` 时发放，否则记 0；字出界、图超宽或出现 `.view-fallback` 回退提示「这张图没画出来。」，每处扣 2）
   - 用了一步步翻（`steps`、`data-step`、`data-say`）或 SMIL 动画：10
   - `check.mjs` 6 视口健康且无新问题：5（基线与当前项目的 `check.mjs` 都正常跑完 6 个视口且没有比空项目多出来的问题；任一检查器故障则不加分并在摘要中标记失败）
   - 页面运行时报错（`pageErrors`）：每条扣 5，封顶扣 20（总分最低 0）
5. 输出 `eval-out/`：`results.json`、`summary.md`、`screens/*.png`、`answers/*.json`（模型交回的回答）、`serve.log`。写进本次运行的 Summary，上传 artifact `live-visual-eval`（留 30 天）。手动触发时，如果这个分支有开着的 PR，就在那里新建或更新**同一条**评论（标记 `<!-- live-visual-eval -->`）。

写出去的所有文字都先把 key 和接口地址替换成 `***`。

本机试：

```bash
node eval/visual-eval.mjs --dry-run                 # 不要 key：假模型回 eval/fixtures/answer-sample.txt
CHROME=/path/to/chrome node eval/visual-eval.mjs --dry-run --fixture my-answer.txt   # 拿自己写的回答试打分
VL_EVAL_OPENAI_BASE=... VL_EVAL_OPENAI_MODEL=... VL_EVAL_OPENAI_KEY=... node eval/visual-eval.mjs --limit 1
```

退出码：0 每道题都答出来了（分数高低都算）；1 有题没答出来，或 dry-run 没走通；2 配置不够；3 服务或 Chrome 起不来。

## 密钥（放在 environment `live-eval` 里，不要放仓库级 secrets）

| 名字 | 类型 | 意思 |
|---|---|---|
| `VL_EVAL_WAJO_KEY` | secret | 均衡模式（Wajo Fo，`wak_` 开头）。给了它，默认就用均衡模式评测（和线上默认一样） |
| `VL_EVAL_OPENAI_BASE` | secret | 深度模式用的 OpenAI 兼容接口地址，写到 `/v1` 为止，比如 `https://example.com/v1` |
| `VL_EVAL_OPENAI_KEY` | secret | 这个接口的 key（接口不要 key 时可以不建） |
| `VL_EVAL_OPENAI_MODEL` | variable（推荐）或 secret | 模型名。建成 variable，评论里会显示模型名；建成 secret 也能用，但会出现在 PR 评论里 |
| `VL_EVAL_FAST_BASE` | secret | 快速模式（free-pool）的接口地址，写到 `/v1` 为止，可选 |
| `VL_EVAL_FAST_KEY` | secret | 快速模式（free-pool）的 key，可选 |

至少要有一组：`VL_EVAL_WAJO_KEY`；或 `VL_EVAL_OPENAI_BASE` + `VL_EVAL_OPENAI_MODEL`；或 `VL_EVAL_FAST_BASE` + `VL_EVAL_FAST_KEY`。都没有时评测不跑，Summary 和评论里写明缺什么。

**强烈建议用专门给 CI 的、额度很低的测试 key**，不要用线上服务正在用的 key。一次完整评测每道题回答一次；图没过视觉校验的，再加修图的请求，和线上一样，最多修两轮。key 泄露或用超了，删掉这一个就行，不影响线上。

## 建 environment `live-eval`

1. 仓库 → Settings → Environments → New environment，名字填 `live-eval`。
2. **不要**勾 Required reviewers：勾了，每天那次会一直停着等人批准。代价是能往本仓库推分支的人都能改工作流读到 Key，所以只放专用、低额度的测试 Key。fork 来的 PR 拿不到。
3. **Deployment branches and tags** 选 No restriction，这样能对任何分支手动评。只评 `main` 的话，可以限制成只有 `main`。
4. 在这个 environment 里加上面的 secrets（Environment secrets → Add secret），模型名加在 Environment variables 里。

## 怎么触发

PR 不会触发，合并也不等它。原来 Stitch 的 PR 碰到画图或服务端代码，每推一次就评一次，额度几乎都花在这里。只有两种方式会跑：

- **每天一次**：在 `main` 上，定在 18:30 UTC，GitHub 常晚几个小时。先由不带密钥的 `gate` 看影响回答和出图的代码变没变，没变就跳过，不花额度，Summary 里写着上次结果的链接。
- **手动**：Actions → eval-live-visual → Run workflow，选分支、模式（auto / deep / balanced / fast）、最多几题（0 = 全部）。手动的总会跑，代码没变也跑。想在合并前看某个 PR 画得怎么样，就选它的分支，结果会评论在 PR 上。

`gate` 怎么判断「没变」：

- 把仓库里评测用得到的文件算成一个指纹。用不到的在工作流的 `UNUSED` 名单里（文档、测试、安装脚本、首页等），名单以外的都算用得到，所以新加的文件默认会触发评测。`test/eval-live-visual-gate.test.mjs` 会去掉名单上的文件把 dry-run 走一遍，名单写错了会红。
- 每道题都答出来以后，上传一个用指纹命名的 artifact `visual-eval-done-<指纹>`，留 90 天。下次指纹一样就跳过；改回评过的老版本，也会跳过。
- 额度用完、断网、有题没答出来、中途取消，都不留这个记号，第二天再评。手动只评几题的、指定了模式的，也不算评过。
- 换模型、换 key 不在指纹里。换完想看效果，手动跑一次。

想停掉每天这次，删掉工作流里的 `schedule`。

## 给自动化（Stitch Loop）读结果

- 运行 Summary：Markdown 表格。最近一次评的是 `main`，不是某个 PR；中间合进来的改动是一起评的。
- PR 评论：只有对那个分支手动跑过才有，找正文带 `<!-- live-visual-eval -->` 的那一条（由 github-actions 机器人发，每次更新同一条）。
- artifact `live-visual-eval`：`eval-out/results.json`（每题的分数、图的种类、视觉门禁结果、实际渲染 SVG 与几何图元数、SVG 解析错误、字重叠/出界与回退提示数、`check.mjs` 运行状态与新问题、页面报错）和截图。

## 自动合并 Stitch 的 PR

`stitch-auto-merge.yml` 会合并同时满足这些条件的 PR，没有人先看：

- 是 Stitch 的应用账号开的（认账号编号，不认标题和分支名），分支在本仓库，要合进 `main`，不是草稿。
- `test` 通过，别的检查也没有失败或没跑完的，和 `main` 没有冲突。真模型评测不在里面：它每天在 `main` 上评一次，图画差了要到那时才看得出来。
- 没碰下面三类文件。完整名单在工作流的 `SENSITIVE` 里：
  - 管合并的规则：`.github/` 等 `.git*`、`AGENTS.md` 这类给 AI 的说明、ESLint 的配置和旧问题登记、`eval/`。
  - 外来的东西：依赖、第三方库、安装脚本、`scripts/`。
  - 登录和权限：`access.mjs`、`permissions.mjs`，和守着它们的测试。
- 没有 `hold` 标签。

别的服务端代码（`serve.mjs`、`mcp-server.mjs` 等）测试绿了就合，没有人先看。登录和权限不会跟着放开：

- 开端口、验登录都在 `access.mjs`，请求过了那里才到 `serve.mjs`；起 AI、给工具、给目录都在 `permissions.mjs`。
- `test/access-guard.test.mjs` 把服务真的开起来，逐个试 `serve.mjs` 里的每个接口，没登录的、别的网站来的都要被挡住；还查别的文件有没有自己开端口、起程序、多给 AI 工具。改服务端时绕过了上面两个文件，`test` 会红。

测试全绿、合了以后却出问题，就是少了测试：修的时候补一个能抓住它的，先确认它在有问题的版本上会红。

合之前还要在**最新的 `main`** 上再测一遍：把「现在的 `main` + 这个 PR」合到临时分支 `auto-merge-test`，在上面跑 `ci`，过了才合，用完就删。PR 自己的 `test` 可能是在旧的 `main` 上跑的，两个 PR 各自都绿，合到一起也会红（#87 和 #90 就是这样）。每个 PR 因此多等一轮 `ci`，两分钟左右；分支里已经带着最新 `main` 的 PR 不用再测。没过的不合，会在 PR 上留言，等 `main` 或 PR 有新提交再测；想原样重测，删掉那条留言。

`workflow_run` 仅响应本仓库 `main` 和 `stitch/**` 分支上 `ci` 的成功运行（其他分支、fork 以及 `skipped` / `cancelled` / `failure` 结果都不会启动 runner）；若偶发使用非 `stitch/` 前缀分支的 Stitch PR，`cron`（`17,47 * * * *`，GitHub 会跳过很多次，实际隔几个小时才跑）兜底仍会按账号编号识别并合并。

测过以后，把 `main` 快进到测过的那个提交（临时分支上的合并提交；PR 已经带着最新 `main` 时就是它自己的最新提交），GitHub 会把 PR 标成已合并。`main` 上就是测过的那份代码，`test` 的结果也跟着这个提交，所以合完不再跑一遍 `ci`。快进不是强推：测试期间 `main` 变了就不合，下一轮从新的 `main` 重新测。

一次只合一个，合完由 `Next round` 这一步启动下一轮，没有可合的 PR 时就停住。人直接合进 `main` 的提交照常跑 `ci`，没绿之前不自动合，红了就停下，等人修。

它自己不检出、不运行 PR 里的代码，只调 GitHub 接口；运行的总是 `main` 上的那份工作流。合并前的测试由 `ci` 跑，它只有只读权限、没有密钥。

- **拦住一个 PR**：贴 `hold` 标签（没有就先建一个）。
- **整个关掉**：Actions → stitch-auto-merge → 右上角 `…` → Disable workflow。
- **先看看会合哪些**：Actions → stitch-auto-merge → Run workflow，保持 `dry_run` 勾着。

## 保护 main

GitHub 上给 `main` 设了一条规则（仓库 Settings → Rules → Rulesets），对所有人都一样，没有例外名单：

- 提交上没有通过的 `test`（要是 GitHub Actions 跑出来的），就进不了 `main`，直接推和合并 PR 都算。
- 不能强推，不能删掉 `main`。

没有勾「必须通过 PR」：自动合并是把测过的提交直接快进到 `main`，勾了它就合不了。也没有要求 PR 先带上最新的 `main`。改 `ci.yml` 时别给 `test` 这个 job 改名，不然谁都合不了。
