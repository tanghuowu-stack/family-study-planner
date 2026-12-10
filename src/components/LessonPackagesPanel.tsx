import { Minus, Plus, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { db } from "../data/db";
import { loadLessonPackages, peekLessonPackages, updateLessonPackages } from "../data/lessonPackageRepository";
import type { Task, TaskOccurrenceStatus } from "../types/task";
import { formatCompactDate, todayKey } from "../utils/date";
import {
  addAdjustment, addCourse, addPackage, deleteCourse, deletePackage, editAdjustment, editCourse, editPackage, lastLessonDate, recordedSince, revokeAdjustment,
  seriesCandidates, summarizeCourse, validateAdjustment, validateCourse, validatePackage, visibleCourses,
  type CourseSummary, type LessonAdjustment, type LessonCourse, type LessonPackage, type LessonPackageData, type PackageInput,
} from "../utils/lessonPackages";
import { taskShortName } from "../utils/taskMeta";
import { Sheet } from "./Sheet";

/**
 * 统计 › 课时（TASK_12，只在 Mac 上有）：每门课一张卡片——剩余几节、进度条、大约哪天上完；
 * 点开看每个包、扣课明细（和机构对账），登记 / 续费 / 调整 / 修改都在这里。
 */

const primaryButton = "min-h-11 rounded-lg bg-primary px-4 text-sm font-bold text-white disabled:opacity-40";
const secondaryButton = "min-h-11 rounded-lg border border-ink/10 bg-white px-4 text-sm font-semibold text-muted hover:text-ink";
const inputClass = "min-h-11 w-full rounded-lg border border-ink/15 bg-white px-3.5 text-base text-ink outline-none focus:border-primary";
const labelClass = "block text-[13px] font-semibold text-muted";

const newId = () => crypto.randomUUID();
const nowIso = () => new Date().toISOString();
const WEEKDAY = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const shortDate = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
const withWeekday = (date: string) => `${shortDate(date)} ${WEEKDAY[new Date(`${date}T00:00:00`).getDay()]}`;

/** 系列一行说明：“周三 16:00 · 9/1 起” */
function seriesDetail(task: Task): string {
  const days = (task.recurrence?.frequency === "daily" ? ["每天"] : (task.recurrence?.weekdays ?? task.rangeWeekdays ?? []).slice().sort().map((day) => WEEKDAY[day])).join("、");
  const start = task.recurrence?.startDate ?? task.startDate;
  const end = task.recurrence?.endDate ?? task.endDate;
  const range = start && end ? `${shortDate(start)}–${shortDate(end)}` : start ? `${shortDate(start)} 起` : "";
  return [days, task.startTime, range].filter(Boolean).join(" · ");
}

type Dialog =
  | { type: "course"; course?: LessonCourse }
  | { type: "detail"; courseId: string }
  | { type: "package"; courseId: string; pkg?: LessonPackage }
  | { type: "adjust"; courseId: string; adjustment?: LessonAdjustment };

export function LessonPackagesPanel({ refreshKey }: { refreshKey: number }) {
  const [data, setData] = useState<LessonPackageData>(peekLessonPackages);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [occurrences, setOccurrences] = useState<TaskOccurrenceStatus[]>([]);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [notice, setNotice] = useState("");
  const today = todayKey();
  useEffect(() => {
    void Promise.all([db.tasks.toArray(), db.taskOccurrenceStatuses.toArray()]).then(([allTasks, rows]) => { setTasks(allTasks); setOccurrences(rows); });
    void loadLessonPackages().then(setData);
  }, [refreshKey]);
  const summaries = useMemo(() => (tasks ? visibleCourses(data).map((course) => summarizeCourse(course, data, tasks, occurrences, today)) : []), [data, tasks, occurrences, today]);
  if (!tasks) return null;

  const save = async (update: (current: LessonPackageData) => LessonPackageData, done: string) => {
    const result = await updateLessonPackages(update);
    setData(result.data);
    setNotice(result.synced ? done : `${done}（只存在这台电脑上，联网后会自动补传）`);
    window.setTimeout(() => setNotice(""), 2600);
  };
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const detail = dialog?.type === "detail" ? summaries.find((item) => item.course.id === dialog.courseId) : undefined;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mb-3 flex items-center justify-between gap-3">
        <p className="text-[13px] text-muted">{summaries.length ? `${summaries.length} 门课` : ""}</p>
        <button type="button" onClick={() => setDialog({ type: "course" })} className={`${primaryButton} inline-flex items-center gap-1.5`}><Plus className="h-4 w-4" />登记课时包</button>
      </div>
      {notice && <p role="status" className="mb-3 rounded-lg bg-mint/60 px-3 py-2 text-[13px] font-semibold text-primary">{notice}</p>}
      {!summaries.length
        ? <div className="surface p-6 text-center text-sm text-muted">还没有登记课时包</div>
        : <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{summaries.map((summary) => <CourseCard key={summary.course.id} summary={summary} onOpen={() => setDialog({ type: "detail", courseId: summary.course.id })} />)}</div>}

      {dialog?.type === "course" && <CourseDialog course={dialog.course} tasks={tasks} occurrences={occurrences} today={today} onClose={() => setDialog(null)}
        onSave={async (input, pkg) => {
          if (dialog.course) {
            const id = dialog.course.id;
            await save((current) => editCourse(current, id, input, nowIso()), "已保存");
            setDialog({ type: "detail", courseId: id });
          } else {
            await save((current) => addCourse(current, input, pkg!, { course: newId(), pkg: newId() }, nowIso()), "已登记");
            setDialog(null);
          }
        }}
        onDelete={dialog.course ? async () => { const id = dialog.course!.id; await save((current) => deleteCourse(current, id, nowIso()), "已删除这门课"); setDialog(null); } : undefined} />}
      {dialog?.type === "detail" && detail && <DetailDialog summary={detail} taskById={taskById} onClose={() => setDialog(null)}
        onEditCourse={() => setDialog({ type: "course", course: detail.course })}
        onAddPackage={() => setDialog({ type: "package", courseId: detail.course.id })}
        onEditPackage={(pkg) => setDialog({ type: "package", courseId: detail.course.id, pkg })}
        onAdjust={(adjustment) => setDialog({ type: "adjust", courseId: detail.course.id, adjustment })}
        onRevoke={(adjustment) => void save((current) => revokeAdjustment(current, adjustment.id, nowIso()), "已撤回调整")} />}
      {dialog?.type === "package" && (() => {
        const course = data.courses.find((item) => item.id === dialog.courseId);
        if (!course) return null;
        const back = () => setDialog({ type: "detail", courseId: course.id });
        const earliestOther = data.packages.filter((item) => item.courseId === course.id && !item.deletedAt && item.id !== dialog.pkg?.id).map((item) => item.purchaseDate).sort()[0];
        return <PackageDialog course={course} pkg={dialog.pkg} earliestOther={earliestOther} tasks={tasks} occurrences={occurrences} today={today} onClose={back}
          onSave={async (input) => {
            await save((current) => (dialog.pkg ? editPackage(current, dialog.pkg.id, input, nowIso()) : addPackage(current, course.id, input, newId(), nowIso())), dialog.pkg ? "已保存" : "已续费");
            back();
          }}
          onDelete={dialog.pkg ? async () => { await save((current) => deletePackage(current, dialog.pkg!.id, nowIso()), "已删除这个包"); back(); } : undefined} />;
      })()}
      {dialog?.type === "adjust" && <AdjustDialog adjustment={dialog.adjustment} today={today} onClose={() => setDialog({ type: "detail", courseId: dialog.courseId })}
        onSave={async (input) => {
          await save((current) => (dialog.adjustment ? editAdjustment(current, dialog.adjustment.id, input, nowIso()) : addAdjustment(current, dialog.courseId, input, newId(), nowIso())), "已记下调整");
          setDialog({ type: "detail", courseId: dialog.courseId });
        }} />}
    </div>
  );
}

