# PMBrain 与原版 GBrain 的检索和 Dream 功能对比

## 1.6.77 纪要格式与误替代回归

同一组项目字段分别写成逐句声明、逗号并列、分号并列和逐行记录，轮换字段顺序后核对结果。独立问句不影响前面已结束的陈述。空行后需要重新写明项目名。含未知限定语的并列组整体跳过，避免把待确认的变更当成定案。撤回、作废等限制仍按整条预览处理。

双库用例在同一份纪要中混用并列字段、换行和独立问题，核对负责人、验收日期、状态和方案的冲突与替代关系。预算证据按压平空行前的预览长度判断是否截断。保留 160 字符限制，未增加全文检索或模型推理。

## 1.6.76 跨文档项目变更核对

PMBrain 在已有的项目引用结果中核对不同资料的说法。上下文和知识助手共用判定规则，本轮未引入新的上游服务。

| 场景 | 判定与验收 |
|---|---|
| 不同里程碑和职责 | 同一项目按字段分组。上线与验收分别核对，技术负责人与项目负责人分别核对。 |
| 时间精度 | 带年份的日期可附 24 小时制时分。同日只写日期与写明钟点可以共存，两个明确且不同的钟点提示冲突。 |
| 状态、方案和执行决策 | 归一化已知同义表述。不同方案或同类行动的相反决定提示核查。 |
| 明确替代 | 两份资料都要有可信日期，后一天或更晚的资料明确写出从旧值改为新值，且旧值匹配，才标注旧记录已替代。同日或只有更新时间时保留分歧。 |
| 撤下变更文件 | 每次按当前可见证据重算，原始记录不变。双库测试验证两处入口能恢复冲突提示。 |

核对范围限于最多 8 条可见引用，每条预览最多 160 字符。规则识别以项目名或已匹配简称起头的明确中文表述。相对日期、复杂复句、截断内容和范围之外的证据可能漏检。未标注冲突不能证明所有资料一致。测试验证了提供给模型的证据，最终回答准确率仍需真实模型评测。

## 1.6.75 未建链资料、项目简称和预算分歧

本轮沿用 1.6.74 的项目引用入口。PMBrain 额外按同库登记的简称复查近期未建链资料，在上下文和知识助手引用里提示预算分歧。没有引入新的上游服务。

| 追问 | 处理与验收 |
|---|---|
| 星图的预算是多少 | 用星图和星图项目提问，找到星图数字化项目。同一简称被两个有效页面登记时，不依赖它判断归属。仅登记别名的常见词仍可能误匹配，引用供核查。 |
| 合同确认 85 万元，批复为 850000 元，讨论稿建议 90 万元 | 两份确认金额相等。讨论稿保留建议原话，不计入确认金额冲突。 |
| 再加入一份正式批准 86 万元的纪要 | 提示同一项目存在预算金额冲突，核查原件、适用范围及替代关系。不会自行改变项目正文或历史事实。 |

每次查询在同库最近 48 个未删除页面中补查未建链资料的前 4000 个字符。与项目已有关联的页面只走原有权限检查，私有关系不能借补查返回。每项目最多查看 24 个较新的关联候选和 8 个唯一别名。两路按日期合并后每项目最多取 12 个候选，整次最多返回 8 份预览，受知识助手令牌预算进一步限制。候选窗口之外的资料、仅出现别名的长文末尾和无法分词的简称仍可能漏检。该读取不建链，不调用模型或向量接口。

金额只对预览中的明确中文预算句作保守判断。单位为元、万元或亿元，币种及范围有疑问时应查原件。标签只反映所见片段中的表述，不能判定合同法律效力。历史版本替代、跨段撤销、不同年度和分项、工期或其他属性的冲突仍需分别核实。

### 复验

- 隔离回归用例位于 `test/context-continuity.serial.test.ts` 和 `test/project-budget.test.ts`。普通测试不发模型请求。
- 真实模型评测为显式选项。在已配置供应商凭据的环境中，将 `PMBRAIN_CONTEXT_EVAL_MODEL` 设为项目支持的 `provider:model`，运行 `bun test test/context-continuity.serial.test.ts -t '唯一简称'`。该用例将两组隔离合成资料送入项目模型网关，可能产生费用。第一组要求仅返回 `850000`，第二组仅返回 `CONFLICT`，不允许自动切换模型。该烟雾测试只覆盖两道题，未覆盖真实资料或完整桌面交互。

## 1.6.74 项目页之后的关联资料

