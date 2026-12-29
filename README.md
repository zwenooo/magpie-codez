# CodeZ

安装后，在 Magpie 左侧的 **插件 → CodeZ 面板** 添加密钥。这里是唯一填写密钥的地方，不需要再去插件列表登录。

1. 在 [CodeZ 令牌管理](https://codezsy.com/console/token) 创建或复制 API 密钥。
2. 打开「CodeZ 面板」。首次使用直接显示添加表单，粘贴密钥；名字可以不填，接口默认「自动」。
3. 点「添加」。验证成功后，Magpie 的供应商里就能选 CodeZ 的模型。已有密钥升级后不用重填。

## 记忆增强

添加密钥后，可在 CodeZ 面板顶部打开「记忆增强」。默认关闭，开关保存在 Magpie 配置目录的 `codez-memory.json`，所有 CodeZ 密钥共用，下一次请求生效。

本机 Codex 通过 CodeZ 内置线路使用 Responses 时，插件按当前工作目录和问题在本机查找相关资料。匹配的片段会作为用户上下文随请求发送到 CodeZ，计入输入用量。日志显示来源和条数。自定义域名、远程请求、子代理以及缺少会话或项目信息的请求会跳过检索。

- Magpie 的全局、当前项目和 Codex 专属有效记忆。
- Codex 的 `memories/MEMORY.md` 项目偏好与知识条目，以及手动添加的记忆笔记。
- Claude Code 在用户主目录和当前项目的 `memory` 目录下保存的 Markdown 文件。共享目录只读一次。

检索采用本地关键词匹配，过滤重复内容和常见凭据格式。每次最多加入 8 条、合计约 2.8 KB，记忆缓存最长 30 秒。关闭后停止附加新片段。需要支持请求钩子及会话、来源、工作目录标识的 Magpie 版本。

## 模型和线路

- 模型列表来自每把密钥自己的 `/v1/models`：一把密钥属于 CodeZ 的一个分组，
  只列这个分组能用的模型。多把密钥（比如 gpt 分组、国模分组、gemini 分组）
  都归在同一个 CodeZ 供应商下，请求会发给列着这个模型的那把。
- 对话模型的文本、图片和音频输入能力按这把密钥的 `/v1/models` 返回的 `modalities.input`
  或 `input_modalities` 声明。旧列表沿用模型系列判断图片能力。使用 Responses 发送音频时，
  在 `input_audio` 部分的 `audio_url` 填写音频的 Base64 数据 URL。附件入口由客户端提供。
- 每个模型走哪个接口：
  - GPT、Codex、o 系列走 Responses。CodeZ 原生支持，它的模型列表里却只标了
    `openai`（Chat）；
  - Claude 走 Messages；
  - Gemini 模型：CodeZ 列表里标了 `gemini` 的，走 Gemini 原生接口
    （generateContent），发到 CodeZ 的 `/v1beta`（和 `/v1` 同一级）。Gemini CLI
    的请求按 Gemini 的格式发过去，不再经过 Chat 转换（0.4.3 起）；
  - 生图模型（CodeZ 列表里标了 `image-generation` 的，如 `gpt-image-2`）只用来画图，
    走 CodeZ 的 `/v1/images`。Codex 的生图工具用当前这个供应商的
    生图模型画（0.7.3 起；之前声明成 Responses，magpie 认不出，Codex 会报“Codex's
    provider has no matching image model”）。密钥的“只走 Responses”不影响生图模型；
  - 其他模型走 Chat completions。

  CodeZ 列表里标出的其他接口写进 `also`：客户端用那些接口发来的流式请求原样转发，
  不做翻译。插件给每个请求都带上 `Authorization: Bearer <密钥>`：magpie 按模型
  自己的接口放密钥（Gemini 模型放在 `x-goog-api-key`），而 CodeZ 的 Responses
  接口只认 `Authorization`。
- 联网搜索：插件向 magpie 声明 CodeZ 自己执行搜索。Claude Code 的 WebSearch 和 Codex 的
  `web_search` 走 Messages 或 Responses 时原样发给 CodeZ，由它搜索并返回结果。0.8.0 及以前
  没有这项声明，magpie 会在转发前去掉搜索工具，除非另外配置了 magpie 自己的搜索。只有 Chat
  接口的模型（如 DeepSeek）不受影响，仍由 magpie 的搜索处理。能不能搜到取决于密钥的分组和
  模型。
- 地址：在面板里为每把密钥分别选线路，下拉菜单中会显示说明：
  - `api-cfmax.codezsy.com`：Cloudflare 优选节点，线路稳定；
  - `codezsy.com`：主站域名，和网站、控制台同一个地址；
  - `api-s.codezsy.com`：多台服务器中转，不经过 Cloudflare；
  - 自定义地址：填 `/v1` 那一级，只填域名会自动补 `/v1`。

  前两个经过 Cloudflare：100 秒内还没开始回应的请求会被断开（524）。流式请求不受
  影响；不走流式又很久才出结果的请求，用 `api-s`。这几个地址后面是同一个 CodeZ，
  同一把密钥哪个都能用。插件 0.2.0 之前登录的账号没记地址，走
  `api.codezsy.com`；要换地址，在面板里改（见下）。
- 账号那一行写着这把密钥走的地址和它列出的模型，按系列数，多的在前，比如
  `api-s.codezsy.com · Claude 12 · GPT 11`，几把不同分组的密钥一眼能分开。
  CodeZ 不通过 API 公开密钥的额度（`quota_details_hidden`），所以没有用量数字，
  余额去 codezsy.com 看。
- 路由：magpie 按模型挑密钥，列表里没有这个模型的密钥排在后面，所以 GPT 发给有
  GPT 的那把、Claude 发给有 Claude 的那把。账号区写的"前一个额度用完换下一个"是
  magpie 给订阅账号的通用说明，插件改不了。

## 面板（0.5.0 起）

magpie 侧边栏「插件」组里的「CodeZ 面板」：

- 密钥：Magpie 保存的每把 CodeZ 密钥一行，写着名字、密钥末 4 位、地址、分组
  （按系列数的模型）和能不能用。点一行展开它的模型：CodeZ 说每个模型支持哪些接口，
  magpie 默认走哪个、哪些客户端请求原样转发。
- 接口：添加或编辑密钥时，面板自动从该密钥的模型列表读取 Chat、Responses、Messages 和 Gemini 声明。更换为自定义地址后点「读取协议」。下拉菜单显示支持各协议的对话模型数量，绿点和毫秒数表示该协议的代表模型实测成功及本次耗时。
  - 「自动」按上面的默认规则处理。选定协议后，支持它的模型只走该协议，其余模型继续自动选择。生图独立使用图片接口。
  - 「实测协议（计费）」为每种协议挑一个代表模型发送一次小请求，最多四次，按实际用量计费。实测后只提供成功的协议，列表未标注时仅对实测通过的模型生效。悬停在结果上可以查看测试模型与状态。实测结果按密钥和地址缓存 10 分钟，点保存才修改路由。
  - 同时有其他系列支持 Responses 且全部 GPT 对话模型都支持时，可单独限制 GPT。旧版保存的「GPT 只走 Responses」和「全部模型只走 Responses」继续生效，选「自动」可解除限制。

  对所有经 Magpie 用这些模型的 Agent 生效。Magpie 按模型记接口，两把密钥列着同一个模型时，请选相同的协议。
- 编辑：点「编辑」只显示编辑表单，可改名字、换密钥、换地址、限制接口。换了密钥或地址先向 CodeZ 要一次模型列表，CodeZ
  拒绝或连不上就不保存。名字会显示在 magpie 供应商编辑窗口的账号那一行。
- 添加、删除密钥：在面板里点「添加密钥」即可添加下一把。点「删除」后可选「确认删除」或「取消」，5 秒后自动取消。确认后只删除 Magpie 中保存的这把密钥，CodeZ 上的令牌不受影响。
- 线路测速：每把密钥向每个 CodeZ 地址要两次模型列表，取快的，标出最快的地址，可以
  一键改用。不花额度。
- 模型接口测试：首次打开或切换密钥、模型时，GPT 系列对话模型默认只选 Responses，其他对话模型预选自己的默认接口。可手动取消或多选。
  点模型行的「测试」可定位到测试区。点击测试区的测试按钮后，面板直接向 CodeZ 的每个已选接口发一次计费请求，显示结果、耗时和报错原文。

改动通过 magpie 交给插件的 `client.auth.set` / `auth.remove` 写进
`plugin-auth.json`，面板列表只显示密钥末 4 位。全新安装时，添加第一把密钥后才注册供应商。

Magpie 会保留使用过的供应商，旧安装和移除全部密钥后仍可能显示「登录」。
这个按钮和供应商页的「添加」由 Magpie 提供，插件不能隐藏。点这些按钮或执行
`magpie plugin login codez` 时，插件会拒绝这条登录路径，提示改用侧栏的「CodeZ 面板」，不会接收或保存密钥。

面板服务只监听 `127.0.0.1`，默认端口 `3589`。升级时旧进程可能还在处理请求。插件先注册模型，再在后台等待原端口释放并接管，不阻塞模型调用。如果原先打开的页面提示已断开，稍后点「重新加载面板」。请先核对上次操作的结果，页面不会自动重发保存、删除或付费测试请求。若其他程序长期占用端口，在插件选项里把 `port` 改为可用端口。

## 安装

```sh
magpie plugin add github:zwenooo/magpie-codez
```

安装并启用后，打开左侧的「CodeZ 面板」。

## 和手动加的 CodeZ 供应商并存

如果 magpie 里已经有一个 id 为 `codez` 的供应商（fork 的 CodeZ 预设，或者手动
加的中转站），插件的供应商会叫 `codez-plugin`，两者互不影响。把旧的删掉之后，
插件的供应商就叫 `codez`，模型名仍是 `codez/<模型>`，原来按这个名字挑的模型
还能对上。

## 注意

- 模型的上下文长度和价格 CodeZ 的列表里没有，插件不填（显示为未知）。
- 一个供应商超过 24 个模型、又没有挑选时，magpie 只先放出前 24 个。用
  `magpie provider models codez +<模型>` 或在供应商页里挑。

## 开发

```sh
bun test
magpie plugin add <本文件夹>
```

## 版本

从 GitHub 装（不带 `#…`）的跟着 `main`，有新提交时 magpie 提示更新；要固定某个版本，用
`github:zwenooo/magpie-codez#v<版本>`。

发布新版本：改好、提交后，把 `package.json` 的 version 提上去，提交，再
`git tag v<版本> && git push origin main v<版本>`。

npm 上的 `magpie-plugin-codez` 停在 0.2.0，不再更新：插件市场没有收录（登记 PR
magpie-community/plugins#1546 被关闭，维护者说以后会出合作方案），不在市场里 npm 包
和 GitHub 地址没有区别，而每次发 npm 都要网页登录和安全密钥批准。

这个插件原先在 [zwenooo/magpie-plugins](https://github.com/zwenooo/magpie-home)（现已改名为 magpie-home）
的 `packages/codez` 里（最后一版是 tag `codez-v0.1.0`），2026-11-25 拆成了独立仓库。
那边还有 skill 和这些插件的来龙去脉（`docs/roadmap.md`）。

## 许可

MIT
