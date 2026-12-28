import { format } from "date-fns";
import { zhCN } from "date-fns/locale";
import { useState } from "react";
import type { TaskDisplay } from "../types/task";
import { fromDateKey } from "../utils/date";
import { dayAfter, followEndTime } from "../utils/occurrenceMove";
import { taskShortName } from "../utils/taskMeta";
import { Sheet } from "./Sheet";

export interface OccurrenceChange { date: string; startTime?: string; endTime?: string; note?: string }

const dayLabel = (date: string) => format(fromDateKey(date), "M月d日 EEE", { locale: zhCN });

/**
 * 只改这一次（TASK_11）：重复任务的某一次改日期、开始时间；结束时间按原时长跟着变，也可以手动改。
 * 和别的安排、学校作息时间重叠只提示（按钮变成“仍然保存”），不拦着。改过的那一次可以“恢复原时间”。
 * 只在 Mac（家长设备）上打开。
 */
export function OccurrenceEditDialog({ task, future = false, onSave, onRestore, checkConflicts, onClose }: {
  task: TaskDisplay;
  future?: boolean;
  onSave: (change: OccurrenceChange) => Promise<void>;
  onRestore?: () => Promise<void>;
  checkConflicts: (change: OccurrenceChange) => Promise<string[]>;
  onClose: () => void;
}) {
  const occurrenceDate = task.occurrenceDate!;
  const seriesStart = task.rescheduled ? task.originalStartTime : task.startTime ?? task.time;
  const seriesEnd = task.rescheduled ? task.originalEndTime : task.endTime;
  const [date, setDate] = useState(task.overrideDate ?? occurrenceDate);
  const [startTime, setStartTime] = useState(task.startTime ?? task.time ?? "");
  const [endTime, setEndTime] = useState(task.endTime ?? "");
  const [endTouched, setEndTouched] = useState(false);
  const [note, setNote] = useState(task.overrideNote ?? "");
  const [warnings, setWarnings] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  // 改了任何一项，之前的冲突提示作废，重新检查
  const edited = <T,>(set: (value: T) => void) => (value: T) => { set(value); setWarnings(null); setError(""); };
  const changeStart = (value: string) => {
    edited(setStartTime)(value);
    if (!endTouched) setEndTime(followEndTime(value, seriesStart, seriesEnd) ?? endTime);
  };

  const change = (): OccurrenceChange => ({ date, startTime: startTime || undefined, endTime: startTime ? endTime || undefined : undefined, note: note.trim() || undefined });
  const save = async () => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return setError("请选一个日期");
    if (future && !startTime) return setError("请填写开始时间");
    if (startTime && endTime && endTime <= startTime) return setError("结束时间要晚于开始时间");
    setSaving(true);
    setError("");
    try {
      if (warnings === null && startTime) {
        const found = await checkConflicts(change());
        if (found.length) { setWarnings(found); setSaving(false); return; }
      }
      await onSave(change());
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "保存失败，请重试");
      setSaving(false);
    }
  };
  const restore = async () => {
    if (!onRestore) return;
    setSaving(true);
    try { await onRestore(); onClose(); } catch (reason) { setError(reason instanceof Error ? reason.message : "恢复失败，请重试"); setSaving(false); }
  };

  const choices = [{ label: "前一天", date: dayAfter(occurrenceDate, -1) }, { label: "原来那天", date: occurrenceDate }, { label: "后一天", date: dayAfter(occurrenceDate, 1) }];
  const chip = (active: boolean) => `min-h-11 rounded-lg px-2 text-sm font-semibold transition-colors ${active ? "bg-primary text-white" : "bg-white text-ink ring-1 ring-inset ring-ink/10 hover:bg-mint/40"}`;
  const input = "mt-1.5 block min-h-11 w-full rounded-lg border border-ink/15 bg-white px-3 text-sm font-normal text-ink";
  const seriesTime = seriesStart ? `${seriesStart}${seriesEnd ? `–${seriesEnd}` : ""}` : "";

  return (
    <Sheet title={`${future ? "从这一次起改时间" : "只改这一次"} · ${taskShortName(task)}`}
      description={future
        ? `从${dayLabel(occurrenceDate)}${date !== occurrenceDate ? `（已挪到${dayLabel(date)}）` : ""}这次起生效。之前的时间和以后单独调过的安排都保留。`
        : `原定 ${dayLabel(occurrenceDate)}${seriesTime ? ` ${seriesTime}` : ""}，其他日子不变。`} onClose={onClose}>
      {!future && <><div className="grid grid-cols-3 gap-2">
        {choices.map((choice) => (
          <button key={choice.label} type="button" onClick={() => edited(setDate)(choice.date)} className={chip(date === choice.date)}>
            <span className="block leading-5">{choice.label}</span>
            <span className={`block text-[13px] font-medium leading-4 ${date === choice.date ? "text-white/80" : "text-muted"}`}>{format(fromDateKey(choice.date), "M/d EEE", { locale: zhCN })}</span>
          </button>
        ))}
      </div>
      <label className="mt-3 block text-[13px] font-semibold text-muted">日期
        <input type="date" value={date} onChange={(event) => edited(setDate)(event.target.value)} className={input} />
      </label></>}
      <div className="mt-3 grid grid-cols-2 gap-2">
        <label className="block text-[13px] font-semibold text-muted">开始
          <input type="time" value={startTime} onChange={(event) => changeStart(event.target.value)} className={input} />
        </label>
        <label className="block text-[13px] font-semibold text-muted">结束
          <input type="time" value={endTime} disabled={!startTime} onChange={(event) => { setEndTouched(true); edited(setEndTime)(event.target.value); }} className={`${input} disabled:opacity-50`} />
        </label>
      </div>
      {!future && <label className="mt-3 block text-[13px] font-semibold text-muted">说明（可选）
        <input value={note} onChange={(event) => edited(setNote)(event.target.value)} placeholder="例如：老师调课" className={input} />
      </label>}
      {future && <p className="mt-3 text-[13px] text-muted">上课日期不变。保存时只检查本次的时间冲突。</p>}
      {warnings && (
        <div role="alert" className="mt-3 rounded-lg bg-amber-50 px-3 py-2.5 text-[13px] leading-5 text-amber-800">
          <p className="font-semibold">时间有重叠：</p>
          {warnings.map((text) => <p key={text}>{text}</p>)}
        </div>
      )}
      {error && <p role="alert" className="mt-3 text-sm text-rose-700">{error}</p>}
      <div className="mt-5 flex gap-2">
        {!future && onRestore && task.rescheduled
          ? <button type="button" onClick={restore} disabled={saving} className="min-h-11 flex-1 rounded-lg border border-ink/10 bg-white text-sm font-semibold text-primary disabled:opacity-50">恢复原时间</button>
          : <button type="button" onClick={onClose} className="min-h-11 flex-1 rounded-lg border border-ink/10 bg-white text-sm text-muted">取消</button>}
        <button type="button" onClick={save} disabled={saving} className="min-h-11 flex-[2] rounded-lg bg-primary text-sm font-semibold text-white disabled:opacity-50">{saving ? "保存中…" : warnings ? "仍然保存" : future ? "保存本次及以后" : "保存这一次"}</button>
      </div>
    </Sheet>
  );
}
