# 小步计划 · 项目主索引（PROJECT_GUIDE）

> 这是 Claude Code 每次开工都要先读的"地基文件"。其余具体任务看对应的 `TASK_XX_*.md`。
> 本文件只写：项目是什么、技术栈、表结构速查、铁律、开发流程。不写具体功能实现细节。

---

## 0. 这个文件怎么用（给 Claude Code）

- **本套文档（PROJECT_GUIDE + TASK_01~12 + style.md + ARCHITECTURE_RULES.md）是当前唯一权威**。`change-log.md` 只记最近的改动历史（更早的在 `change-log-archive.md`），**如有冲突一律以本套文档为准**，不要从旧文件里取规则。（2026-11-25 已删掉过时的 current-state.md、codex-runbook.md、cloud-migration-plan.md、supabase-sync-implementation-plan.md，需要时看 git 历史。）`supabase-schema.sql` 是真实建表脚本，可作为表结构的事实依据参考。
- **每次开工**：先读本文件，再读本次任务对应的单张任务卡（如 `TASK_01_realtime.md`）。**不要读无关的任务卡**，节省上下文。
- **改动前**：先 `git status` 确认工作区干净，先读相关源文件再动手，不要凭文档猜测当前代码。
- **改动后**：自检三条铁律（见第 5 节）是否违反；提交前 `git status --short` 确认 `.env.local` 没进暂存区。
- **提交前必须 `npm test` 通过（硬性门槛，任何提交不得跳过）**：回归测试锁住 6.5 节 R1-R6 铁律和云同步防线（`src/data/__tests__/`、`src/lib/__tests__/`，Vitest + fake-indexeddb，云端交互全 mock，不碰真实 Supabase）。测试挂了先修测试再提交，不允许删用例放行。

---

## 1. 项目是什么

家庭内部使用的学习规划系统。家长在 Mac 录入/安排任务，孩子在 iPad 打开主屏幕 PWA 查看今日任务并勾选完成。Mac 和 iPad 共用同一个 Supabase 家庭账号，数据云端同步。

**不是**通用待办工具，**不做**商业级项目管理。当前目标是稳定服务一个家庭的学习流程。

---

## 2. 技术栈与部署

| 项 | 值 |
|---|---|
| 前端 | React + Vite + TypeScript + Tailwind 风格 |
| 本地数据层 | IndexedDB / Dexie（保留，作本地模式 + fallback 缓存）|
| 云端 | Supabase（Postgres + Auth + 未来 Realtime）|
| 部署 | Vercel |
| 本地项目根目录 | `/Users/gulao/Documents/学习生活规划系统` |
| GitHub | `tanghuowu-stack/family-study-planner` |
| Vercel 项目 | `family-study-planner` |
| Supabase 项目 | `family-study-cloud` |

**数据源切换原则**：未配置 Supabase / 未登录 / 无 family_id → 走 IndexedDB 本地模式；已登录且有 family/profile → 走云端模式（Supabase 读写 + IndexedDB 作缓存）。

---

## 3. 现有代码职责速查

