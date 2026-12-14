# dsh-dl-progress

在 DeepSeek Harness 界面右下角显示下载任务的面板插件：**任务名 + 真实百分比进度条 + 速率 + 剩余时间**，带收起/展开和失败原因。插件自带下载工具 `download_file`，也能兜底识别 shell 下载命令和进度 JSON 文件。

支持 DeepSeek Harness **0.3.x**（在 `0.3.0-rc.2` 上开发与实测）。

## 效果预览

> 以下三张均为插件在本机 DSH `0.3.0-rc.2` 上真实运行时截取的**浅色主题**界面（从实机截图中裁出面板区域并等比放大 2 倍）。截取时间：2026-12-15。

| 下载中（10%） | 下载中（64%） | 已完成 |
|---|---|---|
| ![下载中 10%：1.8 MB / 18.0 MB · 10% · 318.5 KB/s · 剩 52 秒](docs/screenshots/running-10.png) | ![下载中 64%：11.7 MB / 18.0 MB · 64% · 316.5 KB/s · 剩 20 秒](docs/screenshots/running-64.png) | ![已完成：node-v22.14.0-win-x64.zip · 33.3 MB / 33.3 MB · 100%](docs/screenshots/done.png) |

- **下载中**：标题行显示「下载任务」「1 个进行中」和「收起」；卡片内是任务名、百分比徽标、进度条，下方左侧是 `已下载 / 总计 · 百分比`，右侧是 `速率 · 剩余时间`。两次截图中同一约 320 KB/s 的限速任务从 10% 走到 64%，速率与剩余时间同步刷新。
- **已完成**：绿色「已完成」徽标 + 满进度条 + `33.3 MB / 33.3 MB · 100%`；不再播放跑马灯。结束后约 30 秒自动从面板消失。
- **失败**：红色「失败」+ 红色进度条 + 错误详情一行（如 `HTTP 404`、`连接提前结束：收到 300 B，应为 1.0 KB`、`已取消`、`进度文件长时间未更新`）。
- 总大小未知时：跑马灯样式的不确定进度条，不编造百分比；只有运行中的任务会出现跑马灯。
- 进度条的运行色跟随宿主 `--dsw-alias-brand-primary`（浅色主题下为深色，如截图所示），完成/失败使用主题的成功/错误色；深色主题与 `prefers-reduced-motion` 走同一套 token 与媒体查询，但**深色主题尚未截图验证**。
- 面板宽度上限 360px，下方固定右下角，高度上限 `min(60vh, 520px)`，任务多时内部滚动。

## 触发条件

面板**不会**拦截浏览器下载、任意网络请求或 `web_fetch` 工具。它只认识下面三种显式来源。

### 1. `download_file` 工具（主要来源，推荐）

插件启用后会在宿主注册一个模型工具 `download_file(url, path?)`，出现在可用工具列表中；**任何 agent/会话在模型决定调用它时触发**，不需要额外配置。

```text
download_file(url, path?)
  url   http(s) 下载地址（必填）
  path  保存的绝对路径（可选；省略则存到系统临时目录，以 URL 文件名命名）
```

- 只有 `http://` / `https://` URL 会被接受；相对 `path` 返回明确错误，不会猜测目录。
- 写入过程流式进行，每约 150 ms 更新一次任务状态。
- **可靠性**：先写同目录临时隐藏文件 `.name.<id>.part`，全部成功才发布到最终路径；失败 / 取消 / 超限会删除临时文件。
- **不覆盖**：目标文件已存在时自动改用 `name (1).ext`、`name (2).ext`……（实测第二次下载同路径生成了 `throttled-demo (1).bin`，原文件保留）。
- **完整性**：响应带 `Content-Length` 时核对实收字节数，提前断流判失败；未知长度以实际接收量作为总大小；gzip 等自动解压响应不会拿压缩长度误算百分比。
- **上限 8 GB**：在响应头和接收过程中双重拦截。
- 失败原因可见：HTTP 状态、取消、超时、连接中断、磁盘写入错误、超限。

### 2. shell 下载命令（兜底识别）

宿主把每条 shell 命令（`pwsh` / `bash` 工具，无论前景或后台）记为 job，`job.label` 就是完整命令；插件监听 jobs 生命周期事件，**命令文本命中以下特征时**自动建卡。只识别，不改变命令行为。

| 命令 | 触发条件（完整正则见 `lib/core.js` 的 `DOWNLOAD_CMD`） |
|---|---|
| `curl` | 出现 `curl` 且带 `-o <file>`、`-O`、`--output`、`--output-document` |
| `wget` | 出现 `wget` 即触发 |
| `aria2c` | 带 `-o` 或 `--dir` |
| `Invoke-WebRequest` | 带 `-OutFile` |
| `Start-BitsTransfer` | 带 `-Destination` |
| `git clone` | 任意位置出现 `git clone` |
| `pip` / `pip3 install` | 任意位置出现 |
| `npm` | `npm i` / `install` / `ci` / `exec` |
| `npx` | 出现 `npx` |
| `pnpm` | `pnpm i` / `install` / `add` / `exec` / `dlx` |
| `yarn` | `yarn add` / `install` / `dlx` |
| `huggingface-cli download`、`hf download` | 任意位置出现 |
| `ollama pull` | 任意位置出现 |

**不会触发**的例子：只查询接口的 `Invoke-WebRequest -Uri ...`（没有 `-OutFile`）、不带 `-o/-O` 的 `curl https://...`、`Get-Content` 等读取命令。

字节进度能力取决于命令内容：

