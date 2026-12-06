# WeForge

**多人实时协作的云端开发平台。**

发一个链接，团队成员就能进入同一个工作区，一起编辑代码、打开终端、运行服务和查看预览。WeForge 的工程重点是协作一致性、运行环境管理，以及故障发生后的可恢复性。

> 当前阶段：M0 工程骨架。本地可启动服务状态页、API、Go Runner 和 PostgreSQL。下文的协作工作区是首版开发目标。

## 本地启动

使用 Node.js 24、npm 11、Go 1.25，以及可运行 Linux 容器的 Docker Engine 和 Docker Compose v2。Windows 可使用 Docker Desktop 的 Linux 容器模式，Web、API 和 Go Runner 可直接在 PowerShell 中启动。

在仓库根目录安装依赖，并把 `infra/dev/.env.example` 复制为 `infra/dev/.env`。示例凭据只供本地开发使用。

```sh
npm ci
docker compose --env-file infra/dev/.env -f infra/dev/compose.yaml up -d --wait
```

在三个终端中分别运行以下命令：

```sh
go -C services/runner run .
```

```sh
npm run dev:server
```

```sh
npm run dev:web
```

浏览器访问终端显示的地址，默认是 `http://127.0.0.1:5173`。状态页可刷新 API、PostgreSQL 和 Runner 的检查结果。也可访问 `http://127.0.0.1:3001/api/healthz` 和 `http://127.0.0.1:3001/api/readyz`。

如果已有 PostgreSQL 17，可跳过 Docker 启动步骤，将 `infra/dev/.env` 中的 `DATABASE_URL` 指向该实例。修改数据库映射端口时，同时更新 URL。Runner 读取进程环境中的 `RUNNER_PORT`。变更该端口时，在 Runner 终端设置该变量，并更新 `infra/dev/.env` 中的 `RUNNER_URL`。如果设置 `API_PORT`，Web 和 API 使用同一份本地环境配置。

## 第一版做成什么

第一版面向组织内的开发者，在一台 Linux Docker 主机上运行一个预设的 Node.js 项目模板：

- 通过 GitHub 登录，创建工作区并授权另一位成员加入。
- 两个独立浏览器同时编辑同一文件，显示光标与在线状态。
- 一个用户断线后继续编辑，重新连接后同步到一致内容。
- 编辑内容获得服务端持久化确认后，页面刷新或后端重启都能恢复。
- 在工作区打开终端，启动开发服务器，通过带权限校验的地址查看预览。
- 停止、启动工作区时保留已保存的文件，并回收残留进程与临时资源。

**首版验收场景：**两位成员并发编辑一个项目，其中一人断网后重连；等待保存完成后重启协作服务和运行容器，验证代码内容一致、文件完整、项目可以重新运行。

## 开发重点

| 方向 | 要解决的问题 |
| --- | --- |
| 协同编辑 | 并发修改、个人撤销、断线重连、文件重命名和删除冲突 |
| 数据持久化 | 区分“已连接”“已同步”和“已保存”；持久化失败时避免错误报告保存成功 |
| 运行环境 | 工作区生命周期、资源配额、终端、端口预览和异常回收 |
| 文件一致性 | CRDT 文档与运行目录的同步、外部文件修改的冲突处理 |
| 访问控制 | HTTP、协作 WebSocket、终端与预览采用一致的工作区权限边界 |

## 技术方向

| 部分 | 初始选择 | 职责 |
| --- | --- | --- |
| Web | React + TypeScript + Vite | 工作区界面、文件树、连接与保存状态 |
| 编辑器与终端界面 | Monaco + Yjs / y-monaco + xterm.js | 编辑、共享文档、远程终端展示 |
| API 与协作服务 | Node.js + TypeScript | 身份、权限、工作区元数据、WebSocket 和文档持久化 |
| Runner | Go + Docker Engine API | 工作区容器、进程、文件物化、终端与运行状态 |
| 数据 | PostgreSQL + 工作区持久卷 | 元数据、文档更新和检查点、运行目录 |

先在单个 API / 协作服务实例和单个 Runner 上完成闭环，模块边界为之后的多机部署保留空间。依赖的具体版本在 M0 工程初始化时确定并提交锁文件。

## 路线图

| 阶段 | 结果 | 完成标准 |
| --- | --- | --- |
| M0 · 工程与协议基线 | 仓库骨架、开发环境、协议和 CI | 新成员可以按文档启动骨架；服务契约和关键状态有明确约定 |
| M1 · 可靠的协作编辑 | 权限、多人编辑、持久化与重连 | 两个独立客户端可协作；已确认保存的内容经重连和服务重启仍可恢复 |
| M2 · 可运行的协作工作区 | Runner、终端、预览、文件同步与故障恢复 | 完成上方首版验收场景，并验证访问控制与资源回收 |

后续方向包括 Git 快照与分支、工作区休眠与恢复、多机调度。进入开发前分别补充设计和验收标准。

## 项目文档

- [架构与关键决策](docs/architecture.md)：模块边界、持久化语义、运行环境和故障处理。
- [M0 服务与协议](docs/decisions/0001-m0-contract.md)：已实现的健康探针及后续协议约定。
- [开发路线与验收](docs/roadmap.md)：阶段范围、首批工作和交付门槛。
- [协作约定](CONTRIBUTING.md)：认领任务、提交变更和验证方式。

开发任务使用本仓库的 Issues 和 Milestones 管理。先认领 M0 的协议与工程骨架任务，再按依赖推进。

## 代码布局

```text
apps/web/           浏览器界面
apps/server/        TypeScript API 与协作服务
packages/protocol/  客户端与服务端共享的契约、错误码和事件定义
services/runner/    Go 运行环境服务
infra/dev/          本地开发所需的容器与配置
docs/               架构、路线与后续设计决策
```