```
taskRepository.ts       原 IndexedDB 本地数据层（保留，勿删）
cloudRepository.ts      云端优先数据层，Supabase 读写 + 本地缓存
repositoryProvider.ts   按登录状态选择本地 / 云端 repository
cloudAuth.ts            邮箱密码登录、family/profile 初始化
cloudUpload/Read/Download.ts  维护工具：上传/预览/下载
cloudPaging.ts          读整张表分页读完（Supabase 一次最多回 1000 行，超出的悄悄截掉）
syncStatus.ts           "同步中"状态：拉取期间顶栏小圆点换成"同步中"
CloudLoginPanel.tsx     设置页里的云同步状态与维护面板
taskDefaults.ts         新建任务默认设置（getTaskDefaults / mergeTaskDefaults，规则写死在文件头表格）
utils/points.ts         每周练习积分的纯计算 + 待兑现积分（pendingRedeemPoints：已挣 − 已兑现，1 分 = 1 元；规则写死在文件头；分数由 weeklyLog 算出，不存总分）
data/pointsLedger.ts    积分账本（app_settings `points_ledger_v1`：家长奖励、提前完成处理、已庆祝、每周快照只含分值 / 目标），跨设备按 id 合并；旧愿望数据原样带着不读
data/pointsService.ts   积分读取（含待兑现、兑现记录）、每周快照（周日晚 8 点起，只固定分值和目标）、按显示名套分值预设（只一次）、家长操作、庆祝判定
utils/ledger.ts         记账规则纯函数（余额、校验与权限、利息按最低日终余额、待转账（只有利息）、本月小结、对账）；兑现积分在 data/ledgerService.ts redeemPoints
data/ledgerRepository.ts 记账记录存取（Dexie ledgerEntries + app_settings `ledger_entries_v1` 逐条合并）、月利率设置（app_settings `ledger_settings_v1`）
data/ledgerService.ts   记账操作（记一笔、软删、确认转账、期初余额、对账调整、改利率）
utils/occurrenceMove.ts 重复任务“只改这一次”的判断规则与文案（挪过没有、实际日期、属不属于系列、原时间小字、学校作息冲突时段）；规则见 TASK_11
lib/occurrenceRows.ts   单日记录云端行格式（读写各一份，日常同步、维护面板上传 / 下载共用）
data/schoolSchedule.ts  学校作息时间（课表页右边“作息时间”；按学校作息表写死，改作息改这个文件）
lib/ledgerRows.ts       记账同步格式与逐条合并（日常同步、维护面板上传 / 下载共用）
pages/LedgerPage.tsx    记账页
utils/lessonPackages.ts 预付课时包的扣课计算、两台设备合并、增删改纯函数（剩余节数由完成记录算出，不存）；规则见 TASK_12
data/lessonPackageRepository.ts 课时包存取（app_settings `lesson_packages_v1`，逐条合并、被盖掉的补回）
components/LessonPackagesPanel.tsx 统计 › 课时（只在 Mac）
utils/device.ts         家长设备判断（maxTouchPoints > 0 = 触摸设备，没有家长功能）
components/PointsPanel.tsx 今日页表头“上周 / 本周”积分胶囊、一周小结、家长奖励行、积分明细 / 家长奖励对话框；components/Sheet.tsx 弹窗外壳（键盘弹出时停在键盘上方）
App.tsx                 正式任务动作汇聚点（增删改查、勾选、小项、单次状态）
```

页面组件（今日 / 计划〔月历、全部任务〕/ 课表 / 统计〔练习、上课、课时（只在 Mac）〕/ 记账；除今日外按需加载）尽量保持 UI 不变，只通过上层数据层切换数据来源。

---

## 4. UI / 视觉改动规范

**所有 UI 和视觉相关改动必须参照 [`docs/style.md`](./style.md)。**

- 颜色、间距、字号、字重、圆角、阴影、按钮配色，一律从 style.md 选取，不允许现场发明新值
- 新增任何标签/badge/按钮前，先查 style.md §6（按钮规范）和 §7（标签铁律）
- 改动完成后如引入了新的视觉规则，同步写进 style.md

---

## 5. 三条铁律（违反会出严重 bug 或安全问题）

1. **`service_role key` 绝不进前端**：不进 `.env.local`、Vercel、GitHub、任何前端代码。前端只用 `anon public key`。
2. **date 字段只传 `YYYY-MM-DD` 或 `null`，绝不传空字符串**。空字符串会让 Supabase 报错。
3. **删除一律软删除**：写 `deleted_at`，不物理删除。`activity_logs` 只允许 select + insert，不要 upsert / update。

---

## 6. 数据层注意事项（代码审查中确认的规则）

