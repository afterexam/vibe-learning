# 文件格式

数据目录：`~/.vibe-learning/`（环境变量 `VIBE_LEARNING_HOME` 可以换）。

| 文件 | 谁写 | 内容 |
|---|---|---|
| `profile.json` | 学习者（可选） | `{"learner": "学习者是谁、喜欢怎么学"}`，新开的项目都带上这段；没有就用默认的 |
| `settings.json` | 学习者（可选） | `{"readAnywhere": true}`：页面上的 AI 能读这台电脑上所有的文件；`{"approvedSourceDirs": ["/Users/me/Projects/my-site"]}`：用户明确批准给 AI 通过 `--add-dir` 读取的目录列表；`{"videoDirs": ["/Users/me/Movies/courses"]}`（或环境变量 `VIBE_LEARNING_VIDEO_DIRS`）：明确允许 `/<slug>/video` 播放的额外视频目录列表（默认只允许项目自身目录内的视频文件）。不写的话，默认只读得到项目自己的文件夹 |
| `server.log` | 服务 | 日志 |
| `learner-profile.json` | 服务（后台做梦） | 学习画像：`v`（2：分了讲过、大概懂、已掌握三档；没有的是旧版本写的，提问时把里面的「已掌握」当大概懂）、`general`（学习习惯）、`subjects`（按学科）、`at`（什么时候写的，比它早的项目小结都算用过了）、`from`（这次用了哪些项目的小结），上一版在 `prev` |
| `learner-edits.json` | 学习者（在画像页 `/_profile/` 上改） | `{"general": 一条, "subjects": {"学科名": 一条}}`，一条是 `{"text": "他写的", "at"}` 或 `{"off": true, "at"}`（删掉了，不再整理）。做梦只读不写，所以他改过的不会被改回去；做梦后来补充的写在 `learner-profile.json` 的同名段里，提问时接在他写的后面 |
| `mcp-grants.json` | 服务（`access.mjs`） | 让 Claude、Antigravity、Gemini 读学习记录的连接，一次授权一条：`id`、`client`（哪个应用；没有的是旧版本写的，都算 Claude）、`mark`（当时密码的指纹，换了密码就对不上）、`at`、`used`（最近一次读），`tokens` 里只有通行证的哈希和到期时间。删掉这个文件等于全部作废 |
| `mcp-clients.json` | 服务（`access.mjs`，Gemini 调 `/_oauth/register` 自己注册时写） | 自己注册来的应用：`clients` 里每条 `id`、`redirects`（只会是 Google 的回调）、`secret`（密钥的哈希，公共客户端没有）、`at`。最多 20 条，超了先丢没换到过通行证的 |
| `mcp-gemini.json` | 服务（`access.mjs`，在 `/_connections/gemini` 登记时写） | 能来连的那个 Gemini：`id`（Client ID）、`secret`（密钥的哈希）、`redirect`（他那个 Google 账号的回调地址，里面有账号编号，别公开）、`at`。只有一个，重新登记就换掉 |
| `_dream-state.json` | 服务（后台做梦） | 做梦没做成的记录：`{"fails": {"<slug>": {"n": 连着几次, "at": "最后一次的时间"}}}`，总梦的键是空字符串，做成就删掉那一条。删掉这个文件只会让它马上再试 |
| `feedback.jsonl` | 服务（`api/feedback`） | 回答下面的赞 / 踩，一行一条，只追加：`{ts, slug, page, answerId, questionKey, vote: "up"|"down"|null, kind: "vote"|"reason", reason?}`。`page` 是回答所在页（主线为空），`questionKey` 是服务从回答里取的问题开头（≤200 字），`vote: null` 是取消，`kind: "reason"` 是点完以后补的一句原因（≤500 字）。同一个回答以最后一行为准；页面也在 localStorage 里记一份 |
| `<slug>/topic.json` | 首页开项目时服务写，后台开题再补全 | 项目名、学习者、资料在哪、底稿、起步问题 |
| `<slug>/data/qa/<id>.json` | 页面写 | 一次问答 |
| `<slug>/files/` | 页面上的 AI 写 | 学习者让它存下的资料（Markdown） |
| `<slug>/media/`、`<slug>/source/` | 做课程的工具 | 只有课程项目有：笔记里的截图；老师的原话，一块一份 |
| `_course/…` | 做课程的工具 | 只有课程项目有。下划线开头，不算项目 |
| `_deleted/<日期时间>-<slug>/` | 服务 | 首页上删掉的项目，整个挪到这里，首页不再列。挪回数据目录、去掉前面的日期时间就找回来了。下划线开头，不算项目 |
| `_deleted/画像/<时间>.json` | 服务 | 画像页上删掉的一段或一个知识点 |
| `_deleted/<slug>-备注/qa/<id>.json` | 服务 | 学习页上删掉的备注（连同挂在它下面的备注），每个问答挪到这里。挪回 `<slug>/data/qa/` 就找回来了 |