const warn = (summary: CourseSummary) => summary.status === "low" || summary.status === "empty" || summary.status === "over";

function statusText(summary: CourseSummary): string {
  if (summary.status === "over") return `超出 ${-summary.remaining} 节，续费后自动扣`;
  if (summary.status === "empty") return "已用完，该续费了";
  if (summary.status === "low") return "快用完了，该续费了";
  return "";
}

function CourseCard({ summary, onOpen }: { summary: CourseSummary; onOpen: () => void }) {
  const { course, remaining, total, used, finishDate, scheduleEnd } = summary;
  const percent = total > 0 ? Math.min(100, Math.max(0, (used / total) * 100)) : 100;
  return (
    <button type="button" onClick={onOpen} data-testid="lesson-card" className="surface block w-full p-4 text-left transition hover:border-ink/20">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="truncate text-base font-semibold text-ink">{course.name}</h3>
        {course.perLesson > 1 && <span className="shrink-0 text-[13px] text-muted">每次扣 {course.perLesson} 节</span>}
      </div>
      <p className="mt-2 flex items-baseline gap-2">
        <span className={`text-[28px] font-bold leading-none tabular-nums ${warn(summary) ? "text-amber-800" : "text-ink"}`}>{remaining < 0 ? `超出 ${-remaining}` : `剩余 ${remaining}`}</span>
        <span className="text-[13px] text-muted">节</span>
      </p>
      <p className="mt-1.5 text-[13px] tabular-nums text-muted">共 {total} · 已上 {used}</p>
      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-ink/[0.07]"><div className={`h-full rounded-full ${warn(summary) ? "bg-amber-500" : "bg-primary"}`} style={{ width: `${percent}%` }} /></div>
      <div className="mt-2.5 flex min-h-6 flex-wrap items-center gap-2 text-[13px]">
        {warn(summary) && <span className="rounded-md bg-sun/35 px-2 py-0.5 font-semibold text-amber-800">{statusText(summary)}</span>}
        {finishDate && <span className="text-muted">大约 {formatCompactDate(finishDate)}上完</span>}
        {scheduleEnd && <span className="text-muted">课排到 {formatCompactDate(scheduleEnd.date)}，到时还剩 {scheduleEnd.left} 节</span>}
      </div>
    </button>
  );
}