- **删除父任务必须级联同步子任务到云端**：本地软删父任务时子任务也会被级联软删，`cloudRepository.ts` 里的删除逻辑必须把这些子任务一并 `upsert`（写入 `deleted_at`）到云端，否则下次全量拉取子任务会复活。
- **批量删除 / 任意增删改一律走 `getRepository()`**：页面组件不要直接 import 调用 `taskRepository` 的写方法，必须通过 `getRepository()` 按当前登录状态选正确的数据层，否则云端模式下会被绕过、写操作不同步。
- **checklist 更新用 upsert + id 差集删除，不用先删后插**：`cloudRepository.ts` 更新任务小项时应先按 `id` upsert 现有小项，再用 id 差集删除不再存在的旧项，避免"先删全部再插入"在网络中断时丢数据。
- **页面先显示本机数据，再核对云端**（2026-11-25）：`loadJsonSetting` 每次都要等 Supabase 往返（新加坡节点，1 秒左右），页面打开时不能干等它。课表、记账先用本机缓存显示（`peekJsonSetting` / `peekSchoolTimetable` / `peekPointsLedger` / `peekLedgerSettings`、`loadLedgerContext(today, true)`），再在后台读云端、有变化再更新；课表正在编辑时不覆盖。写死不变的一次性标记（如课表更正记录）本机有就不再问云端。除今日外的页面文件在今日页显示后空闲时预先下载。
- **读整张表必须分页、平时只拉变动**（2026-12-12）：一次查询最多 1000 行，超出的不报错直接截掉，读整表一律用 `lib/cloudPaging.ts`；日常拉取只拉 `updated_at` 变了的行、每 6 小时整表兜底一次。细则见 ARCHITECTURE_RULES §1 同步部分。
- **云端写操作失败不允许静默吞掉**：所有 `supabase` 写操作（`upsert`/`insert`/`update`/`delete`）的失败都必须调用 `notifySyncError` 提示用户，禁止 `.catch(() => {})` 之类的静默处理；只有纯本地 IndexedDB 缓存写入可以静默重试/忽略。

---

## 6.5 完成状态数据层铁律（2026-07 架构审查确立，任何改动不得违反）

**R1 唯一权威源**：每个任务的完成状态有且只有一个权威源，由 `isOccurrenceSchedule(task)` 判定（`timeType === "recurring"`）。
- **occurrence 类**：权威源是 `task_occurrence_statuses` 表。任务本体 `status` 只允许 `todo`（常态）或 `cancelled`（整体取消），**永远不为 done / doing / overdue**，`completedAt` 恒为空。
- **非 occurrence 类**（singleDate / weekGoal / monthGoal / assignmentWindow / dateRange）：权威源是本体 `status` + `completedAt`，不得产生 occurrence 记录。

**R2 occurrence 行是 patch 不是 put**：写 occurrence 状态时必须保留未显式传入的字段（`overrideDate` / `overrideNote` / `overrideTitle`），禁止整行覆盖。否则"完成一个已延期的任务"会抹掉延期记录。

**R3 展示字段永不落库**：`TaskDisplay` 的运行时字段（`occurrenceDate` / `occurrenceStatus` / `overrideDate` / `overrideNote` / `rolledFromDate`）和被覆盖后的 `status` 一律不得写入 `db.tasks`。写入口（create / update）必须做白名单清洗。

**R4 overdue 是派生态**：只在读取时计算（如 getOverdueTasks），不落库，不出现在可写状态集合里。

**R5 云同步不回滚新数据**：任何"云→本地"覆盖必须按 `updatedAt` 做 last-write-wins 比较，本地较新则跳过；任何本地删除必须是软删除（含 allocateTask 重排子任务），否则云端感知不到、下次拉取会复活。

**R6 dateRange 语义**：`timeType: "dateRange"` = "一件事，在这段日期内做完"，整体一次性完成，状态在本体；"每天都要做"的场景一律用 `dailyRecurring` + 结束日期表达。表单的"日期范围"不再挂 dateRangeDaily 排期。

> **补注（2026-07-17）**："删除一律软删"目前对 `task_occurrence_statuses` 表无法执行——该表没有 `deleted_at` 列，物理删除不会传播到其他设备的本地缓存（pull 只增改不删）。维护性物理删除必须先向用户说明并确认后再执行；残留可用维护面板「对账清理本地缓存」清掉。

---

## 7. Supabase 表结构速查

8 张表，全部以 `family_id` 作数据隔离边界，RLS 保护。