学习页不再生成 `index.html`：服务每次打开都用 `template.html` 现场生成。以前留下的 `index.html`、`meta.json` 没用了，留着不影响。

学习者的问答和资料，不改不删，除非学习者要求。改数据前先看清每个文件是谁写的，学习者可能刚在页面上问过。

## topic.json

```jsonc
{
  "schema": 2,
  "slug": "mvs1j7ovsvz",             // 小写字母、数字、连字符；和目录名一样
  "title": "VS Code 怎么用",          // 主题名，短
  "scope": "这次想弄懂什么，一句话",
  "learner": "学习者是谁、会什么、为什么学、喜欢怎么学",
  "sources": [                        // 供提示词和页面展示参考的资料来源（不会自动授予 --add-dir 权限）
    { "path": "/Users/me/Projects/my-site", "note": "他自己的代码，主要逻辑在哪个文件" },
    { "url": "https://code.visualstudio.com/docs", "note": "官方文档" }
  ],
  "approvedSourceDirs": [             // 可选，仅由用户手工配置：明确批准传给 --add-dir 的本机目录；开题和做梦不会写这个字段
    "/Users/me/Projects/my-site"
  ],
  "brief": "底稿：整理好的事实、数字、学习者自己的情况。页面上的 AI 每次都会读到",
  "starters": ["可以从这里问起的问题，2 到 4 个"],
  "createdAt": "2026-10-27T00:00:00.000Z",
  "dream": {                          // 后台做梦写的；发给页面时只留 at、mode、qaCount、digest
    "at": "2026-10-28T00:00:00.000Z", "mode": "deep", "qaCount": 12,
    "qaIds": ["<读过的问答 id>"],
    "left": 3,                        // 上次没读完、还剩几个问答；没有这一项的是旧版本写的，下次做梦时会补读当时可能漏掉的
    "cut": { "id": "<问答 id>", "at": 29900 }, // 可选：有一个问答太长，读到第几个字
    "digest": { "subject": "数学", "text": "这个项目的小结" },
    "olds": [{ "at": "…", "subject": "数学", "text": "还没进过学习画像的旧小结" }], // 可选
    "since": "2026-10-28T00:00:00.000Z", // 这次做梦开始的时候：之后点的赞踩下次再看
    "points": [{                      // 每个知识点懂到哪；没有这一项的是旧版本写的，提问时把底稿里的「已掌握」当大概懂
      "id": "p1", "name": "导数",
      "level": "大概懂",               // 讲过、大概懂、已掌握。已掌握要有复述讲对的依据
      "why": "一句话依据", "stuck": "可选：现在还卡在哪",
      "myth": "可选：误区，以为……，其实……；讲对了就去掉",
      "retell": "偏",                  // 可选：最后一次复述，对、偏、没讲完
      "signs": ["复述", "选中追问", "反复问"], // 有过哪些信号
      "qa": ["<依据的问答 id>"], "at": "最近一个依据是什么时候问的",
      "mine": "…",                     // 可选：他自己在画像页定过档的时间。之后做梦不改这一档，除非他后来又复述讲对了
      "gone": "…"                      // 可选：他删掉的时间，这时只剩 id 和 name，免得又写回来
    }]
  },
  "prevDream": {},                    // 上一次做梦之前的 brief、starters、scope、sources
  "preparing": true,                  // 只在刚开的项目上：后台还在起标题、写底稿；写好了就去掉。服务重启时没做完的也会去掉
  "splitting": true, "probing": true, // 同上：还在看要不要拆成几个小问题、还在出摸底题
  "first": { "q": "首页写的那句话", "images": ["…"], "fnames": {} }, // 只在刚开的项目上：还没问出去的第一个问题。页面打开就问它，问出去就去掉
  "course": {                         // 只有课程项目有（做课程的工具写，公开版不带这个工具）：一门视频课的一集
    "id": "python",                   // 课的 id：同一门课的几集写一样的，首页按它收成一张卡片，这门课的页在 /_course/<id>/
    "name": "某门课", "no": 1, "total": 9, "teacher": "谁讲的",
    "duration": "2:02:28",            // 视频多长
    "video": "/Users/me/Movies/…/01.mp4", // 视频文件；页面从 <slug>/video 播放，能拖进度条
    "captions": "/Users/me/Movies/…/01.vtt", // 可选：WebVTT 字幕文件（.vtt）；不写时自动探测与 video 同目录同基名的 .vtt / .zh.vtt / .zh-CN.vtt / .en.vtt
    "captionsLang": "zh"              // 可选：字幕语言代码，默认 "zh"；页面从 <slug>/captions 挂载 <track kind="captions">
  }
}
```