function DetailDialog({ summary, taskById, onClose, onEditCourse, onAddPackage, onEditPackage, onAdjust, onRevoke }: {
  summary: CourseSummary; taskById: Map<string, Task>; onClose: () => void; onEditCourse: () => void; onAddPackage: () => void;
  onEditPackage: (pkg: LessonPackage) => void; onAdjust: (adjustment?: LessonAdjustment) => void; onRevoke: (adjustment: LessonAdjustment) => void;
}) {
  const { course, packages, events } = summary;
  const packageNo = new Map(packages.map((item, index) => [item.pkg.id, index + 1]));
  const packageLabel = (ids: string[]) => ids.map((id) => `第 ${packageNo.get(id)} 包`).join("、");
  const [revoking, setRevoking] = useState<string | null>(null);
  return (
    <Sheet title={course.name} description={`剩余 ${summary.remaining} 节 · 关联 ${course.seriesIds.length} 个重复任务 · 每次扣 ${course.perLesson} 节`} onClose={onClose} wide>
      <div className="space-y-4">
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={onAddPackage} className={primaryButton}>续费</button>
          <button type="button" onClick={() => onAdjust()} className={secondaryButton}>调整节数</button>
          <button type="button" onClick={onEditCourse} className={secondaryButton}>课程设置</button>
        </div>
        <section>
          <h4 className="mb-1.5 text-[13px] font-semibold text-muted">课时包</h4>
          <ul className="divide-y divide-ink/[0.07] rounded-lg bg-white">
            {packages.map((item, index) => (
              <li key={item.pkg.id}>
                <button type="button" onClick={() => onEditPackage(item.pkg)} className="flex min-h-12 w-full items-center gap-3 px-3 py-2 text-left hover:bg-stone-50">
                  <span className="min-w-0 flex-1">
                    <span className="block text-[15px] font-semibold text-ink">第 {index + 1} 包 · {shortDate(item.pkg.purchaseDate)} 买 {item.pkg.lessons} 节</span>
                    <span className="block truncate text-[13px] text-muted">{[item.pkg.usedBefore ? `开始记录前已上 ${item.pkg.usedBefore} 节` : "", item.pkg.note ?? ""].filter(Boolean).join(" · ") || "点这里修改"}</span>
                  </span>
                  <span className={`shrink-0 text-[13px] font-semibold tabular-nums ${item.usedUp ? "text-muted" : "text-primary"}`}>{item.usedUp ? "已用完" : `剩 ${item.remaining}`}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
        <section>
          <h4 className="mb-1.5 text-[13px] font-semibold text-muted">扣课明细 · {summary.lessonCount} 次上课</h4>
          {!events.length ? <p className="rounded-lg bg-white px-3 py-3 text-[13px] text-muted">还没有扣过课</p> : (
            <ul className="divide-y divide-ink/[0.07] rounded-lg bg-white" data-testid="lesson-events">
              {[...events].reverse().map((event) => {
                const task = event.taskId ? taskById.get(event.taskId) : undefined;
                const adjustment = event.adjustment;
                const key = adjustment ? adjustment.id : `${event.taskId}:${event.occurrenceDate}`;
                return (
                  <li key={key} className="flex min-h-11 items-center gap-3 px-3 py-2 text-[14px]">
                    <span className="w-20 shrink-0 tabular-nums text-muted">{withWeekday(event.date)}</span>
                    <span className="min-w-0 flex-1">
                      {adjustment
                        ? <span className="text-ink">调整 · {adjustment.reason}</span>
                        : <span className="text-ink">上课{task ? ` · ${taskShortName(task)}` : ""}</span>}
                      <span className="block text-[13px] text-muted">
                        {[event.occurrenceDate && event.occurrenceDate !== event.date ? `原定 ${shortDate(event.occurrenceDate)}` : "", event.seriesDeleted ? "任务已删除" : "",
                          event.over ? "超出，续费后自动扣" : event.packageIds.length ? (event.change > 0 ? `加到${packageLabel(event.packageIds)}` : `扣${packageLabel(event.packageIds)}`) : ""].filter(Boolean).join(" · ")}
                      </span>
                    </span>
                    <span className={`shrink-0 font-semibold tabular-nums ${event.change > 0 ? "text-primary" : "text-ink"}`}>{event.change > 0 ? `+${event.change}` : `−${-event.change}`}</span>
                    {adjustment && (revoking === adjustment.id
                      ? <span className="flex shrink-0 gap-1"><button type="button" onClick={() => { setRevoking(null); onRevoke(adjustment); }} className="min-h-9 rounded-lg px-2 text-[13px] font-bold text-rose-700 ring-1 ring-inset ring-rose-200">确定撤回</button><button type="button" onClick={() => setRevoking(null)} className="min-h-9 rounded-lg px-2 text-[13px] text-muted">不撤</button></span>
                      : <span className="flex shrink-0 gap-1"><button type="button" onClick={() => onAdjust(adjustment)} className="min-h-9 rounded-lg px-2 text-[13px] text-muted hover:bg-stone-50 hover:text-ink">改</button><button type="button" aria-label="撤回这条调整" title="撤回" onClick={() => setRevoking(adjustment.id)} className="flex min-h-9 items-center rounded-lg px-2 text-muted hover:bg-stone-50 hover:text-ink"><RotateCcw className="h-4 w-4" /></button></span>)}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </Sheet>
  );
}

function NumberStepper({ label, value, onChange, min, unit = "节" }: { label: string; value: number; onChange: (value: number) => void; min: number; unit?: string }) {
  return (
    <label className={labelClass}>{label}
      <span className="mt-1 flex items-center gap-2">
        <button type="button" aria-label={`${label}减一`} onClick={() => onChange(Math.max(min, value - 1))} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-white text-ink ring-1 ring-inset ring-ink/10"><Minus className="h-4 w-4" /></button>
        <input value={Number.isFinite(value) ? String(value) : ""} onChange={(event) => onChange(event.target.value.trim() === "" ? Number.NaN : Number(event.target.value))} inputMode="numeric" aria-label={label} className={`${inputClass} text-center tabular-nums`} />
        <button type="button" aria-label={`${label}加一`} onClick={() => onChange((Number.isFinite(value) ? value : min - 1) + 1)} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-white text-ink ring-1 ring-inset ring-ink/10"><Plus className="h-4 w-4" /></button>
        <span className="shrink-0 text-sm font-semibold text-muted">{unit}</span>
      </span>
    </label>
  );
}

function DeleteButton({ label, onDelete }: { label: string; onDelete: () => Promise<void> }) {
  const [confirm, setConfirm] = useState(false);
  return confirm
    ? <div className="flex gap-2"><button type="button" onClick={() => void onDelete()} className="min-h-11 flex-1 rounded-lg bg-white text-sm font-bold text-rose-700 ring-1 ring-inset ring-rose-200">确定删掉</button><button type="button" onClick={() => setConfirm(false)} className="min-h-11 rounded-lg px-4 text-sm font-semibold text-muted hover:bg-white">不删</button></div>
    : <button type="button" onClick={() => setConfirm(true)} className="min-h-11 w-full rounded-lg text-sm font-semibold text-rose-700 hover:bg-white">{label}</button>;
}

/** 包的几个字段（登记新课时和续费、修改包共用） */
function PackageFields({ value, onChange, seriesIds, tasks, occurrences }: { value: PackageInput; onChange: (value: PackageInput) => void; seriesIds: string[]; tasks: Task[]; occurrences: TaskOccurrenceStatus[] }) {
  const recorded = value.purchaseDate && seriesIds.length ? recordedSince(seriesIds, value.purchaseDate, tasks, occurrences) : 0;
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2">
        <label className={labelClass}>购买日期<input type="date" value={value.purchaseDate} onChange={(event) => onChange({ ...value, purchaseDate: event.target.value })} className={`${inputClass} mt-1`} /></label>
        <NumberStepper label="节数" value={value.lessons} min={1} onChange={(lessons) => onChange({ ...value, lessons })} />
      </div>
      <NumberStepper label="开始记录前已上（可以不填）" value={value.usedBefore} min={0} onChange={(usedBefore) => onChange({ ...value, usedBefore })} />
      {recorded > 0 && <p data-testid="recorded-since" className="rounded-lg bg-sun/20 px-3 py-2 text-[13px] leading-5 text-amber-900">系统里从 {shortDate(value.purchaseDate)} 起已经记了 {recorded} 次完成，会自动扣；上面只填没记在系统里的。</p>}
      <label className={labelClass}>备注（可以不写）<input value={value.note ?? ""} maxLength={60} onChange={(event) => onChange({ ...value, note: event.target.value })} className={`${inputClass} mt-1`} /></label>
    </div>
  );
}

function CourseDialog({ course, tasks, occurrences, today, onClose, onSave, onDelete }: {
  course?: LessonCourse; tasks: Task[]; occurrences: TaskOccurrenceStatus[]; today: string; onClose: () => void;
  onSave: (input: { name: string; seriesIds: string[]; perLesson: number }, pkg?: PackageInput) => Promise<void>; onDelete?: () => Promise<void>;
}) {
  const [name, setName] = useState(course?.name ?? "");
  const [seriesIds, setSeriesIds] = useState<string[]>(course?.seriesIds ?? []);
  const [perLesson, setPerLesson] = useState(course?.perLesson ?? 1);
  const [pkg, setPkg] = useState<PackageInput>({ purchaseDate: today, lessons: 20, usedBefore: 0, note: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const candidates = seriesCandidates(tasks, name);
  const toggle = (id: string) => setSeriesIds(seriesIds.includes(id) ? seriesIds.filter((item) => item !== id) : [...seriesIds, id]);
  const pick = (task: Task) => { toggle(task.id); if (!name.trim()) setName(taskShortName(task)); };
  const submit = async () => {
    const input = { name, seriesIds, perLesson };
    const message = validateCourse(input) || (course ? "" : validatePackage(pkg));
    if (message) { setError(message); return; }
    setBusy(true);
    try { await onSave(input, course ? undefined : pkg); } finally { setBusy(false); }
  };
  return (
    <Sheet title={course ? "课程设置" : "登记课时包"} onClose={onClose} wide>
      <div className="space-y-3">
        <fieldset>
          <legend className={labelClass}>关联的重复任务（可以选几个，以防重建过）</legend>
          {!candidates.length ? <p className="mt-1 rounded-lg bg-white px-3 py-3 text-[13px] text-muted">还没有重复的上课任务，先在计划里建好再来登记</p> : (
            <ul className="mt-1 max-h-60 divide-y divide-ink/[0.07] overflow-y-auto rounded-lg bg-white" data-testid="series-list">
              {candidates.map((task) => {
                const checked = seriesIds.includes(task.id);
                const last = task.deletedAt ? lastLessonDate(task.id, occurrences) : undefined;
                return (
                  <li key={task.id}>
                    <label className={`flex min-h-12 cursor-pointer items-center gap-3 px-3 py-2 ${task.deletedAt ? "text-stone-400" : "text-ink"}`}>
                      <input type="checkbox" checked={checked} onChange={() => pick(task)} className="h-5 w-5 shrink-0 accent-[#2B7656]" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[15px] font-semibold">{taskShortName(task)}</span>
                        <span className="block truncate text-[13px] text-muted">{task.deletedAt ? `已删除${last ? ` · 最后一次 ${shortDate(last)}` : ""}` : seriesDetail(task) || "重复"}</span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
        </fieldset>
        <label className={labelClass}>课程名称<input value={name} maxLength={20} onChange={(event) => setName(event.target.value)} placeholder="例如：钢琴课" className={`${inputClass} mt-1`} /></label>
        <NumberStepper label="每次扣几节" value={perLesson} min={1} onChange={setPerLesson} />
        {course && <p className="text-[13px] text-muted">改了“每次扣几节”，以前上过的也按新的重新算；只是某几次不一样，用“调整节数”。</p>}
        {!course && <PackageFields value={pkg} onChange={setPkg} seriesIds={seriesIds} tasks={tasks} occurrences={occurrences} />}
        {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-[13px] text-rose-700">{error}</p>}
        <button type="button" disabled={busy} onClick={() => void submit()} className={`${primaryButton} w-full`}>保存</button>
        {onDelete && <DeleteButton label="删除这门课" onDelete={onDelete} />}
      </div>
    </Sheet>
  );
}

function PackageDialog({ course, pkg, earliestOther, tasks, occurrences, today, onClose, onSave, onDelete }: {
  course: LessonCourse; pkg?: LessonPackage; earliestOther?: string; tasks: Task[]; occurrences: TaskOccurrenceStatus[]; today: string; onClose: () => void;
  onSave: (input: PackageInput) => Promise<void>; onDelete?: () => Promise<void>;
}) {
  const [value, setValue] = useState<PackageInput>(pkg ? { purchaseDate: pkg.purchaseDate, lessons: pkg.lessons, usedBefore: pkg.usedBefore, note: pkg.note ?? "" } : { purchaseDate: today, lessons: 20, usedBefore: 0, note: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    const message = validatePackage(value);
    if (message) { setError(message); return; }
    setBusy(true);
    try { await onSave(value); } finally { setBusy(false); }
  };
  return (
    <Sheet title={pkg ? `修改 · ${course.name}` : `续费 · ${course.name}`} description={pkg ? undefined : "旧包用完多出来的会自动从这个包扣"} onClose={onClose}>
      <div className="space-y-3">
        {/* 只有最早的那个包需要提醒“系统里已记的会自动扣”；续费的包这些课已经从旧包扣了 */}
        <PackageFields value={value} onChange={setValue} seriesIds={!earliestOther || value.purchaseDate < earliestOther ? course.seriesIds : []} tasks={tasks} occurrences={occurrences} />
        {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-[13px] text-rose-700">{error}</p>}
        <button type="button" disabled={busy} onClick={() => void submit()} className={`${primaryButton} w-full`}>保存</button>
        {onDelete && <DeleteButton label="删除这个包" onDelete={onDelete} />}
      </div>
    </Sheet>
  );
}

const REASONS: { text: string; delta: -1 | 1 }[] = [{ text: "请假照扣", delta: -1 }, { text: "补课不扣", delta: 1 }, { text: "赠送", delta: 1 }];

function AdjustDialog({ adjustment, today, onClose, onSave }: { adjustment?: LessonAdjustment; today: string; onClose: () => void; onSave: (input: { date: string; delta: number; reason: string }) => Promise<void> }) {
  const [negative, setNegative] = useState(adjustment ? adjustment.delta < 0 : true);
  const [amount, setAmount] = useState(adjustment ? Math.abs(adjustment.delta) : 1);
  const [date, setDate] = useState(adjustment?.date ?? today);
  const [reason, setReason] = useState(adjustment?.reason ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    const input = { date, delta: (negative ? -1 : 1) * amount, reason };
    const message = validateAdjustment(input);
    if (message) { setError(message); return; }
    setBusy(true);
    try { await onSave(input); } finally { setBusy(false); }
  };
  return (
    <Sheet title={adjustment ? "修改调整" : "调整节数"} onClose={onClose}>
      <div className="space-y-3">
        <div className="flex flex-wrap gap-1.5">{REASONS.map((item) => <button key={item.text} type="button" onClick={() => { setReason(item.text); setNegative(item.delta < 0); }} className={`min-h-9 rounded-lg px-3 text-[13px] font-semibold ${reason === item.text ? "bg-primary text-white" : "bg-white text-muted ring-1 ring-inset ring-ink/10"}`}>{item.text}</button>)}</div>
        <div className="inline-flex gap-1.5">{[true, false].map((value) => <button key={String(value)} type="button" onClick={() => setNegative(value)} className={`min-h-11 rounded-lg px-4 text-sm font-semibold ${negative === value ? "bg-primary text-white" : "bg-white text-muted ring-1 ring-inset ring-ink/10"}`}>{value ? "少几节" : "多几节"}</button>)}</div>
        <NumberStepper label="节数" value={amount} min={1} onChange={setAmount} />
        <label className={labelClass}>日期<input type="date" value={date} onChange={(event) => setDate(event.target.value)} className={`${inputClass} mt-1`} /></label>
        <label className={labelClass}>原因<input value={reason} maxLength={40} onChange={(event) => setReason(event.target.value)} placeholder="必须写" className={`${inputClass} mt-1`} /></label>
        {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-[13px] text-rose-700">{error}</p>}
        <button type="button" disabled={busy} onClick={() => void submit()} className={`${primaryButton} w-full`}>保存</button>
      </div>
    </Sheet>
  );
}