对照 [GBrain 0.60.894.0 的 newer-mentions](https://github.com/garrytan/gbrain/blob/7e65f4d1143d9a69b7c2273616bcb42ebb7f6e05/src/core/mentions/newer-mentions.ts)。本轮补上上一版第一项中的项目引用。外部助手通过 `context_pack` 的 `newer_mentions` 和文本获取，内置知识助手在有会话的知识库问答中沿用原有引用和令牌预算。将 `mentions.newer_on_cards` 设为 `false` 可以关闭补充检索。

| 问题 | 当前处理 |
|---|---|
| 项目页写着 100 万，纪要写 80 万，补充协议写 85 万，后续讨论建议 90 万 | 同时展示较新的原文片段、日期和来源，保留“尚未批准”等表述。按日期排序只表示先后，是否生效仍需核对原件。 |
| 私有资料或同名项目会不会混进来 | 只对当前 Source 中识别出的项目查同库反向链接，同时检查项目、来源与链接原件的可读性。剔除软删除、隔离、私有、Dream 生成和记忆归档等页面。 |
| 长文和大量链接如何处理 | 一次查询每个项目最近 6 份候选，按资料生效日期排序，缺少时使用更新时间。普通长文定位首次出现的项目全名，只取附近 640 字。带有 gbrain 标记的文档只处理前 4000 字并在事实或观点区之前停止。整次最多 8 份，每份预览不超过 160 个 UTF-16 单元。 |

已知边界包括尚未建链、仅使用别名、变更远离首次出现位置、跨库引用和排在候选上限之外的资料。系统不自动改写项目结论，不把更新时间视作签署日。测试检验引用与可见范围，未测真实模型是否会正确判定冲突。

## 1.6.73 项目改期后，下一次提问能否得到新答案

2026-12-29 对照 [GBrain 0.60.894.0 源码](https://github.com/garrytan/gbrain/tree/7e65f4d1143d9a69b7c2273616bcb42ebb7f6e05)。范围为会话恢复、事实出处和增量投递。上游依据为源码和测试定义，未对两套产品运行同题模型评测。

| 用户场景 | GBrain 依据 | PMBrain 1.6.73 结果与边界 |
|---|---|---|
| 昨天约定周五，今天改到周一。下次提问时要知道依据 | [事实追溯测试](https://github.com/garrytan/gbrain/blob/7e65f4d1143d9a69b7c2273616bcb42ebb7f6e05/test/context-pack-fact-traceability.test.ts) | 已有事实替换和历史查询。现在 context_pack、delta 和 recall 可按同一个 fact_id 核对事实，并返回脱敏的 provenance。来源标签可能只是录入渠道，不能当作原文引文。 |
| 大量资料一起更新，助手能否读到最后一条 | [双游标](https://github.com/garrytan/gbrain/blob/7e65f4d1143d9a69b7c2273616bcb42ebb7f6e05/src/core/context/delta-cursor.ts) | 页面和事实各有独立进度，现已保留微秒精度。会话按 Source 和客户端隔离。未引入上游无状态游标或迟提交保护。 |
| 上下文压缩后还能否接着处理同一项目 | [会话状态](https://github.com/garrytan/gbrain/blob/7e65f4d1143d9a69b7c2273616bcb42ebb7f6e05/src/core/context/session-state.ts) | 在已有的最多 20 条链接里核验当前标题和权限，再按主题筛选，文本最多列出 10 条。无效链接不占名额。 |

### 后续优先级与验收条件

1. 先查项目页之后的新证据。上游有[较新提及测试](https://github.com/garrytan/gbrain/blob/7e65f4d1143d9a69b7c2273616bcb42ebb7f6e05/test/context-pack-newer-mentions.test.ts)。PMBrain 当前会话入口仍可能遗漏只写进新纪要、尚未提炼成事实的改期。验收时保留旧项目页，随后导入更正纪要，首次追问应给出两者日期和可访问出处。仅被提及不能自动推翻原决定。同步验证私有、跨库、转载与撤回。
2. 让用户从回答定位到原文。用事实编号回查源页和证据位置，核对权限与版本后展示引文。没有可核对原文时只展示实际渠道。用已经改名、删除及换库的来源验收。
3. 再评估会前简报。上游[主动简报](https://github.com/garrytan/gbrain/blob/7e65f4d1143d9a69b7c2273616bcb42ebb7f6e05/src/core/context/proactive-brief.ts)默认关闭。先用同名客户、取消会议和跨项目承诺验证，要求每条都有日期与证据，无可靠信息时不打扰用户。

定向验收见 `test/context-continuity.serial.test.ts` 和 `test/ambient-memory-journey.serial.test.ts`。覆盖接口返回与模拟写入，不代表已验证 Windows 界面、真实模型回答质量或通过全部发布门。

## 1.6.26 对话记忆质量与有效性

2026-11-30 对照本地 GBrain 0.60.332.0，提交 `104983fe2`。上游建议 `salient`，也支持会保留更多低价值事实的 `all`。上游分别处理显式记忆、后台抽取与召回，整理按实体聚合有效事实。仅凭源码可确定其设计和边界，无法确定它在同一批中文对话里会产出多少低价值记录。

PMBrain 沿用 Facts、撤回、明确替换、有效期和 Source 约束。内置知识助手、外部 Hook 和采用新合同的 MCP 客户端使用同一对话筛选及写入规则。事实页和自动召回从原记录计算日常结果，旧事实仍可查阅。Dream 在选取和分页前排除明显旧噪声及有期限的自动对话记忆。没有新增数据库迁移，也没有批量处理已有知识库。

2026-12-01 复查补齐同一事项从计划到完成、并发与补录顺序、同源项目区分和增量上下文的有效性。临时事项、明显旧噪声及私有资料不经外部增量返回。保留旧 Hook 队列格式的读取兼容，以实际发言时间识别新版回合和重复回执。真实 HTTP MCP 与双库证据见 Bug 修复台账。

## 1.5.57 深度整理重复资料、失败与模式水位

按用户确认修复现有产品深度整理。实体识别复用快速维护的四类实体合同和同 Source 分块凭据；长期知识对完全相同正文复用已有提炼结果，逐份保存来源关联，内容变化后重新处理。备份目录不按名称直接排除，保留系统内部和自动生成目录的原有排除。资料变化后只把仍有有效来源的知识点用于概念综合。

参考 GBrain 的失败界限和已完成证据水位：证据或模型输出固定失败三次后保留待处理状态；临时服务错误不计入上限，手动继续或资料、模型变化后可重试。模式仅在成功完成后记录证据水位，未变化时跳过；概念综合失败或预算不足不覆盖已有内容。保留 PMBrain Source 隔离、原文引用校验、人工内容和现有任务恢复。

边界：固定 GBrain 来源基线、CLI 原有阶段选择与 Schema 138 不变；未完整移植上游页面状态表、canonical 文件发布或模式最小间隔。PGLite 和 PostgreSQL 的隔离回归与模拟模型产品任务通过，未在正式知识库运行维护，也未验证大库耗时、真实模型、远端 CI 和安装包。

## 1.5.37 薄页补充、关系矛盾、固定问题、长文和事实栏

2026-10-25 对照本地 GBrain 0.60.332.0。只补 Dream 这五项。观点生成保持关闭。不称为全盘对齐，成熟度不晋级稳定。

| 能力 | PMBrain 1.5.37 |
|---|---|
| 薄页补充 | 沿用 enrich_thin。第一次 AI 深度整理把未设置的开关记为开启，类型为人、公司、项目。命令行在空值时保持关闭。设置里关闭后，深度整理和命令行都关闭。 |
| 关系矛盾 | 只对已有链接提出保留哪一边，写入提案表。不改链接、页面和时间线。要求直接改库时也只记提案。 |
| 固定问题 | 刷新配置或手工留下的问题。没有问题就跳过，不自动造问题。 |
| 长文提取 | 页面前言记下已读位置。同一字数上限只提取当前未读一段；上限提高或正文变化才继续。旧的抽完标记保持跳过。 |
| 事实栏和页面标记 | 默认开启。合并同一节里重复的事实栏或看法栏，补上没闭合且后面没有正文的栏，去掉对不上的 slug。不改原始资料文件。快速维护和深度整理都会做。 |

未移植：认证模型直接改关系、按日期关闭关系、link_relationships、git 修复通道、模型改写围栏、宿主与同步占用、SkillOpt、未索引文件、chronicle 阶段、facts_drain。会议预设不变。指定来源的新鲜度阶段不含这五项。验收见统一 1.5.37 台账。Postgres 未跑。设置页未点击。

## 1.5.29 共享记忆、长期记忆与常驻背景

2026-10-24 对照本地 GBrain 0.60.332.0 / 104983fe2。存储不改成另一套库：长期事实仍是 facts 中没有到期时间的行；对话全文仍在工作台会话；助手自动记忆仍先写入数据库，再生成 conversations/pmbrain 页。

| 用户链路 | PMBrain 1.5.29 |
|---|---|
| 同一套规则 | 外部 remember 和知识助手提炼共用撤回、`replaces` 纠正和精确去重。同一句返回原来的编号。 |
| 忘掉 | 原句、只改标点或大小写的句子不能再记住。没指定对象时，换任何对象也不行。指定对象时只拦住该对象。数据库触发器会把直接插入的同文标成失效。 |
| 纠正 | `remember.replaces` 替换指定编号。编号不存在、对象不一致或目标已忘掉会拒绝。替换不是永久忘掉，旧说法以后仍可重新记住。 |
| 投递 | 会话开始和压缩后的 context_pack 带上记忆。知识助手每次回答带上常驻背景。常驻背景默认关闭。 |
| 常驻背景 | 只读 `always_load` 知识页的正文，不读时间线。桌面系统设置可开关，并按路径设为常驻或取消。超出字数的页整页留出。远程会话不读私密页。 |
| 升级 | Schema 136 增加 fact_withdrawals。历史忘掉按整个来源回填；新的忘掉按对象。正常替换不进入撤回账本。与已忘掉句子同文的有效事实会被标成失效。 |

未移植：写回执与重放、信念账本、decide-review、分段围栏改写、整段 turn-context。没有 `pmbrain core` 命令。不称为全盘能力对齐，成熟度不晋级稳定。验收见统一 1.5.29 台账。Postgres 未跑。

## 1.5.27 知识助手与外部 AI 长期记忆接线

2026-10-24 只读对照本地 GBrain 0.60.332.0 / 104983fe2。PMBrain 仍复用已有 Facts、remember/recall/forget、writeback-gate、context_pack 与原生对话任务；未整体升级固定 GBrain 来源基线，也未移入新的底层架构。

| 用户链路 | PMBrain 当前范围 |
|---|---|
| 开启长期记忆 | 桌面选择即保存，内置知识助手不需要外部 MCP；外部已连接客户端在重连时取得新合同 |
| 每轮保存 | 只处理用户原文中的合适事实；寒暄、引用、纯问题与纯操作指令提前过滤；助手输出、工具结果不作为用户事实 |
| 下次使用 | Source 内按需召回，保留事实和原始对话出处；更正、遗忘与 TTL 有效性继续复用已有规则 |
| 失败与重启 | 原有持久记忆任务保留回合身份和已完成成果；保存模式不再重启 Sidecar；失败可在任务中心继续 |
| 外部 Codex / Claude | 现有托管指令与 Codex SessionEnd / Claude Stop 接入仍保留；不是依赖外部客户端才能使用内置记忆 |
| 最新上游差异 | 尚未整体移植 turn-context、core-memory、完整 entity-card/delta cursor 及新版多通道采集闭包，不称为全盘能力对齐 |

网络模式沿用固定私有 IPv4 网关、本机 Sidecar、独立凭证和同一工具权限校验；设置自动应用并保留共享确认。仅使用隔离库和合成事实验收，不自动重写用户知识或客户端文件。具体证据与未验收项见统一 1.5.27 台账。

维护日期：2026-10-21

## 1.5.10 整理总预算与模型计价

复用现有 Gateway、BudgetTracker、Minion 及原任务元数据，增加 PMBrain 产品整轮人民币预算；不改变 CLI 的默认预算作用域与 Dream 阶段顺序。独立同步 Worker 通过原任务预留/结算，嵌套阶段预算继续生效。模型卡人民币价、美元折算和明确模型单价接入同一计价路径；未知价拒绝付费请求，未知用量保留预留额，缓存读取按已知单价核算。MiMo 同步读取官方公开价格，不把任意模型套用平台通用价。没有移植新的上游子系统，成熟度不晋级；验收范围见统一台账。

## 1.5.8 既有待提炼资料兼容修复

产品深度整理启用后处理尚未提炼的有效资料，保留原生批次、预算与成功凭据；不再以开关启用时间过滤已入库资料，也不让同轮同步的新页掩盖旧待处理页。原文证据核验独立保留，私有、生成备份与自动记忆排除不变。旧时间配置保留作兼容记录，Core 显式范围和 CLI 默认不变。此规则替代下面 1.5.6 的“首次启用只处理之后新增/修改”产品策略。

正式任务 11202 的旧时间门槛已确认导致全部输入被过滤；只读调查未启动正式库整理。隔离双引擎与真实 MiMo 五份旧资料产出、无变化复用、单页修订及来源/分块证据见统一 1.5.8 台账，不据此保证正式大库一次完成或提升整套 Dream 成熟度。

## 1.5.6 深度整理的批准适配范围

快速维护沿用同步、关系、增量实体整理及搜索索引；深度整理继续沿用原生阶段顺序，在用户启用知识提炼后为 gbrain-base-v2 选择兼容知识包，开放 extract_atoms 与 synthesize_concepts。自定义包仍按显式阶段声明执行，不把父包阶段隐式合并。补齐固定上游的 schema-pack/merge 模块后，子包保留基础类型、别名和规则。原生对话综合可显式读取 Source 内数据库 conversation 页，排除私有、生成物和备份，原文不改；不是把所有笔记伪装成会话。

原子提炼与实体识别使用独立凭据。原子每份最多 3 条，产品模式校验可定位原文引用，中文段落排版空白不算事实改写；资料中途变化或事务写入失败时不记完成。概念继续按原生计数门槛，T1/T2 用模型综合，T3 确定性归组，分别显示计数。证据未变则复用，模型/预算失败保留待综合状态，原有人工内容和时间线保留。来源内容修订后的旧原子保留历史，不再用作当前概念证据。首次启用只处理之后新增/修改的输入与受影响概念，不隐式回填旧库。

产品默认沿用普通模型，关闭该选择可继续用原有阶段高级配置。阶段预算与对话判读等待上限可设置；没有把维护间隔写成五分钟或二十分钟。每日自动整理可选快速或深度，快速仍为旧默认且覆盖同步来源，深度使用主知识库；观点生成、观点评判、校准保持关闭。缺输入、包未启用、证据不足及剩余工作分别反馈，阶段失败不要求重启整个服务。

边界：本轮未移植上游完整 canonical 文件发布、退休与磁盘接管系统。原子和概念沿用已有数据库知识页、分块、来源关系及搜索；原生对话和模式保留 Markdown 双写。真实模型小样本已经验证 5 份资料 → 15 原子、3 个 AI 概念、不变输入复用、单页追加；这不代表正式大库时长保证。全部验收、首次失败及版本资源以统一 1.5.6 台账为准，准确 SHA CI 和安装包由用户最终验收。

## 1.5.5 自动增量 LLM Wiki 产品接线

用户补充并批准的当前目标是新资料自动建立对象与关联。原版 Dream 的 DEFAULT_PHASES 仍无 capture_entities；PMBrain 复用已有 ingest/filing/quality、工具验收、Minion 与关系对账，在导入原任务、快速/深度维护中仅领取新增或变化资料。同步后再领取，避免本轮新文件遗漏；原文与增量请求同事务持久化，重启不会丢失。直接 CLI/MCP 导入的新版有界请求由既有任务服务续接，旧自动任务继续暂停，正式历史库不自动回填。

普通模型未配置或自动实体开关关闭时仍保存原文，并显示未整理原因；重开后由维护继续。设置中的单次执行上限及原费用上限真实作用于新任务，重试保留原 ID 和有效成果。有错误/剩余工作的 warn 重新执行。观点阶段保持关闭，不改变上游阶段适用条件。真实 MiMo 的隔离人物/公司/项目建档、追加事实、来源回链和不变输入零新模型任务已验证；未覆盖正式长资料集、严格关系类型语义和安装包。

## 1.5.4 历史收敛方案（由 1.5.5 当前方案替代）

原版固定基线的 Dream 阶段表没有 `capture_entities`。PMBrain 已将该额外阶段撤出 `DEFAULT_PHASES`、快速维护和导入后的自动派生流程，运行器启动及任务完成也不再自动补建实体任务。既有确定性抽取、提及匹配、NER、关系对账及索引继续沿用各自规则。默认流程不保证为每份材料建立全部人物或项目页。

显式指定 `capture_entities` 的兼容入口仍在，属于 PMBrain 适配，不称为原版 Dream 阶段。升级时旧独立自动实体任务暂停；继续旧默认维护时，将实体阶段、窗口和含该阶段的报告保存在原任务 `retiredCapture` 检查点，已完成的常规阶段继续复用。旧请求、已保存实体和失败历史不删除。

时间设置使用既有产品任务 `timeoutMs` / Minion 超时机制：新增持久键 `dream.task_timeout_ms`，缺省沿用原产品六小时单次执行上限；手动、自动快速维护共用设置，单任务显式值优先，继续旧任务不重置。它不是 GBrain 新增内核协议，也不是五分钟/二十分钟周期。未更改原生各阶段与模型请求已有预算。排队、资料批次等待及手动继续不累计扣减；没有新增跨批次总墙钟或逐请求剩余预算协议。

## 1.4.94 中文问句召回复核

按固定 GBrain `5b5891069413` 检查现有检索入口，本轮修复 PMBrain 中文适配：常见项目问句在原有最多 4 个词法变体中保留主体；复用 `hybridSearch`、双引擎、现有 Source 及可见性过滤。补齐混合入口的类型与排除项传递、PGLite 中文过滤，以及 Postgres 关键词发生时间筛选和中文分块 tokenizer 一致性，缓存 epoch 递增至 14。未引入新上游子系统或 Schema。

同一未配置向量的合成 100 问从 0/100 到 100/100；双引擎另测不同名称、干扰、同名来源、无此项目和筛选条件。该结果范围见 `eval/pmbrain-zh-project/README.md`，真实语义、模型回答与引用质量仍未验收；上游能力成熟度保持原状态。

## 当前关系专项：1.4.42

本轮按用户批准移植 GBrain `0.60.102.0` / `5b5891069413b28b2fe3a50675116d67d5a1e145` 的关系子系统。来源见 `.upstream/gbrain-subsystems.json` 与《上游能力来源台账》；下文旧版本是历史对照，不代表全项目已升级到本次关系基线。

| 链路 | 当前实现与边界 |
|---|---|
| 普通正文提及 | 原版 Pack-aware 策略与匹配器；concept/project 默认不参与，中文停用词在适配层 |
| 别名 | 原版 subject/declared 派生、长度/通用词/首词歧义/大小写过滤；显式 frontmatter 别名独立保留 |
| 增量补连 | 原版词表、页面修订状态和 generation；不变的第二轮 0 页，新增实体按上游候选匹配补扫 |
| 页面并发 | 原版 UUID 修订、Source incarnation、可恢复元数据迁移；旧知识正文不回改 |
| 显式链接 | 原版 Source-local 名称索引与派生关系对账，PMBrain 当前 Source → default；显式 Source 限定保留 |
| 后建目标 | wanted_links 保存未解析引用，目标出现后抽取来源页 |
| 导入识别实体 | 1.5.5 按用户批准接线原版 ingest 合同；同一导入/维护任务仅处理新增变化资料，保留来源和有效凭据；不是原版 Dream 新阶段 |
| 老库升级 | PMBrain 独立版本键和迁移台账，旧 131/132/133 对照上游 150/206/214；先修复写放大，再按 100 页补修订，取消或进程退出后继续 |
| 中文检索写入成本 | 移除页面正文三字索引，保留标题、Slug、分块；全文仅内容相关列且值变化时计算，正文兜底每页一次，按页选择候选避免长文分块挤占 |
| 尚未移植 | managed canonical filesystem、完整写能力授权、时态关系有效区间、GBrain ingest Agent 替换、实体卡和待建页新 UI；覆盖报告辅助模块尚未产品接线 |

本轮完成隔离双引擎与模拟提供商验收，并在两份 3142 页真实备份副本上验证完整升级、中断/重启、13 张原有表的数据完整性和关系生命周期。六组中文查询读性能改善，但部分前 20 条重排，未做完整语义题集评测。历史页面支持 PGLite 只读分类报告，不自动改类型；真实库 44% 误关联和原第 770 页那次任务不作为已验证修复。准确 SHA CI、真实提供商和正式安装包尚未验收，成熟度保持 Beta。全项目对齐仍要逐子系统完成；旧全项目基线只作历史追溯，当前来源以 37 项映射清单为准。page-state-engine 与 derived-link-reconciliation 测试为现有接口子集，未移入 managed canonical filesystem、出勤证据门或时态边区间。

---

PMBrain 基线：Core **1.3.67**（本分支产品栈至 PR11 / 1.3.66，本文档 PR 递增至 1.3.67）。第 2–10 节仍是 2026-08-31 对 GBrain 0.47.7.0 的 RAG/Dream 复核，未整篇重写。

GBrain 吸收基线：`0.48.5.0`（本地树 `D:\cursor-claude\gbrain`）。历史 RAG/Dream 对照仍以当时 `master` commit `aa820c7f9934f3c23fbf67ff9f3ecd03831cf30f`、VERSION `0.47.7.0` 为准。`0.47.6.0 → 0.47.7.0` 仅变更测试基础设施、CI、基准与测试文件，没有新增 Core/Dream 运行行为。

**2026-09-19 产品决定：** Chronicle / `event_page_id` / `facts.dimension` / Connectors / Open Loops / Ontology / 实体身份 / Advisor chronicle / Memorable / BrainBench **已吸收，不再暂缓**。SkillOpt 与全局 basename Wikilink **明确不移植**。本分支实际代码见第 11 节，勿把 sibling PR 的文件算进本树。

> 两个项目采用不同版本规则，版本号不能直接比较大小。本对比以实际代码、阶段顺序、配置解析和测试入口为准，不以版本号推断能力。

## 1. 结论

PMBrain 不是重新实现了一套 RAG 和 Dream：

- RAG 的混合召回、搜索模式、排序增强、图谱召回、缓存、遥测和评测底座主要沿用 GBrain。
- Dream 的阶段顺序、锁、Source 作用域、知识抽取、概念合成、观点与校准等主流程主要沿用 GBrain。
- PMBrain 的新增集中在中文与项目管理检索、普通模型统一兜底、无默认 Embedding 安全契约、桌面与 Admin 产品化、Source 安全实体解析、知识关系回填、孤儿治理和面向真实用户的质量评分。
- PMBrain 仍有尚未同步的上游更新，不能把这些差异误称为产品创新。查询向量共享 deadline 已确认原本就存在，最新 Query cache 隔离与 Retrieval Reflex 已按当前产品能力对齐。Chronicle / 连接器 / 待我处理 / 本体 / 实体身份 / Advisor 年表采集已吸收。SkillOpt 与全局 basename Wikilink 仍不移植。Memorable 与 BrainBench 已作产品吸收，但代码在 sibling 分支，本树未合入。

后续维护原则仍是：

1. GBrain 负责核心知识运行时骨架。
2. PMBrain 优先移植不冲突的底层修复。
3. 中文、国产模型、Windows 桌面、Admin、Office 和项目管理交互留在 PMBrain 产品层。
4. 与 Source 安全规则、老用户数据兼容相冲突的上游能力不得直接覆盖。

## 2. RAG：沿用原版 GBrain 的能力

| 能力 | 来源判断 | PMBrain 当前状态 | 主要代码 |
|---|---|---|---|
| Vector、FTS、trigram 多路召回 | 沿用 GBrain | 保留，并继续作为混合检索候选集 | `src/core/search/hybrid.ts`、`vector.ts`、`keyword.ts` |
| RRF 融合、去重和结果预算 | 沿用 GBrain | 保留 | `hybrid.ts`、`dedup.ts`、`token-budget.ts` |
| conservative / balanced / tokenmax | 沿用 GBrain | 保留三种搜索模式及 per-call → config → bundle → balanced 解析链 | `src/core/search/mode.ts` |
| 多查询扩展 | 沿用 GBrain | 保留；tokenmax 默认启用，普通模式按配置使用 | `src/core/search/expansion.ts` |
| Query cache 与旋钮哈希 | 沿用 GBrain 后适配 | 已对齐文本守卫、请求姿态哈希、动态过滤绕过与 mode 返回量；PMBrain 额外隔离中文推断日期、精确 slug 排除和代码过滤 | `query-cache.ts`、`mode.ts`、`hybrid.ts` |
| 意图权重、时间、情绪、Source boost | 沿用 GBrain | 保留，并增加中文意图词 | `query-intent.ts`、`intent-weights.ts`、`source-boost.ts` |
| 标题短语、精确匹配与别名加权 | 沿用后适配 | 保留上游标题/别名逻辑；PMBrain 额外强化中文精确 slug 尾名 | `title-match.ts`、`alias-normalize.ts`、`intent-weights.ts` |
| Graph signals | 沿用 GBrain | balanced/tokenmax 保留图谱邻接、跨 Source hub 和会话多样性信号 | `graph-signals.ts` |
| Relational recall | 沿用 GBrain | 关系问题可从实体进入 typed-edge 图谱，多跳深度上限为 3 | `relational-intent.ts`、`relational-recall.ts` |
| Contextual retrieval | 沿用 GBrain | balanced 使用标题上下文，tokenmax 可使用分块概要 | `contextual-retrieval-resolver.ts`、`contextual-retrieval-service.ts` |
| 专用 Reranker 与 autocut | 沿用后调整默认值 | 能力保留；PMBrain 的 balanced 默认关闭，tokenmax 或高级配置可显式启用 | `rerank.ts`、`autocut.ts`、`mode.ts` |
| Adaptive return | 沿用 GBrain | 保留按结果质量调整返回量 | `return-policy.ts` |
| Cross-modal 搜索 | 沿用 GBrain | 保留文本、图片和双路 RRF | `by-image.ts`、`image-loader.ts`、`embedding-column.ts` |
| Explain、evidence、telemetry | 沿用后增强 | 保留上游得分归因；PMBrain 增加 vector/reranker 实际执行状态 | `explain-formatter.ts`、`evidence.ts`、`telemetry.ts` |
| qrels、eval gate、LongMemEval | 沿用后增强 | 保留上游评测入口，并扩展真实用户题集和评分字段 | `src/core/bench/`、`src/commands/eval-*` |

## 3. RAG：PMBrain 自己新增或产品化的能力

| 能力 | PMBrain 新增内容 | 原因 |
|---|---|---|
| 中文查询规范化 | 新增 `query-normalize-zh.ts`，处理 NFKC、中文相对时间、项目词同义表达和最多 4 个词法变体 | 原版主要面向英文个人知识场景 |
| 中文意图识别 | 为 temporal、event、entity、canonical、recency、salience 增加中文规则 | 让“近期进展”“谁负责”“现在怎么样”等进入正确排序路径 |
| 中文精确名称保护 | 完整 slug、slug 尾名或标题精确命中至少获得 1.25 倍加权 | 导入页标题可能泛化，但用户记得原文件名或中文名称 |
| 普通模型统一兜底 | `models.default` / `chat_model` 成为普通模型；高级模型失败后回退普通模型 | 发布版不能要求所有用户持有 Anthropic、OpenAI 或专用模型密钥 |
| balanced 无专用 Reranker 依赖 | balanced 默认关闭 Reranker 和依赖其分数的 autocut | DeepSeek 等普通模型加本地向量即可运行 |
| 检索链路状态回显 | `--explain` 标明 vector 与 reranker 是 applied、disabled 还是 failed | 禁止静默降级被误认为模型质量问题 |
| Source 作用域真实题集 | qrels 每题可指定 Source，相关页按 `source_id + slug` 判断 | 防止多知识源同名页被算作正确命中 |
| 完整排序指标 | 在上游 Recall/Top1 基础上增加 MRR、Precision、nDCG、逐题返回页和页面级去重 | 同一页多个 chunk 不能重复增加 Recall |
| 公开与私有双层评测 | 公开固定题集用于 CI；私人真实问题存放在忽略目录 | 同时约束所有用户的公共质量和个人真实措辞 |
| 中文质量规范与模型评分 | 固定预计回答、答案条件、引用准确率、Source 隔离和模型 A/B 规则 | 模型推荐必须来自同题集实测，而不是主观印象 |
| 无默认 Embedding | 新安装、普通模型 API Key 和 Dream 模型都不会自动选择向量供应商；必须显式配置模型和维度 | 防止未授权的云端调用、混合向量空间和错误模型标签 |
| 向量 provenance 一致性 | 只有非空向量才记录实际 `provider:model`；无向量分块为 `NULL`，no-embed 重写保留原向量标签 | 修复 Ollama 向量被错误标成 ZeroEntropy 的统计和冲突更新问题 |
| Keyword-only 明确降级 | 未配置 Embedding 时 vector 状态为 unavailable，关键词、标题和关系检索仍可工作 | 所有用户都能理解实际执行链路，不把未启用误认为模型效果差 |

## 4. Dream：沿用原版 GBrain 的能力

### GBrain 0.47.6.0 全阶段复核结论

本轮逐阶段检查 `synthesize → extract → extract_facts → extract_atoms → patterns → synthesize_concepts → takes → calibration → drift → enrich_thin → embed → orphans...`。原有主流程完整，确认并处理的 P0 只有三组：

| P0 真实行为差异 | 对齐结果 | 用户影响 |
|---|---|---|
| `extract_facts` 非原子替换及 fence 异常处理 | 删除旧 fence 事实与插入新事实进入同一事务；解析异常、代码块伪 fence、timeline sentinel 以下 fence 均保留旧事实；`cli:` 与过期审计事实不被重抽覆盖 | 模型输出或数据库写入失败时，不会先删掉历史事实；手工与审计证据保留 |
| `patterns` / `synthesize_concepts` Source 不完整 | 候选读取、产物页面、receipt、rollup 和证据关系统一使用当前 Source；原始证据仍保留自身 Source | 多知识源同名页和证据不再串库 |
| Dream 中止、deadline 与私有队列所有权 | 父任务 signal/deadline 贯穿模型请求、循环和子任务；私有队列增加 owner/token/lease，阶段结束只清自己的队列，启动时只回收可证明失主的旧队列 | 用户停止深度整理后正在运行的上游请求会终止；超时任务不再后台续跑，也不会误取消其他 Dream |

除以上 P0 外，没有发现需要重新实现 Dream 主流程的新增阶段。后续只对新的真实差异做小范围移植。

PMBrain 的 `ALL_PHASES` 与 GBrain 主序列基本一致。除 GBrain 的 `skillopt` 未进入 PMBrain 外，核心顺序仍是：

```text
lint → backlinks → sync → synthesize → extract → extract_facts
→ extract_atoms → resolve_symbol_edges → patterns → synthesize_concepts
→ recompute_emotional_weight → consolidate
→ propose_takes → grade_takes → calibration_profile → drift
→ conversation_facts_backfill → enrich_thin
→ embed → orphans → schema-suggest → purge
```

| 能力 | 来源判断 | PMBrain 当前状态 |
|---|---|---|
| 单一有序 Dream cycle | 沿用 GBrain | 继续以 `ALL_PHASES` 作为唯一执行顺序，未另建平行流水线 |
| Cycle lock、刷新、超时与 dry-run | 沿用 GBrain | 保留，写阶段统一进入锁保护 |
| Phase scope | 沿用 GBrain | 保留 source / global / mixed 分类 |
| Transcript synthesize | 沿用后适配 | 保留会话转知识页的核心逻辑，增加 PMBrain 路径与模型适配 |
| Synthesize verdict | 沿用后对齐 | 已升级为评分、内容类型、候选分段、实体、模型和 triage 版本；旧布尔缓存会重判，截断、拒答和格式错误不会永久缓存 |
| Link、timeline 与 facts 抽取 | 沿用后适配 | 保留上游抽取骨架；历史 stale 回填统一重扫 WikiLink、Markdown、frontmatter 与实体引用，并继续执行 PMBrain Source 解析规则 |
| CJK 人名和中文关系类型 | 最新上游能力移植 | 已支持中日韩名称及中文 founded / works_at / advises 等关系语义 |
| 正文日期推断 | 最新上游能力移植 | `--infer-dates` 只使用可信正文、frontmatter 或文件名日期，不用 `updated_at` 代替事件日期 |
| Atom 与 concept | 沿用后增强 | 保留原子抽取和概念合成；PMBrain 增加结构化证据关系 |
| Patterns | 沿用后增强 | 保留跨会话模式发现；PMBrain 增加反向证据写入 |
| Consolidate / takes / grade / calibration | 沿用 GBrain | 保留事实合并、候选观点、评价和校准画像 |
| Drift 与 enrich_thin | 沿用 GBrain | 保留且默认受配置门控制 |
| Conversation facts backfill | 沿用 GBrain | 保留，支持 conversation、meeting、slack、email |
| Embed、orphans、schema-suggest、purge | 沿用后适配 | 保留后段顺序；Dream embed 已将任务中止信号传入 provider 请求并关闭后台人类摘要输出，PMBrain 继续保留无向量配置时跳过、真实失败计数、孤儿分母和产品回显 |
| 全阶段中止与 deadline | 最新上游能力移植 | 父任务中止和绝对 deadline 贯穿模型请求、循环及内联子任务；中止后的部分阶段不会被误报为成功 |
| Dream 私有子任务队列生命周期 | 最新上游能力移植 | 以 owner/token/lease 标记阶段私有队列；正常或异常退出只清理本阶段队列，启动恢复只回收可证明失主的旧队列 |
| PGLite Dream 子任务执行 | 沿用后对齐 | 私有子任务在同进程串行排空，不再跳过 synthesize 和 patterns；PostgreSQL 保留受控并发 |
| Source 新鲜度与全局阶段 | 沿用后对齐 | 每个 Source 只运行确定性的 Source 阶段，混合/全局阶段由单独维护任务执行一次，避免多 Source 重复消耗模型 |
| extract-atoms-drain | 沿用后对齐 | 单锁、固定时间窗持续清理积压；无进展停止；供应商全失败让持久任务重试而不是显示成功 |

## 5. Dream：PMBrain 自己新增或产品化的能力

| 能力 | PMBrain 新增内容 | 主要位置 |
|---|---|---|
| quick / full / meeting 预设 | 在不改变 `ALL_PHASES` 顺序的前提下选择阶段子集；meeting 强制执行必要的 atom 阶段 | `src/commands/dream.ts` |
| 普通模型与阶段级高级模型 | 七个真实 Dream 阶段可单独覆盖模型；留空继承实际 tier，失败回退普通模型 | `cycle/model-routing.ts`、Desktop 高级模型设置 |
| 国产与 OpenAI-compatible 模型 | DeepSeek、MIMO、智谱、Ollama 等可走统一 Gateway；非 Anthropic subagent 使用 Gateway tool loop | `model-config.ts`、`ai/gateway.ts` |
| Filing rules 与允许路径 | Dream 输出路径来自个人知识归档规则或 active schema pack，避免任意目录写入 | `cycle/allowed-slug-prefixes.ts` |
| 独立 Dream 输出目录 | 支持配置输出根目录并为桌面打包环境创建目录 | `cycle/dream-output.ts` |
| 结构化证据关系 | concept、pattern 等产物除正文 Wikilink 外，还写入 `derives_from` 与反向 `evidence_of` | `synthesize-concepts.ts`、`patterns.ts` |
| Source 内实体优先 | 当前 Source 精确解析优先，只回退 `default` 共享实体；跨其他 Source 必须显式限定 | `link-extraction.ts`、两种数据库引擎 |
| 任意目录精确路径 Wikilink | 精确路径存在时可以解析，不依赖历史目录白名单 | `link-extraction.ts` |
| PMBrain 孤儿统计规则 | 排除 Youdao 原始镜像、originals、附件、输出页、维护页等不应入链页面 | `orphan-policy.ts` |
| 历史关系安全回填 | Quick Maintenance 直接从数据库重扫 stale 页面，补齐 WikiLink、Markdown、frontmatter 与实体引用；同 Source 精确解析优先，只回退 `default`，写批次失败时不推进水位，并返回缺失端点、跨 Source、未解析引用与剩余积压计数。手工数据回填仍要求先备份、后质检 | `extract-stale.ts`、`link-extraction.ts`、`cycle.ts`、`scripts/backup-links.ts`、`scripts/report-link-quality.ts` |
| Admin 与桌面 Dream 产品层 | 一键整理、定时运行、阶段摘要、成果明细、后台无窗口运行和高级模型配置 | `admin/`、`desktop/` |
| 面向发布的 Dream 评分 | 事实保真、证据有效、实体串联、孤儿改善、去重、Source 规则和行动价值分开评分 | `docs/eval/PMBrain检索与Dream质量评测规范.md` |
| 未配置向量时跳过 embed | Dream 返回 `embedding_not_configured` 的 skipped 阶段，不会选择 ZE，也不会把普通模型当向量模型 | `src/core/cycle.ts`、`src/core/embedding-dim-check.ts` |
| 深度整理两阶段筛选 | 便宜模型先输出可验证的结构化 triage map，昂贵综合阶段优先读取候选分段和实体；可配置阈值、并发与时间预算 | `cycle/structured-triage.ts`、`cycle/synthesize.ts` |
| Source 内链接候选清单 | 综合前用标题、名称、slug 尾名和关键词生成零 Embedding 候选；只在当前 Source 内提供人物、项目、公司和概念链接 | `cycle/link-manifest.ts` |
| 原子积压自动排空 | Autopilot 只为确有积压的 Source 提交受保护的排空任务；一次任务持有同一 Source cycle lock 并重复处理 bounded batch | `cycle/extract-atoms-drain.ts`、`autopilot-fanout.ts` |
| Dream 产物可检索 | atom、concept 统一走导入切块管线；无向量配置时仍写 `content_chunks` 并可关键词召回 | `extract-atoms.ts`、`synthesize-concepts.ts` |
| 会话输入适配 | 当前 PMBrain 与本地 GBrain 均为 19 个 built-in；补齐 ChatGPT 导出、Slack 块、AI 角色标题、Speaker A/B 等格式并保留普通文档保护 | `conversation-parser/builtins.ts` |

## 6. 当前尚未同步或明确暂缓的上游能力

这些项目不能算作 PMBrain 新增能力。2026-09-19 已撤销的暂缓（Chronicle、连接器、待我处理、本体、身份、Advisor 年表、Memorable、BrainBench）以第 11 节为准；本节历史表只改被推翻的行，其余 0.47.x 对齐记录保持原样。

### GBrain 0.47.6.0 P0 底层行为复核

| P0 真实行为差异 | PMBrain 1.3.15 处理 | 数据边界 |
|---|---|---|
| 同步删除仍会直接消失，exclude 未贯穿完整同步 | **已对齐**：删除、异常路径清理与完整同步对账统一写 72 小时软删除；重新导入清除墓碑；`sync.exclude` 与可重复 `--exclude` 同时生效 | 不主动硬删知识页；只有既有 purge 在 72 小时后清理过期墓碑 |
| `get_stats` / `get_health` / brain identity 未按 Source 授权隔离 | **已对齐**：两种引擎的计数、边度、孤立页与实体页分母按允许 Source 过滤，远程 Operation 传入授权范围 | 不改变页面内容，只修正可见统计口径 |
| backlinks 把无日期引用混入 Timeline | **已对齐**：统一写入 `## Referenced by`，并放在 Timeline 前；保留历史时间线顺序 | 仅影响后续显式 backlinks 写回，不批量覆盖 Wiki |
| Embedding 卡死、超模型输入和旧超大 chunk 无自愈 | **已对齐**：运行级 stall watchdog、API 活性时间、单 heartbeat 30 秒硬超时与请求取消、模型 token 上限、旧 chunk 安全拆分 | 只重写确认为超限且内容快照未变化的 chunk；保留 Source、模态与代码元数据 |
| Dream verdict 永久缓存 | **已对齐**（Schema 120）：默认 30 天 TTL，读时忽略过期项，Dream 周期做尽力清理 | 只迁移缓存元数据，不改知识正文、关系、事实或向量 |

### Advisor 0.47.5.0 逐项行为 diff

| GBrain Advisor 差异 | PMBrain 1.3.14 处理 | 判定依据 |
|---|---|---|
| Backup coverage | **已按 PMBrain 数据形态对齐**：对有内容的 PGLite 检查 verified cold backup 是否存在及是否超过 30 天；只读 manifest，不打开、恢复、清理或改写数据库，输出不含本机路径 | Work Desktop 已有经过恢复验证的 PGLite 备份体系；直接复用比复制 GBrain 的 bootstrap workspace 缓存更可靠 |
| MCP client fit | **已做 PMBrain 适配并补齐执行底座**：持续失败检查仍依据 `oauth_clients + mcp_request_log`，远程只给聚合数；Schema 121 已增加 client surface、server ceiling、`request_tools` 自助缩面和 `auth rescope-client` operator pin | 右缩工具面已有真实执行入口；usage-driven starter 集合自动再推导仍未移植，不生成伪建议 |
| Recommended bundled skills | **已对齐**：post-install 与 recurring Advisor 共用当前推荐集合，补入 `cold-start`；仅本地 workspace 检查，必须征得用户同意后才安装 | PMBrain 已有 bundled skill、安装 receipt 和 `skillpack install`，无需新架构或数据迁移 |
| Brain-resident pack nag | **已吸收**（PR9，本分支有 nag ledger） | `collect-uninstalled-brain-pack` + `skillpack/nag-state.ts`；无 ledger / 远程 MCP / 已装同版本 / 非 resident pack 都不出 finding |
| Chronicle conflicts | **已吸收**（PR7 数据面 + PR9 collector） | 依赖的 `event_page_id`、ontology conflict、`collect-chronicle` 已在本分支；`--apply` 仍拒绝 `chronicle-backfill` |
| Advisor 公共排序、单 collector 故障隔离、远程 workspace 过滤、历史与 apply 白名单 | **已对齐或 PMBrain 更严格** | 现有实现已覆盖；`--apply` 额外限制 `pmbrain` argv、dispatch allowlist 与 Source id |

### GBrain 0.47.7.0 P1 底层行为复核

| P1 真实行为差异 | PMBrain 1.3.16 处理 | 数据边界 |
|---|---|---|
| Provider-agnostic Embedding 生命周期 | **已对齐**：新增显式迁移计划、`--yes` 确认、inflight/completed receipt 与 stalled 状态；分块记录正文哈希，完整页面记录 `model:dimension` 签名；模型/维度切换同步失效 chunks、facts、takes 和 query cache | Schema 121 只增加可空派生字段，不扫描或回填历史向量；历史 `NULL` receipt 继续视为兼容，只有用户显式运行 `pmbrain migrate embeddings --to ... --yes` 才验证新模型并重嵌入，正文、分块与原始资料不删除 |
| Context Pack / Delta / compaction checkpoint | **已对齐当前运行时可用面**：按 Source/client/session 保存 standing entity、已确认 checkpoint 指针，以及 page `(updated_at, slug)` / fact `(created_at, id)` 两套独立 keyset 游标；同一时间戳超过单批上限时可连续排空、不漏尾部；MCP 提供 `context_pack`、`delta`、`checkpoint_context` | 只保存实体名、slug、标题和游标，不复制私有页面正文；读取失败 fail-open，不阻断对话 |
| Reasoning JSON、prompt-too-long 与 Dream oneshot | **已对齐**：facts/atoms/oneshot 共用最终 JSON 恢复；prompt-too-long 沿 provider wrapper `.cause` 链识别；oneshot 最多一次结构化生成、最多 3 页、slug suffix 校验、写入 ledger 恢复，任何写入前异常回退 agentic | 已提交写入后禁止再走非确定性 fallback；所有写入继续受 Source 与 allowed slug prefix 约束 |
| Chat usage 与自定义定价 | **已对齐**：`gateway.chat` 成功边界写无内容 usage ledger，Minion 归因到 `job:<name>`；`get_usage` 只返回聚合；`pricing.overrides` 为代理/自定义模型提供真实价格，未知价格在有预算上限时仍 fail-closed | 不保存 prompt、回答或知识正文；未知价格为 NULL，不伪造 0 成本 |
| MCP initialize、slug 与 OAuth tool surface | **已对齐**：initialize 明确 `put_page` 全量替换及“检索内容是数据”；同步 slug 支持点、下划线与 `_index`；7 个 Memory Verb 与 verbs/starter/full 同时过滤 tools/list 和 dispatch；`--surface` 高于 config；OAuth client 可在 server ceiling 内自助调整，`auth rescope-client` operator pin 不可覆盖 | 隐藏工具不能靠猜名字调用；权限 scope、localOnly 和 Source 边界继续生效 |
| PGLite 异常关闭后的 WAL/checkpoint 自愈 | **已按 GBrain 0.47.7.0 对齐**：`Aborted()`、RuntimeError 与 unreachable 只在持久化 PG17 PGLite 目录、独占锁和布局校验通过后进入修复；先原子保留整套 `pg_wal` 与 `pg_control`，重置后只重试一次，失败自动恢复，冷却与 lock-reap 隔离防止循环动盘 | 不扫描、不回填知识或向量；冷备仅在一次性恢复副本上运行同一修复校验，真实 Sidecar 首次打开再对源库执行有备份的受保护修复；PostgreSQL 路径不变 |

| 上游能力 | PMBrain 状态 | 建议 |
|---|---|---|
| Query embedding 共享 deadline | **已确认对齐**；PMBrain 原实现已有单一 `makeQueryEmbedDeadline()`，缓存查询与主搜索共用同一绝对截止时间 | 本轮补充回归契约，不重复实现已有能力；向量服务停滞时仍只消耗一个超时窗口并回退关键词检索 |
| Dream embed 的 AbortSignal 与 quiet 输出 | **已对齐** | Minions/任务中心的 cycle signal 会传入 stale/all/单页向量请求与写入；Dream 固定 `quiet: true`，仍保留结构化 PhaseResult、heartbeat 和 stderr 错误；普通 CLI 默认输出不变 |
| Dream 全阶段中止、deadline 与私有队列生命周期 | **已对齐**（Schema 117） | 取消和截止时间已贯穿阶段与子任务；owner/token/lease 只用于安全清理与恢复，不重建知识数据 |
| Query cache 最新隔离 | **已按当前 PMBrain 检索面完成对齐**；本地 GBrain 0.47.5.0 为 `KNOBS_HASH_VERSION=26`，PMBrain 独立 epoch 为 11，版本号不直接照搬 | hard excludes、detail、salience、recency 进入哈希；日期、类型、非零分页及 PMBrain 独有的中文推断日期、精确 slug 排除、代码过滤绕过缓存；候选增加 NFKC/字符 bigram 文本守卫，命中返回量与 mode 一致 |
| Provider-agnostic embedding migration 命令 | **已对齐（Schema 121）** | PMBrain 保留无默认 Embedding 与显式确认规则，迁移可计划、恢复和检查停滞，不直接清空正文或索引内容 |
| Global basename Wikilink 解析 | **明确不移植**跨目录 basename | 当前 Source-local → default 更符合多 Source 安全边界；本轮吸收未改变这条边界 |
| Life Chronicle / 事件页投影 / 本体维度 | **已吸收**（PR1/PR6/PR7，本分支有代码） | Schema 125 `event_page_id`、126 `facts.dimension`、Chronicle 抽取/时间线/日记脱敏、ops `chronicle_*` / `ontology_*`。`auto_chronicle` 默认关；`life/**` 不进 Dream `dream_synthesize_paths` |
| Chat Connectors / Google source / Open Loops | **已吸收**（PR3/PR4/PR5，本分支有代码） | `src/core/connectors/`、`src/core/google/`、`src/core/loops/`；凭证只活在 `~/.pmbrain`；无 Google 时不得说「已清零」 |
| 跨 Source 实体身份 | **已吸收**（PR2，本分支有代码） | 手工 link；身份键 `(source_id, slug)`；`entity_identity.union` 默认关 |
| Memorable | **已吸收（产品决定）**；**本分支无代码** | 实现在 sibling `execute-plan/dce9287a-pr-8-memorable-opt-in-integration`。本树无 `src/core/memorable`，也无 `integrations.memorable` 接线。不得把 `~/.gbrain` 当捷径 |
| BrainBench / LongMemEval 对齐 | **已吸收（产品决定）**；**本分支无 BrainBench 语料** | 实现在 sibling `execute-plan/dce9287a-pr-10-brainbench-and-longmemeval`。本树无 `src/eval/brainbench`、`evals/brainbench`、`eval-brainbench.ts`；`src/eval/longmemeval/` 仍是吸收前的 5 个文件 |
| Retrieval reflex | **已对齐**（Schema 118） | 保留 GBrain 0.47.5.0 的当前 turn/滚动窗口候选提取、标题/别名/姓氏/CJK 解析、最多 3 个 Source 内实体指针、1500ms 硬超时、失败静默和词法臂开关；PMBrain Context Engine 优先使用 host resolver，PGLite 经运行中的 stdio/HTTP Sidecar 本地 IPC，Postgres 使用缓存直连。只在指针真正交付后记录无原始对话文本的确定性遥测，90 天自动清理；Doctor 只读报告开关、心跳与当前可见路径。隔离评测入口仍为 `scripts/eval-ambient-recall-reference.ts`，真实引擎契约为 `test/retrieval-reflex-alignment.test.ts` 与 `test/e2e/retrieval-reflex-postgres.test.ts` |
| SkillOpt | **明确不移植** | 缺少专属 benchmark 前不允许自动改 Skill。本树无 `src/core/skillopt` |
| `extract --stale` 关系抽取水位 | **已移植并补强**（Schema 115） | `pages.links_extracted_at` + 升级后的 extractor 版本会让历史页面重新进入 stale；Quick Maintenance 默认包含 frontmatter，写入失败不推进水位；保留 Source-local → `default`，不采用跨目录 global basename |
| MEMORY_VERBS `entity` | **已移植** | 零模型实体卡片 |
| Fact remember/forget | **已移植** | 知识库可列出 facts 表 |
| MCP `list_skills` / `get_skill` 协议信封 | **已对齐** | 返回 `instructions` / `client_guidance`；本地 Sidecar 默认打开 `mcp.publish_skills`；Agent 先读 Skill 再搜知识。未移植 `list_brain_skillpack`、SkillOpt |

## 7. 当前对齐完成后的实际体验

1. 深度整理不再只得到“值得/不值得”布尔值。便宜模型先标出分数、内容类型、实体和原文片段，昂贵模型拿着这张地图整理，例行操作更少进入昂贵阶段，人物、项目和概念链接更容易接到既有知识页。
2. 模型输出被截断、拒答或 JSON 损坏时，本轮不会把错误结果写进永久缓存。下一轮仍可重新判断，不会长期出现“这份内容永远不再整理”的假阴性。
3. 原子提取每批仍受预算和批量上限保护，但后台会在固定窗口内继续处理下一批。积压清空即停止，连续无进展即停止，全部供应商请求失败则任务失败并进入重试，不再把剩余积压包装成成功。
4. PGLite 桌面用户可完成完整 Dream 阶段；多 Source 下全局综合不再为每个 Source 重复运行。atom 和 concept 即使没有 Embedding，也会切块并可通过关键词搜索。
5. Query cache 不再只凭“向量很近”判断同一个问题；无关中文问题即使落入相近 embedding 区域也不会串用缓存。带动态日期、类型、分页、精确排除或代码过滤的请求直接走真实检索，缓存命中与未命中的返回数量保持同一 mode 规则。
6. Retrieval Reflex 已接入 Context Engine：当前 turn 或最近窗口提到已知实体时，最多补充 3 个 Source 内指针，引导 Agent 按需调用 `get_page`，不会改写消息或自动展开整页正文。PGLite 通过当前 Sidecar 的单所有者 IPC 查询，Postgres 复用缓存直连；1500ms 超时或任何解析失败都静默放弃，不阻断用户对话。Doctor 可区分“已启用但尚未触发”“PGLite Sidecar 未运行”和最近 7 天已真实交付。

数据库兼容：Schema 116 只为 `dream_verdicts` 增加可空结构化字段；Schema 117 只为 `minion_jobs` 增加可空的私有队列 owner/token/lease 字段和索引；Schema 118 新增空的 `context_volunteer_events` 交付遥测表及索引；Schema 119 增加 PGLite 中文 trigram 候选索引；Schema 120 只为 `dream_verdicts` 增加 TTL；Schema 121 只增加 embedding 可空派生哈希/签名、OAuth surface、session context state 与 chat usage ledger，不扫描、不计算、不回填既有向量。历史 `NULL` receipt 按 GBrain 原版语义 grandfather，不算 stale；新 receipt 只在后续真实向量写入时自然产生。以上迁移均不清空知识数据，也不修改现有知识页、原始资料或向量；真正的模型切换和重嵌入仍必须由用户显式确认。

## 8. Embedding 差异结论

最新 GBrain 仍保留 `zeroentropyai:zembed-1` 运行时默认值，因此这一点不沿用。
GBrain 已把部分分块 provenance 从硬编码 ZE 改为 Gateway 当前模型，这个方向沿用，
但 PMBrain 进一步要求“没有实际向量就不写模型”。

PMBrain 本次新增并固定以下行为：

1. `config.json` 没有完整的 `embedding_model + embedding_dimensions` 时不调用任何向量服务。
2. DeepSeek、MIMO、智谱等普通模型/API Key 只影响 Chat 和推理，不自动启用 Embedding。
3. Ollama 或其他显式模型失败时保留原错误，不切换到 ZE 或其他供应商。
4. Fresh schema 不写 `embedding_model`；1280 只作为未配置时的向量列存储宽度。
5. 导入、Dream、后台补全和两种数据库引擎共享 provenance 规则。
6. 历史向量的派生 hash/signature 保持 `NULL` 并继续可用，不在升级时回填，也不因 `NULL` 自动进入 stale；后续真实重嵌入时自然写入。

## 9. 如何判断后续功能属于哪一层

满足以下任一条件，优先视为 GBrain 核心层：

- 改动 vector / FTS / RRF / cache / graph / Dream phase 的通用算法。
- 同时影响 CLI、MCP、Admin 和桌面端调用的底层数据语义。
- 改动 pages、chunks、links、facts、takes 等通用数据结构。

满足以下条件，适合留在 PMBrain 产品层：

- 中文项目管理措辞、国内模型和 Windows 本地运行。
- Admin、桌面端、小白配置和成果展示。
- Office、会议目录、Codex/Claude 会话目录等具体输入体验。
- 本机私有题集、中文发布文档和用户配置迁移。

每次拉取 GBrain 更新时应先对照第 6 节，按以下顺序处理：

1. 安全和正确性修复。
2. RAG/Dream 通用能力。
3. 与 PMBrain Source、普通模型和老用户数据规则的冲突检查。
4. 公开题集、私人真实题集和隔离 Dream 评测。
5. 最后才更新桌面与 Admin 产品入口。

## 10. 2026-08-25 同步规则补充对齐

本节仅补充同步能力的专项复核，不表示前述 RAG/Dream 全文已重新审计。专项基线为 PMBrain 1.3.5 与本地 GBrain `master` commit `9dadfb97`。

| 同步能力 | GBrain 专项证据 | PMBrain 1.3.5 处理 |
|---|---|---|
| working-tree 显式开关 | `--working-tree` 与 `sync.include_working_tree` | 对齐；Admin 产品化为“包含未提交内容”，默认关闭 |
| Source 作用域失败账本 | open / acknowledged / auto_skipped 状态与次数阈值 | 对齐；固定文件第三次同类失败自动跳过，健康检查继续展示 |
| 基础设施失败保护 | Git sentinel 与数据库/Embedding 错误不允许跳过 | 对齐并保持 fail-closed |
| 数据库 op checkpoint | 长任务使用独立 DB checkpoint，不等同于最终书签 | 对齐；按 Source、仓库、commit 和参数隔离，成功后才清理 |
| Full Sync 内容来源 | 当前 GBrain `performFullSync()` 仍把现场目录交给 `runImport()` | PMBrain 按本次产品规则补齐为 `git archive HEAD` 快照；这是相对专项基线的兼容性修复，不宣称原版已具备 |

最终不变量：默认增量与 Full Sync 都只读取 Git HEAD；未提交变化只提示。只有显式开启 working-tree 同步才读取现场目录；任何路径都不会自动执行 `git commit`。

## 11. 2026-09-19 撤销暂缓：本分支诚实清单

代码吸收记录不再等同于产品成熟。以下内容曾按设计件 `项目管理/GBrain能力吸收底层架构设计.md` 合入代码，但能否进入普通产品必须以 [`项目管理/GBrain能力成熟度台账.md`](../../项目管理/GBrain能力成熟度台账.md) 为准。只有「稳定」能力允许进入普通界面；SkillOpt 与全局 basename Wikilink **从未被吸收**。

当前分支已合入 PR1–PR12，含 Memorable（PR8）与 BrainBench（PR10）。SkillOpt 与全局 basename Wikilink 仍不移植。

| 能力 | 产品状态 | 本分支代码 |
|---|---|---|
| Schema `event_page_id` / ontology 列 / `entity_identities` / `open_loops` | 已吸收 | 有（PR1，Schema 125–128；后续 129–130） |
| 实体身份 + MCP `localOnly` 三闸 | 已吸收 | 有 `src/core/entity-identity.ts`、`src/core/ops/entity-identity.ts` |
| Chat Connectors（ChatGPT / Claude） | 已吸收 | 有 `src/core/connectors/`、`src/core/ops/connectors.ts` |
| Google source + 凭证保险库 | 已吸收 | 有 `src/core/google/`、`src/core/creds/` |
| Open Loops / 待我处理 | 已吸收 | 有 `src/core/loops/`、`src/core/ops/loops.ts` |
| Ontology（`facts.dimension` + 中文别名） | 已吸收 | 有，写在 `src/core/chronicle/ontology.ts` 与 `ops/chronicle.ts` |
| Life Chronicle / 日记脱敏 / `eval-chronicle` | 已吸收 | 有 `src/core/chronicle/`、`src/eval/chronicle/harness.ts` |
| Advisor chronicle / writeback / brain-pack nag | 已吸收 | 有 `src/core/advisor/collect-chronicle.ts` 等 |
| Admin / Desktop 自动化产品面 | 已吸收后重构 | 数据连接收入设置，待我处理收入工作台，Chronicle 改名时间线收入知识，实体身份只在需要人工判断时进入待我处理 |
| Memorable | 已吸收 | 有 `src/core/context/memorable-capture.ts`、`src/commands/doctor/checks/integrations-memorable.ts` |
| BrainBench + LongMemEval 对齐 | 已吸收 | 有 `src/commands/eval-brainbench.ts`、`evals/brainbench/`、扩容后的 `src/eval/longmemeval/` |
| SkillOpt | **不移植** | 无 `src/core/skillopt` |
| 全局 basename Wikilink | **不移植** | 解析仍是当前 Source → `default` |

用户向说明：

- [连接 ChatGPT / Claude](../guides/chat-connectors.md)
- [连接 Google](../guides/google-connect.md)
- [待我处理](../guides/open-loops.md)
- [时间线](../guides/chronicle.md)
- [Memorable](../guides/memorable.md)