课程视频字幕规范（满足 WCAG 2.2 SC 1.2.2）：

- 推荐在视频同目录放置同基名 WebVTT 文件（如 `01.mp4` 对应 `01.vtt` 或 `01.zh.vtt`），或在 `topic.json` 中显式设置 `course.captions`（仅允许项目目录或 `videoDirs` / `VIBE_LEARNING_VIDEO_DIRS` 白名单内的 `.vtt` 文件）。
- 存量课程若仅有 `.srt` 字幕或尚未生成字幕，可用 `ffmpeg -i 01.srt 01.vtt` 转换，或用 Whisper 等离线转写工具导出 WebVTT（`whisper 01.mp4 --output_format vtt --language zh`）后放入同目录，刷新学习页即可自动挂载；缺失 `.vtt` 文件时播放器不会发起字幕请求，避免 404。

`sources` 里有敏感文件（密钥、密码）时，在 `note` 里写明「只看结构，不写出来」。

## data/qa/<id>.json：一次问答

```jsonc
{
  "id": "q1a17c555744",               // 和文件名一样
  "at": "2026-10-27T00:00:00.000Z",
  "q": "学习者的问题",
  "thread": "mvqp1x2abc",              // 可选：在哪条备注那一页里；没有就是开头那一页
  "anchor": { "qa": "<问答 id>", "start": 30, "end": 38, "text": "选中的那段" },  // 只有一条备注的第一个问答有：从哪个问答的回答里、哪一段长出来
  "retell": { "qa": "<问答 id>" },      // 只有一页复述的第一个问答有：复述的是哪个回答。复述页也用 thread 记一页，但不挂在原文下面。从邀请点进来的还有 p、name：讲的是哪个点
  "invite": { "p": "p1", "name": "导数", "qa": "<问答 id>", "at": "…" }, // 可选：这个回答下面邀请他用一两句话讲讲哪个点、复述哪个回答。一个点只邀请一次，就看有没有这一项
  "card": true,                        // 可选：在侧栏 300px 备注卡片里提问时为 true
  "lesson": { "part": "learn", "no": 2, "from": 1260, "to": 3900, "raw": "/…/source/块2 ….md" },
                                       // 只有课程项目的笔记有（做课程的工具写）：part 是 pre（预习）、learn（学）、review（复习）；
                                       // 学的那几块还有第几块、视频里从几秒到几秒、这一块老师原话的文件。笔记不算学习者问的问题
  "near": "<笔记的问答 id>",            // 只在课程项目开头那一页上学习者问的问题上：问的时候正在看笔记的哪一块，回答就接在那一块后面
  "color": "red",                      // 可选，只在带 anchor 或 retell 的那个问答上：学习者给这一页（这条备注）标的颜色，red、pink、coral、orange、brown、sand、lime、green、mint、teal、cyan、sky、indigo、violet、purple、magenta、gray、slate 之一
  "blocks": [                          // 回答本身：text、view、saved，格式见 answer-spec.md。课程的笔记里还有 img、fold 和一步一张图的 steps，见下面
    { "t": "text", "md": "……" },       // 复述页里导师先追问的那一答只有一块字，带 "ask": true，没有图；连着几个就是追问了几轮
    { "t": "view", "kind": "flow", "…": "…" }
  ],
  "interrupted": true,                 // 可选：回答中途断了，存下的是收到的部分
  "marks": [                           // 可选：学习者在这个回答里标黄的地方
    { "start": 12, "end": 40, "text": "标记的原文" }  // 在回答文字（textContent）里的位置；对不上时按原文找
  ],
  "qmarks": [                          // 可选：学习者在自己的问题里标黄的地方，位置算在问题文字 q 里
    { "start": 0, "end": 4, "text": "标记的原文" }
  ]
}
```