- 命令里带**字面 Windows 绝对路径**（如 `curl -o C:\dl\a.zip ...`）→ 每 400 ms `stat` 该文件，给出 `已下载 / 总计`、速率；再用 `HEAD` / `Range: bytes=0-0` 探测总大小。
- 路径是变量（`$dst`）、相对路径、非 Windows 路径，或总大小未知 → 只显示任务名和不确定进度条。
- 任务结果以 jobs 真实状态为准：`completed` 且退出码 0 才算「已完成」；`failed` / `killed` / 非零退出码显示「失败」并带原因；运行超过 30 分钟未结算的任务主动标为失败。
- 精确进度请优先用 `download_file`。

### 3. 约定式进度文件（脚本主动写入）

任何脚本都可以往 `~/.dsh/download-progress/<id>.json` 写一行 JSON 来喂面板：

```json
{"id":"dl-abc","name":"pkg.zip","received":5242880,"total":10485760,"status":"running","updatedAt":1762899999000,"speed":1048576,"etaMs":5000}
```

- `status` 可为 `running` / `done` / `failed`；`detail` 可带失败原因；`updatedAt` 为毫秒时间戳。
- 面板通过 `/dsh-dl-progress/state` 读取该目录（最多每秒扫一次）；只接收白名单字段，URL / 路径等字段被忽略。
- 超过 10 分钟未更新的 `running` 任务显示为失败「进度文件长时间未更新」。
- 该目录不存在时完全静默，不影响其他来源。

## 安装与启用

```sh
dsh plugin --profile <你的 profile> add dsh-dl-progress
```

重启或重载 DSH 后，插件列表中出现「下载进度面板 / Download progress panel」。插件无配置项；禁用插件会同时移除 `download_file` 工具与面板。

## 状态接口

```text
GET /dsh-dl-progress/state        → {"tasks":[…],"now":…}
GET /dsh-dl-progress              → 307 到 /state
```

- **需要登录态**：路由声明 `auth: 'required'`，浏览器用正常同源凭据访问；匿名直接请求得到 401 是预期行为。
- 只返回展示字段：`id, name, status, received, total, speed, etaMs, startedAt, updatedAt, source, detail`；不返回 URL、本地路径。
- 未匹配路径 404，非 GET/HEAD 405（带 `Allow: GET, HEAD`），内部错误 500（JSON）。

## 面板行为

- 无任务时完全隐藏；有任务时出现在右下角。
- 「收起」只折叠本地显示，不停止下载；重新展开后仍在。
- 运行中约 700 ms 刷新一次；空闲约 1200 ms；标签页隐藏时暂停轮询，重新可见立即刷新；单次请求 8 秒超时。
- 轮询失败不会清空上次已知任务，连续失败两次后显示「暂时无法获取下载状态」；恢复后自动消失，不会锁定到坏地址。
- 任务在文本上以纯文本渲染，不解析 HTML。
- 进行中任务一直保留到结束；结束（`done` / `failed`）后默认再展示 30 秒，由宿主自身定时器清理，不依赖前端轮询；任务表上限 100 条，超出时优先淘汰最早的已结束任务。
- 面板是页面全局浮层（`shell.overlay` slot），同一宿主下的多个页面共享同一份任务列表。

## 已知限制

- 百分比只在总大小已知时显示；shell 变量路径、分块传输场景只有不确定进度。
- shell 路径的字节统计依赖字面 Windows 绝对路径，在 macOS / Linux 上没有字面路径的字节进度。
- 面板不提供取消、暂停、续传、重试按钮；需要重新下载时再次调用工具即可。
- 同一路径同时下载两次时两个任务都会成功，后完成的会拿到 `(1)` 这类后缀。
- 单次下载上限 8 GB，当前不暴露配置项。
- 插件不拦截 DNS / 内网地址；`download_file` 的权限与运行 Harness 的用户相同，请只下载可信来源。
- 面板正在进行的进度条在浅色主题使用宿主主品牌色（深色）；若需要更鲜明的强调色可改主题 token。

## 自测

```sh
npm install
npm test
```

45 个用例全部通过，使用 Node 内置 test runner + jsdom + React，不访问外部网络：

- `test/manager.test.js`（27 个）：流式下载、未知长度、gzip、断流、HTTP 4xx、大小上限、取消、超时、不覆盖、jobs 状态映射、进度文件合并/过期、任务清理。
- `test/host.test.js`（4 个）：路由契约、工具注册、jobs 订阅、卸载释放资源、通过注册后的工具真实下载。
- `test/client.test.js`（9 个）：空状态、运行/完成/失败卡片、错误详情、跑马灯规则、注入转义、轮询节奏、隐藏暂停、路由降级与重试、收起、主题 token。
- `test/contract.test.js`（5 个）：包清单、bundle patch、本地化元数据、图标、懒注册契约、文档内图片文件存在性。

运行环境另做过真实下载实测：34.9 MB 公网文件、18 MB 限速文件（抓到 10% 与 64% 两次「下载中」帧）、同路径重名不覆盖、完成后 30 秒自动消失。

## 排错

- 面板不出现：确认已启用插件；在已登录页面检查 `/dsh-dl-progress/state` 是否 200；无任务时面板按设计隐藏。
- 插件行显示 `failed`：看 `diagnostic`，多为工具 schema 不合法（DSH 0.3 的 `tools.register` 需要标准 JSON Schema）。
- 有卡片但一直跑马灯：该任务总大小未知（见「触发条件」各来源的能力边界）。
- 速率不显示：刚开始下载还没有采样点，或速度已归零。