| 表 | 作用 | 关键字段 |
|---|---|---|
| `families` | 家庭空间 | id, name, created_at, updated_at |
| `profiles` | Auth 用户 ↔ family 绑定 | id(=auth.uid), family_id, display_name, role |
| `tasks` | 核心任务表 | 见下方说明 |
| `task_checklist_items` | 任务清单小项 | id, family_id, task_id, title, done, sort_order |
| `task_occurrence_statuses` | 重复/长期任务的单日状态 | id, family_id, task_id, occurrence_date, status, override_date, override_start_time, override_end_time（2026-12-02 加）, override_note |
| `plan_periods` | 假期/阶段配置 | id, family_id, name, type, start_date, end_date |
| `activity_logs` | 操作日志（追加型，只 select+insert）| —— |
| `app_settings` | 家庭共享设置（jsonb）| 分组顺序、统计设置、课表、自定义分类、侧栏备忘录等 |

**tasks 表要点**：
- 任务 id 保留前端字符串 id，**不改成 uuid**（兼容现有数据）。
- 存：标题、一级分类、二级分类、内容类型、时间类型、日期、起止日期、周开始日、多日期数组、重复规则、周目标、所属阶段、状态、滚动模式、日历可见性、时间段、预计时长、父任务、完成时间、软删除时间、删除设备、元数据、创建/更新时间。
- 复杂字段 `recurrence` / `weekly_quota` / `metadata` 用 **jsonb**。

**RLS 关键**：用 `public.get_my_family_id()` 函数（`security definer`，`set search_path = public`，查 `public.profiles`）。`families_insert` 允许登录用户创建 family（初始化时第一个 profile 还不存在，不能依赖 get_my_family_id）。`profiles_select` 不调用 get_my_family_id（避免递归）。`authenticated` 角色对核心业务表有完整增删改查，对 activity_logs 只给 select+insert。

---

## 8. 登录与账号

- **只用邮箱+密码**：`supabase.auth.signInWithPassword({ email, password })`。
- **禁用**：Magic Link、Email OTP、邮箱/短信验证码、第三方 OAuth（家庭日常用不稳定）。
- 当前一个共享家庭账号，Mac/iPad 同邮箱密码登录。多孩子账号是未来扩展（见 TASK_06），当前不拆分。

---

## 9. 业务分类体系

一级分类：`学校作业` / `课外` / `兴趣班` / `事项`（界面上 2026-11-13 起显示为 学校作业 / 课外班 / 兴趣班 / 其他安排，代码值 `school / extraHomework / interestClass / temporary` 不变；导入旧备份时两套名称都认）