`blocks` 里复述页上 AI 画的图（`kind: "draw"`），学习者点了「收进思维模型」，会多一个 `"kept": "<收进来的时间>"`，首页的「思维模型」一栏就列这些图；再点一下取消，字段删掉。

一步步翻的图（`kind: "steps"`，「上一步」「下一步」翻）有两种写法。每一页的话有两种放法：`say` 是已经画在图里的那句话的纯文字，页面上不另显示，只给目录、搜索和后面的回答读（边讲边画）；`md` 是旧写法，显示在图上面。

- 页面上的 AI 回答用的：只有一张完整的图，`{"t":"view","kind":"steps","title":"……","alt":"……","steps":[{"say":"第 1 页图里那句话"},{"say":"……"}],"svg":"<svg…>"}`。图里的东西标 `data-step="2"`（第 2 页起出来）或 `data-step="2-3"`（只在第 2 到 3 页），翻到哪页亮到哪；不标的一直在。图里的话包在 `data-say="3"` 里：第 3 页出来，翻过去以后变淡。
- 课程笔记用的（做课程的工具写）：一页一张图，`steps` 里每页带自己的 `svg`：`{"t":"view","kind":"steps","title":"……","alt":"……","steps":[{"svg":"<svg…>","say":"这一页图里那句话"}]}`。前面几页的话变淡，画图时就画好。

课程笔记里另外两种块（只有做课程的工具写，页面上的 AI 不用）：

- `{"t":"img","items":[{"src":"media/文件名.jpg","caption":"说明"}]}`：一排截图，点了看大图。
- `{"t":"fold","kind":"raw"|"quiz","title":"……","md":"……"}`：折起来的一段。raw 是老师原话，quiz 是自测题（标题是题目，点开是答案）。

文字里的时间（`0:41`、`0:41:12`，时:分 或 时:分:秒；`0:21–1:05` 算一个）在课程项目里会变成能点的链接，点了视频跳过去。

一页复述也是 `thread` 相同的一串问答，第一个带 `retell`。它在复述合集下面，不在原文那一页的侧栏里。

一条备注就是 `thread` 相同的一串问答；它挂在 `anchor.qa` 那个问答的回答上，那个问答在哪一页，备注就在哪一页的侧栏里。备注里还能再长备注，一层层下去。

旧版本留下的字段（`topic.json` 的 `root`、`base`；问答里的 `tier`、`focus`、`angles`、`ctx`、`pano`、`extra`；`data/meta/map.json`）页面不再用，留着不影响。问答里的 `extra` 还会接在原回答后面显示。
