# dsh-dl-progress

在 DeepSeek Harness 界面右下角显示下载任务：**任务名 + 真实百分比进度条 + 速率 + 剩余时间**，并带收起/展开与失败原因。

支持 DeepSeek Harness **0.3.x**（在 `0.3.0-rc.2` 上开发与验证）。

## 安装

```sh
dsh plugin --profile <你的 profile> add dsh-dl-progress
```

重启或重载 DSH 后，插件详情中应看到「下载进度面板」。插件无额外配置项。

## 三种进度来源

### 1. `download_file` 工具（推荐）

插件自己就是下载器：流式 `fetch`、自己写盘、在循环里累加字节数，进度精确到字节。

```text
download_file(url, path?)
  url   http(s) 下载地址（必填）
  path  保存的绝对路径（可选；省略则存到系统临时目录，以 URL 文件名命名）
```

特点：

- 每个任务独立：`received` 精确、`speed` 用 150 ms 采样窗做指数平滑、`etaMs = (total - received) / speed`，总大小未知时不显示 ETA。
- **可靠性**：下载写到同目录的临时隐藏文件 `.name.<id>.part`，全部成功才移到最终路径；任何失败 / 取消 / 超限都会删除临时文件。
- **不覆盖**：目标文件已存在时自动改用 `name (1).ext`、`name (2).ext`……不会截断同名文件。
- **完整性**：响应带 `Content-Length` 时核对实际字节数，提前断流会判失败并显示原因；未知长度以实际接收量作为总大小。gzip 等自动解压的响应不会拿压缩长度误算百分比。
- **上限**：单次最大 8 GB（`Content-Length` 或实际接收均会拦截）。
- **失败有原因**：HTTP 状态、取消、超时、磁盘写入错误、超限都会以 `failed` 显示，并附简短说明。

### 2. shell 下载的兜底识别

插件订阅 host 的 jobs 事件；当命令 label 命中下载特征时建卡：

```text
curl -o / curl -O / wget / aria2c -o / --dir
Invoke-WebRequest -OutFile / Start-BitsTransfer -Destination
pip install / npm i|install|ci|exec / npx / pnpm add|install|i / yarn add
git clone / huggingface-cli download / hf download / ollama pull
```

能力边界：

- 只有命令里带**字面 Windows 绝对路径**时，才每 400 ms `stat` 该文件并给出字节进度；再用 `HEAD` / `Range: bytes=0-0` 探测总大小。
- 路径是变量（`$dst`）或相对路径，或总大小未知时，只显示任务名和不确定进度条（跑马灯）。
- 任务结果以 jobs 的真实状态为准：`completed` 且退出码 0 才算完成；`failed` / `killed` / 非零退出码显示失败；超过 30 分钟未结算的任务会主动标为失败，不会永远停在「进行中」。
- 只是偶尔命中，不建议依赖它获得精确进度；需要精确进度请用 `download_file`。

### 3. 约定式进度文件（可选）

脚本可以写 `~/.dsh/download-progress/<id>.json`：

```json
{"id":"dl-abc","name":"pkg.zip","received":5242880,"total":10485760,"status":"running","updatedAt":1762899999000,"speed":1048576,"etaMs":5000}
```

`status` 可为 `running` / `done` / `failed`；`detail` 可带失败原因。插件最多每秒读一次该目录，只接受白名单字段。长期不更新（默认 10 分钟）的 running 任务会显示为失败「进度文件长时间未更新」。

## 状态接口

```text
GET /dsh-dl-progress/state        → {"tasks":[…],"now":…}
GET /dsh-dl-progress              → 307 到 /state
```

- **需要登录态**：路由声明 `auth: 'required'`，浏览器用正常的同源凭据访问。直接匿名请求会得到 401，这是预期行为。
- 只返回展示所需的字段：`id, name, status, received, total, speed, etaMs, startedAt, updatedAt, source, detail`；不返回 URL、本地路径等内部信息。
- 未匹配路径 404，非 GET/HEAD 405，内部错误 500（JSON）。
- 进行中任务保留到结束，结束后默认展示 30 秒再由自身定时器清理；不需要客户端轮询来触发清理。

## 面板行为

- 固定右下角，宽度不超过 360px，高度不超过 `min(60vh, 520px)`，可滚动；无任务时完全隐藏。
- 有任务时显示标题「下载任务」、进行中/已结束计数和「收起/展开」按钮。
- 运行中：任务名、百分比（总大小已知时）、字节数 / 总数、速率、剩余时间。
- 总大小未知：跑马灯样式的不确定进度条，不编造百分比。
- 已完成：绿色「已完成」+ 100% 绿色条（零字节任务只显示「已完成 100%」的语义标签）；**不会继续播放跑马灯**。
- 失败：红色「失败」+ 错误详情一行（如「HTTP 404」「连接提前结束：收到 300 B，应为 1.0 KB」「已取消」）；也不会继续动画。
- 主题：通过 `shell.overlay` slot 渲染为 React 组件，颜色全部来自 `--dsw-alias-*` 主题变量（含浅色/深色与 `prefers-reduced-motion`）。
- 轮询：运行中约 700 ms，空闲约 1200 ms；标签页隐藏时暂停，重新可见立即刷新；8 秒请求超时；失败不会永久切到坏路由，也不会清空上次已知任务（连续失败两次后显示一条「暂时无法获取下载状态」的提示）。

## 自测

```sh
npm install
npm test
```

测试全部用 Node 内置 test runner + jsdom + React，不访问外部网络：

- `test/manager.test.js`：流式下载、未知长度、gzip、断流、HTTP 错误、大小上限、取消、不可覆盖、超时、jobs 状态映射、进度文件合并/过期、任务清理等。
- `test/host.test.js`：路由契约（方法、404、405、鉴权声明、状态序列化）、工具注册、事件订阅、卸载后资源释放。
- `test/client.test.js`：空状态、运行/完成/失败卡片、错误详情、未知大小跑马灯、HTML 注入转义、轮询节奏、隐藏暂停、路由降级与重试、收起、主题 token。
- `test/contract.test.js`：包清单、bundle patch、本地化元数据、图标和客户端懒注册契约。

## 已知限制

- 百分比只在总大小已知时显示；分块上传或 shell 变量路径只有不确定进度。
- shell 路径的字节统计依赖运行平台的文件系统语义（字面 Windows 路径）。
- 面板是单页面全局浮层；多个标签页会显示同一份宿主任务列表。
- 插件不重试失败的下载；重新调用工具即可。
- 单次下载上限 8 GB，可通过代码中的默认值调整（当前不暴露配置项）。
- 插件不拦截 DNS / 内网地址，`download_file` 与运行 Harness 的用户权限相同，请只用来下载可信来源。

## 排错

- 面板不出现：`GET /dsh-dl-progress/state` 需要登录态；在已登录的页面开发者工具中查看是否有 200 响应和任务。
- 插件行显示 `failed`：查看 `diagnostic`，多为工具 schema 不合法（`tools.register` 需要标准 JSON Schema）。
- 有卡片但一直跑马灯：该任务总大小未知（见「能力边界」）。
- 速率不显示：刚开始下载还没有采样点，或速度已归零。