- **学校作业**：语文、数学、英语、其他
- **课外**：语文、数学、英语、其他；内容类型有上课、作业、练习、听写、背诵、阅读、其他。阅读只在"课外→其他"下，标题可空，空标题显示"课外·其他｜阅读"。
- **兴趣班**：钢琴课、游泳课、轮滑课、钢琴练习，以及用户通过加号创建的自定义分类。新建入口不再提供“其他兴趣班”；历史值仍可读取。钢琴课 / 游泳课 / 轮滑课固定算上课；自定义分类看“算作上课”标记（`extraContentType = "class"`，绑定课程时取课程的 isClass）。空标题显示分类名称。
- **每周练习积分**（2026-11-24）：只有每周几次计分；每项的分值 / 多做是否计分存任务 metadata（`practicePoints` / `practiceExtraScores`）；账本存 `app_settings` 的 `points_ledger_v1`，新建 / 编辑练习时按显示名套分值预设（`PRACTICE_PRESETS`）；给已有任务套一次预设的一次性代码已跑过并删除（`practice_points_preset_v2` 记录留在 app_settings，不再读写）。不改数据库结构。**规则唯一依据：`docs/TASK_09_points.md`**；家长操作只在 Mac（非触摸设备）上。2026-11-24 起积分奖励改为零花钱（小红花、愿望已取消）；2026-11-26 起不再每周自动结算，家长在 Mac 记账页手动兑现。
- **重复任务只改这一次**（2026-12-02，TASK_11）：某一次改到哪天几点存在这一次的单日记录上（`override_date` + 新加的 `override_start_time` / `override_end_time`），不另建任务；“挪过没有”看这几个字段、和完成状态分开（`utils/occurrenceMove.ts isRescheduled`）。以前的“这一次改到别的日子”并入。只在 Mac 上改。**规则唯一依据：`docs/TASK_11_single_occurrence.md`**。
- **预付课时包**（2026-12-10，TASK_12）：统计 › 课时（只在 Mac）登记钢琴课、奥数课等提前交的课时包，只记节数，不记金额和有效期；关联重复任务系列的 id（可多个），完成一次扣“每次扣几节”，跳过不扣、取消完成退回、挪过的只算一次；多个包按购买日期先后扣，超出的续费后自动从新包扣。存 app_settings `lesson_packages_v1`，不改数据库结构，剩余不存。和记账无关。**规则唯一依据：`docs/TASK_12_lesson_packages.md`**。
- **记账**（2026-11-24，TASK_10）：零钱 / 存款余额由记账记录算出（2026-11-30 起存 app_settings `ledger_entries_v1`，逐条合并 + 软删；`ledger_entries` 表现网建不出来，不再使用）；练习奖励、利息先是“待转账”，家长在 Mac 上点“已转账”才入账。**规则唯一依据：`docs/TASK_10_ledger.md`**。
- **课表、自定义分类与备忘录**：分别存储在现有 `app_settings` 的 `school_timetable_v1` / `custom_task_categories_v1` / `sidebar_memo` 键中，沿用家庭云同步和本地缓存，不需要新增表。课表只突出明天的工作日列。
- **预览隔离**：`npm run preview:file` 使用 `local-preview` 模式，示例数据和禁用云连接仅作用于预览构建；`npm run build` 为真实项目构建，不包含示例任务。
- **历史备忘**：`sidebar_memo` 的 jsonb 同时保存当前正文和完成历史，打勾时一次写入完成归档与清空。设置页可恢复或永久删除；最多保留最近 50 条，超出永久移除最早记录（用户明确要求，区别于任务软删除）。恢复追加当前正文、不覆盖已有内容。
- **"是否算上课"只有一个判定 `isCourseTask`**（taskMeta.ts），今日页分组、上课标签、月计划显示、周/月汇总、课程统计共用，不要在别处另写二级类型硬编码。
- **二级类型必须手动选**：新建任务 / 课程时切换一级分类后，二级类型置空，未选不允许保存（不再静默落到第一项）。
- **品牌图标**：统一为“打卡点阵”图标（`public/` 下 favicon / apple-touch-icon / PWA icon 全套，页面内 logo 复用 `/favicon.svg`），规范见 style.md §3。换图标须同步 bump `public/sw.js` 的 `VERSION`。
- **事项**：旅游、休闲、考试或比赛、其他（非学习但影响计划安排）。“其他”在今日页显示为“其他 · 提醒”；其他 / 休闲 / 旅游不计入“还剩 N 项”（2026-11-18）。
- **界面用语**（2026-11-18）：安排方式“单日 / 时段 / 每周几次 / 重复”，未完成处理“顺延至次日 / 保留在逾期区 / 到期结束”；只改显示，存储枚举不变。

### 9.1 显示与统计口径（原 `project-rules.md`，2026-11-25 并入本节）

- **月历只显示需要按日期看的安排**：课外班的上课、兴趣班的上课（钢琴课、游泳课、轮滑课和算作上课的自定义分类）、其他安排（旅游、休闲、考试或比赛、其他）。不显示学校作业、课外的作业 / 练习 / 听写 / 背诵、钢琴练习等每周练习、阅读计划；软删除的、取消的那一次、设了不在月历显示的也不显示。
- **统计口径**：时段作业在周 / 月汇总里按一项算一次；课程按指定范围内实际排到的次数算（取消 / 顺延的不算、顺延到的那天算）；旅游按实际天数算；考试或比赛按次数算；钢琴练习算练习、不算上课；取消的那一次不进当天和统计。
- **阶段（假期）**：只维护假期，没绑假期的任务算平时；阶段只用于“全部任务”的 平时 / 假期 / 全部 筛选和提前录入假期安排——**今日、月历不按阶段过滤**，以任务那天是否真的发生为准。
- **删除、完成和日志**：删除一律软删除，各页面默认不显示软删除的；全部任务里已完成默认只显示最近 30 天（只是显示限制，不删数据）；操作日志保留，记本机名称、设备类型和浏览器；JSON 备份保留完整历史，兼容旧分类、旧字段、旧名称（“课外 / 事项 / 临时事项”等）。
- **开发**：在原项目上增量改，不重建、不做无关重构；不提交 `.env*` 和任何真实密钥，前端代码、日志、截图、文档里都不写密钥。

