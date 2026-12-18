# 产品任务的执行与查询

管理端通过 [Admin 路由](../../src/commands/pmbrain-admin-routes.ts) 读取任务，工作台通过 [Workbench 路由](../../src/product/workbench/routes.ts) 读取历史。两者共用 `ProductTaskRuntime`。增加任务类型时，先确认需要修改哪一层。

| 需求 | 代码入口 | 约束 |
| --- | --- | --- |
| 提交、停止、重试、重启恢复 | [runtime.ts](../../src/product/tasks/runtime.ts) | 运行时拥有执行线程、停止意图和文件会话。提交或结束时通过 `remember` 更新读缓存 |
| 查询历史、文件明细、识图进度 | [run-store.ts](../../src/product/tasks/run-store.ts) | 用队列和任务名限定范围。文件明细按来源和路径去重，识图进度保留来源、页面和原始文件哈希校验 |
| 处理正在执行的任务和迟到的查询结果 | [run-reader.ts](../../src/product/tasks/run-reader.ts) | 每个运行时独立缓存。只读访问运行中的会话，确认结束后通知运行时清理对应会话 |
| 将队列记录转换为列表和详情共用的状态 | [run-presentation.ts](../../src/product/tasks/run-presentation.ts) | 复用进度适配器。合并已保存的关系、Git 结果及较新预算时保留执行快照 |

## 一次刷新如何处理

1. 管理端发现 PGLite 忙时直接读 `cachedRuns()`。恢复数据库期间，列表和单条任务详情也从内存返回。识图分页和直接统计是独立查询。
2. 有任务执行时，列表立即返回实时状态，后台以低优先级刷新。空闲时，同时到达的列表请求共享一次读取，普通任务最多 100 条，识图任务最多 20 条。成功和失败都会释放本轮请求。
3. 查询发起时分配本实例内的顺序号。旧历史返回时保留较晚更新的记录，仍可补齐其他任务。详情返回前再检查停止意图与当前执行状态。费用比较使用预算自己的修订号。
4. 列表缓存仅供展示。决定是否继续导入、跳过文件或完成阶段，仍由执行路径核对持久化状态和回执。

## Worker 复用与事务

[任务运行时](../../src/product/tasks/runtime.ts) 负责线程池、任务租约、资源调度和停止意图。[Worker 入口](../../src/product/tasks/task-worker.ts) 接收命令并运行任务。跨线程消息的类型定义在 [types.ts](../../src/product/tasks/types.ts)。

- [通信通道](../../src/product/tasks/worker-channel.ts) 在同一线程内持续分配请求编号。每轮执行独立持有取消信号、待处理请求、任务归属、当前文件和资源状态。只处理当前轮仍在等待的回复，结束上一轮后，旧代理无法继续发送写入。
- [数据库代理](../../src/product/tasks/worker-engine-proxy.ts) 转发参数和事务作用域。事务回调正常结束时提交，报错时请求回滚。取消时由 [宿主](../../src/product/tasks/engine-host.ts) 停止请求并释放事务。写入前的租约、原件和回执核验仍在宿主内执行。
- [文件队列](../../src/product/tasks/sync-file-queue.ts) 遇到父任务重新排队时，锁定父记录并核对子任务令牌。符合条件的子文件退回待放行状态，沿用续跑的延后时间，父任务重新扫描或交接时即可提前放行。用户主动停止和已失败的父任务沿用原处理路径。
- [队列取消](../../src/core/minions/queue.ts) 在同一事务中依据本轮实际取消的编号过滤父任务。仍需通知的上级沿用原来的回执和唤醒条件。

## 文件导入和向量交接

[导入会话](../../src/product/tasks/import-session.ts) 在处理每个文件前核对大小与磁盘空间。[导入入口](../../src/commands/import.ts) 统一按文件类型分派，处理器将本次读取的原始字节摘要交给会话。普通 Markdown 的原路径和目标解析路径相同时复用解析结果。Office 仍保留提交前的原件复核。

续跑时按绝对路径索引最近一次文件回执。本轮实际处理成功且内容未变，路径、大小、摘要和模型配置也匹配，才计入已复用文件。历史回执不代替页面和切块检查。

[向量交接](../../src/product/tasks/import-vector-handoff.ts) 按文件回执位置续跑，每批最多登记 16 个不同的有效页面。暂停时也从完整回执读取待处理页面，包含正文未变且仍缺向量的文档。[队列存储](../../src/product/tasks/search-optimize-store.ts) 在一个事务内按知识源批量读取页面版本、写入队列并推进文件位置。执行中须持有有效租约，结束后只接收对应轮次和位置的补交。事务内不请求模型。

## 实体识别、回执与关系核对

[批量识别](../../src/core/pmbrain-adapters/entity-capture-batch.ts) 先校验本轮输入和已完成步骤的回执。实体与时间线分开复核，每组最多 16 条。空批次和只复核回执的批次跳过查重目录。出现待写实体时，[候选目录](../../src/core/pmbrain-adapters/entity-identity-decision.ts) 仅查询当前知识源与共享的 default。目录刷新时，数据库仍需检查范围内的实体和别名，向调用方只返回新增、变化和移除的项。单独重建别名也会刷新候选。

[回执核验](../../src/core/pmbrain-adapters/entity-capture-receipts.ts) 按输入顺序生成凭据，复用时在事务内核对原文和来源，按页面 ID 升序锁定目标。没有事实行的目标核对页面修订，有事实行的目标检查对应正文或时间线。目标发生变化时拒绝复用。持久化执行记录中的步骤与凭据不符时停止续跑。

[实体清单验收](../../src/core/pmbrain-adapters/entity-ingest-workflow.ts) 对同一清单统一解析实体和关系端点。指定路径时只查相关路径，按名称引用时保留同名歧义判断。关系写入事务按来源、端点、类型、原文页和出处字段逐条比对，任何一条没有唯一匹配都回滚本次关系写入。写入后的页面链接检查仍需完整目录，用于识别正文里显式指定其他知识源的引用。

## 回归入口

运行 `bun test test/task-run-reader.test.ts test/task-round-presentation.test.ts` 检查并发读取、查询失败后的重试、停止时序和状态展示。涉及数据库读取时，在隔离的 PGLite 和 PostgreSQL 测试库验证 `product-task-runtime.serial.test.ts`、`sync-file-queue.serial.test.ts` 及 `deferred-document-ocr.serial.test.ts` 的受影响用例。

运行 `bun test test/task-worker-channel.test.ts test/import-oversized-file.test.ts` 核对线程复用、迟到回包、资源保护和事务作用域。级联取消的上级通知与文件重新放行使用 `test/sync-file-queue.serial.test.ts` 中的双库用例。

运行 `bun test test/import-vector-handoff.test.ts` 检查稀疏回执和分批位置。双库验证另覆盖 `test/runtime-performance.serial.test.ts` 的调用次数、租约与修订检查，以及 `test/background-vectorization.serial.test.ts` 的混合导入和重启交接。

在两个隔离库分别运行 `test/entity-identity-batch.serial.test.ts`、`test/entity-ingest-workflow.serial.test.ts`、`test/entity-capture-incremental.serial.test.ts`、`test/entity-capture-manifest.serial.test.ts` 和 `test/entity-ingest-completion.serial.test.ts`，验证别名重建、丢锁恢复、回执变更、关系回滚与重放。产品任务重复维护另由 `test/entity-capture-task-window.serial.test.ts` 使用模拟模型接口验证。
