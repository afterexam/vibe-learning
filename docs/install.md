# 安装和配置

三种用法，学习记录的格式都一样：

| 用法 | 谁来回答 | 看哪里 |
|---|---|---|
| 放在自己的服务器上，手机和电脑都能打开 | 你自己的模型接口（OpenAI 兼容） | [放在服务器上](#放在服务器上) |
| 装在 Mac 上 | 你的 Claude Code | [装在 Mac 上](#装在-mac-上) |
| 装在 Windows 上 | 你的 Antigravity | [在 Windows 上用 Antigravity](#在-windows-上用-antigravity) |

## 放在服务器上

要 Node 22。没有必须安装的依赖，下载就能跑；要接 Sentry 才需要 `npm ci --omit=dev`。

1. 下载，建好数据目录：

   ```bash
   git clone https://github.com/afterexam/vibe-learning.git && cd vibe-learning && mkdir -p ~/.vibe-learning
   ```

2. 写 `~/.vibe-learning/settings.json`，填你的模型接口：

   ```json
   { "agent": "openai", "openai": { "base": "http://127.0.0.1:5002/v1", "model": "模型名", "key": "可不填" } }
   ```

   也可以用环境变量 `VIBE_LEARNING_OPENAI_BASE` / `_MODEL` / `_KEY`，但 `agent` 仍要写成 `openai`（或设 `VIBE_LEARNING_AGENT=openai`）。这种方式没有工具：不上网、不读写文件，只凭模型自己知道的回答。

3. 设密码。**不设就没有登录，谁打开都能看、能提问。**下面这条会问你要密码，只把它的哈希存下来：

   ```bash
   node -e 'const c=require("crypto"),r=require("readline").createInterface({input:process.stdin,output:process.stderr});r.question("密码（输入时看得见）：",p=>{const s=c.randomBytes(16);console.log(["scrypt",16384,8,1,s.toString("base64"),c.scryptSync(p,s,32,{N:16384,r:8,p:1}).toString("base64")].join("$"));r.close()})' > ~/.vibe-learning/password-hash.new && chmod 600 ~/.vibe-learning/password-hash.new && mv ~/.vibe-learning/password-hash.new ~/.vibe-learning/password-hash
   ```

   换密码就再运行一次，不用重启。

4. 启动，`learn.example.com` 换成你的域名：

   ```bash
   VIBE_LEARNING_PUBLIC_HOST=learn.example.com node serve.mjs run
   ```

   先确认密码生效了：另开一个终端运行下面这条，要看到 `401`。看到 `200` 就是密码没设好，先别放到公网上。

   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:4178/
   ```

   它只听本机的 `127.0.0.1:4178`。前面放一个带 HTTPS 的反向代理或 Tunnel 转给它，并保留 `Host`，域名对不上的请求会被拒绝。要长期开着，用 systemd 之类托管这条命令。

代理和它不在同一台机器上，才需要 `VIBE_LEARNING_LISTEN=0.0.0.0`，这时务必设好密码，并且别让 4178 端口直接暴露在公网上。

想合并以后自动更新服务器，见 [`deploy.md`](deploy.md)。

### 让 Claude、Antigravity 或 Gemini 读学习记录

可选。设了密码以后，站点多一个只读的 MCP 接口 `https://learn.example.com/mcp`。连接时跳到站点自己的页面，输一次密码点同意。能读学习画像、卡点和误区、项目列表、点名的那个项目的问答文字；不能改任何东西，上传的文件和设置也读不到。作废在「学习画像」页底部的「已连接的应用」。前面的代理要把 `/mcp`、`/_oauth/`、`/_connections/` 和 `/.well-known/oauth-*` 原样转给服务，并保留 `Host` 和 `Authorization`。

- **Claude**：添加自定义连接器，填这个地址；要选身份时选 Claude 自己公布的那个（CIMD）。
- **Antigravity**：在 Add custom MCP server 里填这个地址，认证留在 Automatic；或者在 `mcp_config.json` 的 `mcpServers` 里加 `"vibe-learning-remote": { "serverUrl": "https://learn.example.com/mcp" }`。同意以后把页面上的授权码贴回 Antigravity。这和装在 Windows 上的本机插件是两回事，可以都装。
- **Gemini**：在网页版的 Settings → Connected Apps 里添加 custom app，填这个地址点 Next，跳到站点的授权页输密码同意就行（Gemini 会自己注册）。自动注册不行时，也可以展开 Advanced features 复制回调地址，在站点的 `/_connections/gemini` 手动登记，把生成的 Client ID 和密钥填回去。哪些账号和地区能用以 [Google 的说明](https://support.google.com/gemini/answer/17209137)为准。

## 装在 Mac 上

需要一台 Mac，装好并登录了 [Claude Code](https://claude.com/claude-code)。

**方法一（推荐）**：打开 Claude Code，把这句话发给它：

```
帮我安装 Vibe Learning：https://github.com/afterexam/vibe-learning
```

一两分钟就装好。装好后浏览器会自己打开首页，桌面上多一个「Vibe Learning」图标，Claude 会告诉你怎么用。

**方法二**：打开「终端」，粘贴这一行，按回车：

```
curl -fsSL https://raw.githubusercontent.com/afterexam/vibe-learning/main/install.sh | bash
```

### 给 Claude 看：帮用户安装时照这个做

1. 在终端运行 `curl -fsSL https://raw.githubusercontent.com/afterexam/vibe-learning/main/install.sh | bash`。它会确认装了 Claude Code，把程序放到 `~/.claude/skills/vibe-learning/`（同时是一个 skill，以后用户打 `/vibe-learning` 就能用），没有 18 版以上的 Node 就下载一份只给它用的（放在 `~/.vibe-learning/_node/`），再在「应用程序」里做图标、桌面放快捷方式、打开首页。不需要管理员密码。
2. 中途出错，照报错的话处理。多半是网络：上 GitHub 或 nodejs.org 要开代理的，请用户打开代理再运行一次。
3. 跑完，把最后「装好了」那一段原样转告用户。

### 怎么用

- **打开**：点桌面上的「Vibe Learning」（「应用程序」里也有，可以拖到程序坞），或者在 Claude Code 里打 `/vibe-learning`。
- **学**：在首页写一句想学的东西，按回车。有先后的事，图会分几页，点「下一步」往下翻。
- **追问**：哪一段没看懂，用鼠标选中它，点「问 Claude」。
- **复述**：鼠标移到回答上，点右上角的复述图标，用自己的话讲一遍。

### 要知道的

- **花的是你 Claude Code 的额度**。每个回答都用 Opus 认真想，一个回答一般要一两分钟，比平时聊天花得多。
- **学习记录**存在 `~/.vibe-learning/`，只在你的电脑上。
- **AI 能碰什么**：能上网查资料；只读得到每个学习项目自己的文件夹；只能往项目的 `files/` 里存东西；不能运行命令。想让它讲你电脑上的代码、软件，在 Claude Code 里说「让 Vibe Learning 能读我电脑上的文件」（会先跟你说清楚风险）。

### 更新和卸载

- **更新**：在 Claude Code 里说「更新 Vibe Learning」，或者再运行一次上面那行安装命令。学习记录不动。
- **卸载**：在 Claude Code 里说「卸载 Vibe Learning」。

## 在 Windows 上用 Antigravity

打开 PowerShell，粘贴这一行，按回车：

```
iex ((irm https://raw.githubusercontent.com/afterexam/vibe-learning/main/install.ps1) -replace '^\uFEFF')
```

它会问你选哪种用法：

### 1. 在 Antigravity 2.0 里原生用（推荐）

装成 Antigravity 2.0（App，v2.34 以上）的插件，放进 `~/.gemini/config/plugins/vibe-learning/`。不用装 agy，也不用装 Node（2.0 自带）。也可以用 agy 装：`agy plugin install https://github.com/afterexam/vibe-learning`。

- **打开**：在对话里说「打开 Vibe Learning」「用 Vibe Learning 学 X」，它在对话旁的侧栏打开；也可以从侧栏的 **+** 菜单或 **⋯ > Plugins** 手动打开。没有做左边栏整页入口：整页没有所属对话，2.0 不让它把题交给 agent。
- **迟迟没出字**：右下角会显示「Antigravity 在答 N 道题」。点开左边栏新生成的那个后台对话，看是不是在等你确认权限。
- **谁来答**：学习页把题目排队，面板取走，用 MCP Apps 的 `ui/message` 交给 2.0 自己的 agent（在同一个项目里另开一个后台对话）；agent 答完调用插件工具 `submit_answer` 交回，学习页显示出来。用的是 2.0 的登录和额度。
- **第一次**：agent 调用 `submit_answer` 时 2.0 可能会问要不要允许，选「总是允许」。
- **交回前先检查**：agent 用 `blocks`（每个 JSON 对象一项）交回，不用自己转义；如果用 `text` 交、里面有解析不了的对象（比如图里 SVG 的引号没转义），工具会拒收并告诉它哪里坏了，让它整份重交，免得学习页把整张图静默丢掉。
- **日志**：数据目录的 `server.log`（排队、取走、交回、超时）和 `mcp.log`（插件这边取题、交答案、被拒的原因）。
- **和其它用法的区别**：答案是一整段回来的，不再边写边画；面板要开着才有人答（没开面板时 60 秒后提示「没有人来答」）；每道题会在项目里多一个后台对话。
- 原理：`mcp-server.mjs` 是插件的 MCP 服务（`mcp_config.json`），提供面板 `antigravity/app.html`（里面嵌着 `http://127.0.0.1:4178/`）和几个工具；`serve.mjs` 在 `"agent": "app"` 时不自己起 AI，而是排队等面板来取（`/__app/next`、`/__app/answer`，凭数据目录里 `.app-token` 的口令）。

### 2. 用 agy 命令行在后台回答，在浏览器里用

Antigravity IDE 本身不能被别的程序调用，这种用法要装官方命令行版 `agy`（和 IDE、2.0 共用同一个 Google 登录）。没装的话安装命令会问你要不要用官方命令装上（`irm https://antigravity.google/cli/install.ps1 | iex`），装完让你登录一次。程序放到 `%LOCALAPPDATA%\vibe-learning\`，数据目录 `settings.json` 写 `"agent": "agy"`，桌面放一个「Vibe Learning」快捷方式。

和 Mac + Claude Code 版的区别：

- **上网**：`agy` 在后台回答时没人点「允许」，要审批的操作会被直接拒掉。读网页默认要审批，所以不放行就上不了网。安装时答 `y`，会在 `~/.gemini/antigravity-cli/settings.json` 的 `permissions.allow` 里加 `read_url(*)`，这是 agy 的全局设置。
- **能写哪里**：用 `--mode accept-edits` 运行，项目文件夹里的文件它都能写，不只是 `files/`（回答格式里仍要求它只写 `files/`）。运行命令要审批，所以一律被拒。
- **读整台电脑**：`readAnywhere` 对 agy 不起作用；要在 agy 的设置里开 `allowNonWorkspaceAccess`。
- **模型**：默认用 agy 自己设的模型。想指定，设环境变量 `VIBE_LEARNING_AGY_MODEL`（`agy models` 里的名字）和 `VIBE_LEARNING_AGY_EFFORT`（low…max）。

两种用法用数据目录 `settings.json` 的 `agent`（`app` | `agy` | `claude`）切换，学习记录是同一份。注意：在 2.0 里打开面板会把它设成 `app`。

## 想用 Codex 或别的 AI

整个程序只有一处在调用 AI：`serve.mjs` 里的 `startAgent()`，它按设置分给 `startClaude()`、`startAgy()`、`startApi()`（模型接口）或 `startApp()`（Antigravity 2.0 插件）。想换成 Codex 或别的命令行 AI，把这个仓库交给你的 AI，让它先读 `AGENTS.md` 的「换成别的 AI」，照着改这一个函数就行。
