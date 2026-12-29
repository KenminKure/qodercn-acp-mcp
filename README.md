# qodercn-acp-mcp

面向 Qoder CN 的本地异步 MCP 服务。主控用 `qodercn_fire` 提交一轮任务，收到 `jobId` 后即可继续工作。用 `qodercn_check` 或 `qodercn_wait` 查询进度，必要时处理权限、取消任务或在同一会话续聊。

服务通过 [Qoder CN 官方 ACP 入口](https://docs.qoder.cn/cli/acp) 启动 `qodercn --acp`，只接受 ACP v1 且标识为 `qoder-cli-cn` 的对端。Qoder CLI CN 需自行安装。

## 让 AI 客户端上手

从 0.1.1 起，服务在 MCP 的 `initialize` 或 `server/discover` 响应中提供英文 `instructions`，说明如何派发、追踪、审批、取消和续聊。客户端决定是否将它传给模型。只读取 `tools/list` 的客户端也能看到各工具和参数的说明。使用这些工具无需额外安装 Skill。

连接后，可先让 AI 执行一次不发送模型提示的检查。

> 调用 `qodercn_list_models`，使用当前工作区的绝对路径作为 `directory`，列出模型和当前型号的推理档位。到此停止，不派发任务。

如果客户端仍显示旧说明，先核对实际启动的可执行文件和版本，再重新连接 MCP 服务。

## 本地启动

需要 Node.js 24 或更新版本、npm 和已登录的 Qoder CLI CN。先在项目目录构建。

```sh
node --version
qodercn --version
npm ci
npm run build
```

将下面的启动参数交给支持 stdio 的 MCP 客户端。把两个示例路径换成本机绝对路径。客户端如果未继承终端 PATH，也请给出 Node 和 `QODERCN_MCP_BIN` 的绝对路径。直接运行构建入口，确保 stdout 只有协议消息。

```json
{
  "mcpServers": {
    "qodercn-acp": {
      "command": "node",
      "args": ["/opt/qodercn-acp-mcp/dist/index.js"],
      "env": {
        "QODERCN_MCP_ROOT": "/work/project",
        "QODERCN_MCP_MAX_ACCESS": "read"
      }
    }
  }
}
```

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `QODERCN_MCP_ROOT` | 服务启动目录 | 可提交任务的根目录，要求真实路径在此范围内。多项目可分别启动服务 |
| `QODERCN_MCP_BIN` | `qodercn` | 中国版 CLI 入口，可改为绝对可执行文件路径，不接受额外参数 |
| `QODERCN_MCP_STATE_DIR` | `~/.local/state/qodercn-acp-mcp` | 存放本机 SQLite 数据库的专用目录。自定义时使用绝对路径，POSIX 下须由当前用户拥有且无组和其他用户权限 |
| `QODERCN_MCP_MAX_ACCESS` | `edit` | 服务允许的最高级别，取 `none`、`read` 或 `edit`。每次新任务默认仍是 `none` |

需要跨客户端接续时，使用相同的系统用户、状态目录和根目录。仅向可信主控开放服务。同一根目录下的客户端能看到和控制彼此的作业，建议按信任范围分开状态目录，放在工作区外。

## 主控调用流程

1. 首次使用时调用 `qodercn_list_models` 获取中国版当前可用的模型名称和 ID。带 `model` 再查询可得到该模型的推理档。查询需要网络和登录，会创建并关闭空会话，不发送模型提示。
2. 先生成唯一 `requestId`，用 `qodercn_fire` 发出任务并记住 `jobId`。在 24 小时保留期内，相同根目录、相同键和相同参数会返回原作业，参数冲突报 `REQUEST_CONFLICT`。省略键会每次创建新任务。
3. 短轮询用 `qodercn_check`，希望等到有结果或需要处理权限时用 `qodercn_wait`。观察超时只会返回 `timedOut: true`。若 MCP 连接中断，重连后可按编号继续查，也可从 `qodercn_jobs` 找回编号。
4. 若收到 `input_required`，逐条核对 `pending`，按授权调用 `qodercn_permission`。处理后继续等同一作业。需要中止执行才用 `qodercn_cancel`。
5. 原轮次结束后用 `qodercn_reply` 加上原来的 `sessionId`、新提示和新 `requestId` 开始下一轮。每轮有独立的结果和作业编号。历史回放不会拼入新回答。

### 工具清单

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `qodercn_list_models` | `directory`，可选 `model`、`reasoningEffort`、`contextWindow` | `models`、`reasoningEfforts` 和 `runtime` |
| `qodercn_fire` | 同上，另需 `prompt`，可选 `access`、`requestId` | 立即返回作业摘要及 `duplicate`，初始通常没有 `sessionId` |
| `qodercn_check` | `jobId`，可选 `detailed`、`offset`、`limit` | 默认摘要，详情包含本轮回答和配置 |
| `qodercn_wait` | 同上，可选 `timeoutSeconds`，默认 30，范围 0 到 86400 | 遇到待授权、终态或超时即返回，终态默认含详情 |
| `qodercn_permission` | `jobId`、`permissionId`、`decision` | 接受一次 `allow_once` 或 `reject_once` 的决定，返回作业摘要 |
| `qodercn_cancel` | `jobId` | 请求取消，最多观察 8 秒，重复取消终态作业返回已有结果 |
| `qodercn_reply` | `sessionId`、`prompt`，可选 `requestId` | 继承目录、模型参数及权限，返回新 `jobId`、`parentJobId` 和递增的 `turn` |
| `qodercn_jobs` | 可选 `limit`，默认 20，范围 1 到 100 | 当前根目录最近作业摘要，按提交顺序从新到旧 |

`directory` 必须是已有目录的绝对路径。提示为纯文本，不接受前导斜杠命令。模型名、档位与请求键使用字母或数字开头，可含 `._:/+@-`，最多 160 个字符。模型及推理档可留给 CLI 默认值决定，限定额度时应显式传入。窗口以 token 数传给 `--context-window`，不会推断服务端实际生效值。

### 例子

以下均为工具的 `arguments` 或返回对象的字段节选。模型和推理档需先经本机会话确认。提交 `qodercn_fire` 后只需保留编号，等执行进程完成握手。

```json
{
  "directory": "/work/project",
  "model": "Kimi-K3.2-Flash",
  "reasoningEffort": "low",
  "contextWindow": 200000,
  "access": "read",
  "requestId": "review-20261229-001",
  "prompt": "读取 README.md，列出本地构建步骤。"
}
```

```json
{
  "jobId": "f58c27c7-2783-4d0f-8094-992f5c26a83d",
  "turn": 1,
  "status": "accepted",
  "duplicate": false
}
```

调用 `qodercn_wait` 观察这一轮。

```json
{"jobId":"f58c27c7-2783-4d0f-8094-992f5c26a83d","timeoutSeconds":15}
```

```json
{
  "jobId": "f58c27c7-2783-4d0f-8094-992f5c26a83d",
  "sessionId": "59860131-f30c-4df5-9ace-771f9c7899a8",
  "status": "completed",
  "stopReason": "end_turn",
  "timedOut": false,
  "text": "运行 npm ci，再运行 npm run build。",
  "runtime": {
    "cliVersion": "1.2.7",
    "sent": {"model":"Kimi-K3.2-Flash","reasoningEffort":"low","contextWindow":200000,"permissionMode":"default"},
    "reported": {"model":"Kimi-K3.2-Flash","modelId":"kmodel","reasoningEffort":"low","mode":"default","contextWindow":null},
    "backend": null
  }
}
```

使用 `qodercn_reply` 续聊。

```json
{"sessionId":"59860131-f30c-4df5-9ace-771f9c7899a8","requestId":"review-20261229-002","prompt":"测试命令是什么？"}
```

若某轮返回待授权请求，用当前作业编号及 `pending[].permissionId` 调用 `qodercn_permission`。例如拒绝这次操作。

```json
{"jobId":"f58c27c7-2783-4d0f-8094-992f5c26a83d","permissionId":"c4050319-3740-43d5-9b04-95fc1ed12dd8","decision":"reject_once"}
```

### 回执和状态

工具同时提供 JSON 文本和 `structuredContent`。工具本身的错误带 `isError` 或 MCP 参数错误。查询成功后要读取作业的 `status`、`stopReason` 和 `error` 判断执行结果。所有时间戳均为 Unix 毫秒。

| 状态 | 含义和下一步 |
| --- | --- |
| `accepted` | 已登记，正在准备启动或建立会话。可以立即查询或取消 |
| `running` | 已进入提交提示的阶段，继续观察。相同会话并发续聊返回 `SESSION_BUSY` |
| `input_required` | 有一个或多个待处理的 ACP 权限请求，决定后恢复运行。每项 5 分钟超时后拒绝 |
| `cancelling` | 已登记取消请求。原轮次可能比取消先完成，最终以原请求的结果为准 |
| `completed` | ACP 返回 `end_turn`。仍应检查回答、授权拒绝次数、文件差异及测试结果 |
| `failed` | 启动失败、明确的 ACP 错误或 `refusal`、`max_tokens`、`max_turn_requests`。若已有 `submittedAt`，可能留下部分改动 |
| `cancelled` | 在发送提示前取消，或已收到原提示的 `cancelled` 停止原因。已写入内容不会回滚 |
| `unknown` | 进程丢失、提交后断链或无法确认停止。先核实进程与工作区，禁止自动重发。服务会拒绝在此状态的会话上续聊 |

- `progress` 给出更新次数、工具调用次数、最近操作、拒绝次数、可见回答长度和已报告的编辑文件数。若 ACP 有相应事件还会提供计划进度与上下文用量。详情的 `editedPaths` 最多列出 64 个通过路径检查、ACP 标为已完成的编辑路径，实际改动以工作区为准。
- `detailed: true` 包含 `requested` 和 `runtime`。后者分别记录发送给 CLI 的选项、会话回显和可核实的后端信息。缺失时保留空值。服务从当前会话动态匹配配置项，显式模型或档位不匹配时会在发送提示前停止。
- `text` 仅组合当前提示的助手文本块。默认每页 16384 个 UTF-16 代码单元，`limit` 最大 65536。有 `nextOffset` 时可用它继续查询。每轮最多保留 262144 个代码单元，超过后设置 `progress.truncated`。

## 权限和生命周期

| `access` | CLI 内置工具白名单 | CLI 权限模式 |
| --- | --- | --- |
| `none` | 空，传入 `--tools ""` | `dont_ask` |
| `read` | Read、Grep、Glob | `default` |
| `edit` | Read、Grep、Glob、Edit、Write | `default` |

- 仅在可信目录使用。服务使用 `--strict-mcp-config`、空的 `--setting-sources` 和空 `mcpServers`，不向 CLI 暴露 ACP 文件和终端接口，不提供 Shell、子代理或绕过权限的选项。[中国版权限规则](https://docs.qoder.cn/cli/permissions)允许部分内置操作直接执行。服务只能拦截 CLI 送来的权限请求，工具白名单和路径检查无法替代操作系统沙箱。
- 只转交范围明确、可单次授权的读取、搜索和编辑。目录外路径、符号链接、已识别的敏感路径、命令执行等直接拒绝。单次同意时再次核对路径。权限回执只提供操作类别和路径，不包含拟写入的完整内容。无法判断是否符合授权时应拒绝。
- 每轮启动独立的后台 Node 进程和一个 CLI。进程间通过 SQLite 交换进度与控制信号。MCP 客户端或服务退出后，后台进程仍可独立运行。系统重启、进程被强杀、托管环境统一回收进程树时无法保证保活。观察超时不限制模型运行时长，请主动跟踪未结束的任务。
- 启动阶段限时 45 秒。显式取消发送 ACP `session/cancel` 并处理待决权限，等待原提示最多 5 秒确认。正常结束会尝试 `session/close` 并回收子进程。续聊优先 `session/load`，仅声明 `resume` 时使用 `session/resume`。加载失败不会另起会话重放。
- 作业、回答和去重键在终态后保留 24 小时，启动服务、提交或列出作业时清理过期记录。到期后不要依赖旧键去重。数据库以明文保存结果和必要的作业元数据，可能含有项目内容。原始提示通过 stdin 管道传递，去重使用摘要，服务不保存原始提示字段、内部推理、工具原始输入输出或 CLI stderr。回答可能复述输入，CLI 自身的会话记录遵循 Qoder CN 的保存机制。

## 验证

```sh
npm test
npm run test:pack
```

自动化测试通过模拟 ACP 子进程和真实 MCP stdio 通道运行，不调用付费模型。打包测试执行 `npm pack --dry-run`、生成本地 tarball、核对白名单、临时安装并从实际 bin 发起模拟作业。安装依赖可能需要联网。已在 macOS 上验证，其他平台的进程回收、命令入口和路径行为需另验。

参考 [中国版工具参数](https://docs.qoder.cn/cli/tools)、[模型与推理强度](https://docs.qoder.cn/cli/models)、[ACP 会话建立](https://agentclientprotocol.com/protocol/v1/session-setup) 和 [ACP 提示及取消](https://agentclientprotocol.com/protocol/v1/prompt-turn)。

## 许可证与改进分享

本项目采用 [GNU 通用公共许可证第 3 版](./LICENSE)，仅适用第 3 版（`GPL-3.0-only`）。本软件不提供任何担保，详见许可证全文。第三方依赖和 Qoder CLI CN 各自适用其原有许可条款。

npm 包随附与 `dist/` 对应的 TypeScript 源码（`src/`）、`tsconfig.json`、`package.json` 和 `LICENSE`。如需从发布包重新构建，请将包解压到独立目录，在含有 `package.json` 的目录中运行 `npm install --include=dev` 和 `npm run build`。

欢迎公开分享你的改进。你可以直接 [Fork 原仓库](https://github.com/KenminKure/qodercn-acp-mcp/fork)，也可以在独立仓库的 README 中注明基于 [`qodercn-acp-mcp`](https://github.com/KenminKure/qodercn-acp-mcp) 并简述变化，方便其他人搜索和复用。这些分享方式均为自愿，是否向上游提交 PR 由你决定。
