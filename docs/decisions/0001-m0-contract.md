# 0001 · M0 服务与协议基线

状态：开发基线。健康探针随骨架实现，其余契约用于 M1/M2 设计与评审。

## 服务入口

API 和 Runner 都绑定本机回环地址。Vite 同源代理 `/api`，浏览器直接访问 API 的生产入口由后续部署设计决定。

| 服务 | 存活检查 | 就绪检查 |
| --- | --- | --- |
| API | `GET /api/healthz` 返回 200 与 `{"status":"ok"}` | `GET /api/readyz` 并发检查 PostgreSQL 的 `SELECT 1` 和 Runner 的就绪接口。两者通过时返回 200，否则返回 503。响应包含 `status` 和 `checks.database`、`checks.runner` |
| Runner | `GET /healthz` 返回 200 与 `{"status":"ok"}` | `GET /readyz` 在当前骨架中返回 200 与 `{"status":"ready"}`。接入 Docker 后加入依赖检查 |

健康探针不包含请求正文或凭据，不缓存响应。Web、API 和跨语言冒烟测试均使用 `packages/protocol` 中的响应验证。Go 只依赖标准库，现阶段通过同一验证器检查响应。业务协议从 v1 开始，HTTP 路径使用 `/api/v1`，WebSocket 消息携带 `version: 1` 与 `type`。等 Runner 加入结构化操作消息后，用一份版本化 JSON Schema 定义跨语言结构并生成类型。

同一版本允许添加可忽略的字段。字段含义、枚举或鉴权语义发生不兼容变化时启用新版本。业务错误对象包含 `code`、`requestId` 和可选的安全提示，基线错误码包括 `FORBIDDEN`、`NOT_FOUND`、`CONFLICT`、`INVALID_STATE`、`RESOURCE_EXHAUSTED` 和 `UNAVAILABLE`。

## 身份与文件

开发和部署使用各自的 GitHub OAuth App。开发回调预留 `http://127.0.0.1:3001/api/v1/auth/github/callback`，用一次性 state 绑定发起登录的浏览器。GitHub 组织成员检查计划使用 `read:org`，仅接受目标组织内 active 成员。OAuth token 留在服务端。应用自行签发不透明会话 cookie 并在数据库保存可撤销的会话，使用 HttpOnly 和 SameSite=Lax，HTTPS 部署启用 Secure。

| 能力 | owner | editor | viewer |
| --- | --- | --- | --- |
| 读取文件、加入协作、访问预览 | 是 | 是 | 是 |
| 创建或修改文件、提交协作更新、使用终端、启停 | 是 | 是 | 否 |
| 管理成员 | 是 | 否 | 否 |

所有入口按当前成员关系授权，撤权后终止相关连接。文件以服务端生成的稳定 ID 标识，重命名保留 ID。树操作按工作区元数据版本执行，通过事务检查并更新版本，活跃路径必须唯一。删除保留墓碑，晚到的文档更新不能复活文件。

## 文档 revision 与持久化确认

每个文件持有自己的递增 revision。客户端为每个更新生成唯一 `updateId`，重连重发时保留该 ID。服务端按 `(fileId, updateId)` 去重，在同一事务中追加 Yjs 更新并分配 revision。提交成功后返回 `durabilityAck`，含 `fileId`、`updateId` 和 `revision`。同一 ID 内容不同返回 `CONFLICT`；数据库异常返回 `UNAVAILABLE`，客户端保存待重试状态。同步完成事件与持久化确认分开表示。

检查点包含能还原的完整 Yjs 状态及覆盖的 revision。服务端验证可重放后提交检查点，并在同一事务截断已覆盖更新日志。去重记录独立保留，确保重试仍返回同一 revision。运行前 checkpoint 固定文件树版本与每个有效文件的已保存 revision，在一致的数据库快照中生成。Runner 完成物化后才启动命令。

## Runner 状态与幂等

状态转换为 `stopped → starting → running → stopping → stopped`。转换失败进入 `failed`，调用方可以重新发起期望操作。API 保存目标状态、观测状态、状态版本和失败类别。只有获得当前所有权代次的 Runner 才能提交状态或接收物化命令。

每个内部命令携带 `workspaceId`、`requestId`、`idempotencyKey`、`operationSequence` 和所有权代次。相同工作区、操作和幂等键重复提交时返回原操作结果。相同键搭配不同参数返回 `CONFLICT`。过期代次或较旧操作序号的结果不能推进状态。

## 验证示例

1. 两位用户同时提交不同的 Yjs 更新，服务端分别返回不同 revision。双方合并后内容一致。
2. 数据库事务失败时，更新返回 `UNAVAILABLE`。客户端以相同 `updateId` 重发，在收到确认前保持未保存。
3. 启动命令超时后以同一幂等键重发。两次请求引用同一个操作，最多保留一个工作区容器。
4. API 已把所有权从第 4 代推进到第 5 代。第 4 代的成功回报不会覆盖第 5 代的状态。

骨架先验证进程存活、依赖故障和跨语言响应字段。上面的业务示例由 M1/M2 的集成测试覆盖。