**逾期区收哪些任务**（2026-11-13 补时段任务）：单日任务选“保留在逾期区”的过了那天没做完；时段（`dateRange`）任务过了截止日没做完（选“到期结束”的、以及“其他安排”如旅游不进）。补完当天出现在当天的“已完成”里。

任务落入假期范围可自动归该假期阶段：单日任务日期在假期内即归；有 startDate/endDate 的重复任务完整落在假期内才归；无 endDate 的长期任务不自动归假期。

---

## 10. 开发阶段总览（路线图）

按依赖顺序分三层，**先地基、再体验、后增值**。每张任务卡是独立单元，做哪个读哪张。

**第一层 · 地基**
- `TASK_01_realtime.md` — 实时自动同步（Supabase Realtime）★ 最优先
- `TASK_02_courses.md` — 课程库 + 学科分类可配置化（增量加表，非重构）

**第二层 · 体验**
- `TASK_03_quick_add.md` — 新建任务表单简化（快速添加 + 更多设置折叠）
- `TASK_04_calendar_mobile.md` — 月历手机端适配（文字截断修复 + 手势翻页）
- `TASK_05_visual.md` — 视觉/配色优化（含孩子正向反馈）

**第三层 · 增值**
- `TASK_06_multi_child.md` — 多孩子档案（**未做**，只是计划）
- `TASK_07_voice_input.md` — 语音输入 + AI 解析任务（**未做**，只是计划）
- `TASK_08_stats.md` — 习惯打卡月历（**已停用**：2026-11-25 换成统计 › 练习，卡里留作历史）
- `TASK_09_points.md` — 每周练习积分与零花钱（已上线，规则唯一依据）
- `TASK_10_ledger.md` — 记账（已上线，规则唯一依据）
- `TASK_11_single_occurrence.md` — 重复任务“只改这一次”（已上线，规则唯一依据）
- `TASK_12_lesson_packages.md` — 预付课时包（已上线，规则唯一依据）

**每张任务卡里都会标注：建议用哪个模型（省 Token）、是否依赖前置任务、验收标准。**

---

## 11. 模型选择速查（省 Token）

| 改动类型 | 用哪个模型 | 典型场景 |
|---|---|---|
| 大改 / 架构 / 新建数据流 | **Opus**（更聪明）| 实时同步、课程库建表与关联、语音解析链路 |
| 中等 / 单页面逻辑 | **Sonnet**（均衡）| 表单简化、月历适配、多档案切换 |
| 小改 / 纯样式 / 文案 | **Haiku 或 Sonnet**（便宜快）| 配色、间距、改标签文字、调图标 |

原则：**难的部分用强模型一次做对（返工比模型差价贵得多），机械的部分用便宜模型批量过。** 每张任务卡顶部会给出该任务的推荐模型。

---

## 12. 明确不做（当前边界）

短期不做：复杂权限系统、实时冲突合并、离线队列、AI 自动排课、大型 BI 报表、多家庭空间、商业化。英语听写系统保持独立，不合并进本项目数据库。

---

## 13. 待办清单（技术债）

- `task_occurrence_statuses` 表缺 `deleted_at` 列，跨设备删除 occurrence 目前无墓碑机制（pull 只增改不删，物理删除不会同步到其他设备的本地缓存）。中期如需此能力再做 schema 迁移；当前靠维护面板「对账清理本地缓存」手动对齐（2026-07-17 记）。
- `Task.month`（monthGoal 任务用）云端 `tasks` 表没有对应列，`taskToRow`/`rowToTask` 都不映射——不是"漏映射"而是"整体没接入云端"，monthGoal 任务的 month 字段云端模式下不同步。当前未见故障（monthGoal 使用面窄），如要接入需先加 schema 迁移（2026-07-19 排查 actualMinutes 云端漏映射时顺带发现）。
- **任务级 `actualMinutes` 不按天区分存储**：`Task.actualMinutes` 是任务本体单一字段（occurrence 表无 `actual_minutes` 列），`saveActualMinutes`（任务级）累加写本体、`TaskItem` 恒读 `task.actualMinutes`。因此 recurring（occurrence 类）任务在任何一天（含还没做的新一天）今日页都显示同一个本体累计值——用户实测"公文计算"多天显示同一个"实7m"。属数据模型问题（实际用时应按 occurrence 天存），**计划并入"计时器独立页面重新设计"那一轮一并解决，不单独修补**（2026-07-20 记）。

2026-07-17 代码审查遗留（P1/P2，文件位置为审查时行号）：

- ~~**P1** removePlanPeriod/removeCourse 的任务解绑（`taskRepository.ts:596/629` 的 `.modify`）不刷新 updatedAt，且 `cloudRepository.ts:735/772` 不把被解绑任务 upsert 上云 → 下次 pull 被 LWW（相等即覆盖）回滚，任务重新指向已删除的假期/课程。修法：modify 时带 updatedAt=now，云端包装层补 upsert 受影响任务。~~（2026-11-14 已修）
- ~~**P1** importBackup（`taskRepository.ts:797-815`）无 R1 清洗：任务 status/completedAt 原样导入、occurrence 行原样 bulkPut，旧备份会把 A 类脏数据灌回本地。修法：导入时按 isOccurrenceSchedule 清洗本体状态、过滤违规 occurrence 行。~~（2026-11-14 已修）
- ~~**P1** 云端模式下 importBackup（`cloudRepository.ts:801`）只写本地不上传，导入结果会被下次 pull 按 LWW 覆盖回云端状态。修法：导入完成后提示/强制执行一次全量上传。~~（2026-11-14 已修：导入后整体上传）
- ~~**P1** 手动「从云端下载」（`cloudDownload.ts:86-97`）是无条件 bulkPut 强覆盖，但代码注释自称"安全合并"，且按钮无警示 → 本地未同步修改会被静默回滚。修法：改注释、按钮加确认框说明会覆盖本地。~~（2026-11-14 已修）
- ~~**P2** exportBackup（`taskRepository.ts:791`）不含 courses 表，恢复备份后任务 courseId 悬空。~~（2026-11-14 已修：备份 version 8 含课程）
- **P2** remove 级联软删子任务但 restore（`taskRepository.ts:660`）只恢复本体不级联恢复子任务，行为不对称。

TASK_08 习惯打卡（2026-07-18 三步重构完成：数据层 → UI → 文档，最终规格见 `TASK_08_stats.md`）：

- ~~任务表单加「计入连续打卡」勾选项~~（已按最终形态改为**只在统计页「管理打卡项目」设置**，表单勾选框已移除；`supabase-migration-stats.sql` 与 `supabase-migration-streak-start.sql` 均已执行）。
- ~~复活卡、每日打卡项覆盖、休息日入口~~（复活卡与每日覆盖已随重构**废弃删除**；休息日入口已在统计页上线）。
- ~~**待确认后执行**：2 条存量任务缺 `streakStartDate` 回填~~（07-18 已回填；**07-19 家长在管理弹窗手动把全部 6 个打卡项目起点统一设为 2026-07-02，这是最终意图，后续会话勿再"纠正"回首次完成日**）。
- **P2** 管理弹窗候选只列重复类任务，但 `getHabitCalendars` 不限任务类型——若存量出现非重复类任务带 `enableStreak=true`，会"月历有卡但管理弹窗无法取消"。当前库中无此数据；收口方案：getHabitCalendars 同样限 `isOccurrenceSchedule`（2026-07-18 记）。
- ~~dailyRecurring/weeklyRecurring 的 `task.endDate` 与 `recurrence.endDate` 无校验联动，会不断产生死数据不一致（4b8110e8/16baeb12 类）~~（**2026-07-19 已实现**：`sanitizeTaskWrite` 写入时强制 `task.endDate` 镜像 `recurrence.endDate`（含清空），create/update 全覆盖，回归测试 18/19 锁住。存量 3 条陈旧 `task.endDate`（14d89f76 钢琴练习 / 4fe47ec3 FCE听写 / 78b72d1d 公文计算，recurrence 均为长期）对排期无影响，下次保存时自动清洗，无需手工处理）。
