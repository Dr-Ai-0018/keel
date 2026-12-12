import { SOVEREIGN_LABEL, actorName, agentInitials } from "../lib/labels";
import { useEffect, useId, useRef, useState } from "react";
import { motion, useReducedMotion } from "motion/react";
import { X } from "lucide-react";
import { toast } from "sonner";
import type { BoardItem, DivergencePayload, SovereignActionType } from "@keel/shared";
import { api } from "../lib/api";
import { society, useSociety } from "../store/society";

type Action = SovereignActionType;

/**
 * Docked under the divergence it concerns. Three first-class sovereign acts:
 * adopt a side, ask for another round, or run your own experiment while the
 * objections stay on record.
 */
export function DecisionTheater({ divergenceId, onClose }: { divergenceId: string; onClose: () => void }) {
  const item = useSociety((s) => s.items.get(divergenceId)) as BoardItem<DivergencePayload> | undefined;
  const agents = useSociety((s) => s.agents);
  const round = useSociety((s) => s.decisionRounds.get(divergenceId) ?? 1);
  const reduce = useReducedMotion();
  const headingId = useId();
  const noteId = useId();
  const [chosen, setChosen] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState<{ field: "option" | "note" | "submit"; text: string } | null>(null);
  const [pending, setPending] = useState<Action | null>(null);
  const firstOption = useRef<HTMLButtonElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    firstOption.current?.focus({ preventScroll: true });
  }, [divergenceId]);

  if (!item) return null;
  const options = Array.isArray(item.payload.options) ? item.payload.options : [];
  const resolved = item.status !== "active";

  const submit = async (action: Action) => {
    if (action === "adopt" && !chosen) {
      setError({ field: "option", text: "请选择要采纳的方案" });
      firstOption.current?.focus();
      return;
    }
    if (action !== "adopt" && !note.trim()) {
      setError({ field: "note", text: action === "debate" ? "请输入继续讨论的问题" : "请输入实验假设，实验任务将以此命名" });
      noteRef.current?.focus();
      return;
    }
    setError(null);
    setPending(action);
    try {
      await api.decide({
        divergenceId: item.id,
        action,
        chosenOptionId: action === "adopt" ? (chosen ?? undefined) : undefined,
        note: note.trim(),
      });
      society.refreshNow();
      const label = options.find((o) => o.id === chosen)?.label;
      toast.success(
        action === "adopt"
          ? `已采纳「${label}」，反对理由一并存档`
          : action === "debate"
            ? "已将追问发送给参与讨论的成员"
            : "已创建实验任务并保留反对意见",
      );
      onClose();
    } catch (err) {
      setError({ field: "submit", text: err instanceof Error ? err.message : "提交失败，请重试" });
    } finally {
      setPending(null);
    }
  };

  return (
    <motion.section
      role="dialog"
      aria-modal="false"
      aria-labelledby={headingId}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onClose();
        }
      }}
      className="panel absolute bottom-3 left-1/2 z-40 w-[min(760px,calc(100%-24px))] -translate-x-1/2"
      initial={reduce ? false : { opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      exit={reduce ? { opacity: 0 } : { opacity: 0, y: 16 }}
      transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
    >
      <header className="flex items-start gap-3 px-5 pt-4">
        <div className="min-w-0 flex-1">
          <div className="eyebrow">{resolved ? "已决定" : "待你决定"} · 第 {round} 轮</div>
          <h2 id={headingId} className="mt-0.5 text-[17px] leading-snug font-semibold">
            {item.title}
          </h2>
          {item.summary && <p className="mt-0.5 text-[13px] text-ink-2">{item.summary}</p>}
        </div>
        <button type="button" className="icon-btn -mr-2" aria-label="关闭决策面板" onClick={onClose}>
          <X size={16} strokeWidth={1.75} />
        </button>
      </header>

      {resolved ? (
        <p className="px-5 pt-3 pb-5 text-[13.5px] text-ink-2">
          此分歧已由{actorName(item.payload.resolution?.decidedBy)}
          {item.payload.resolution ? SOVEREIGN_LABEL[item.payload.resolution.action] : "解决"}。
        </p>
      ) : (
        <div className="px-5 pt-3 pb-4">
          <div role="radiogroup" aria-label="各方方案" aria-describedby={error?.field === "option" ? `${noteId}-opt-err` : undefined} className="grid gap-2 sm:grid-cols-2">
            {options.map((option, index) => {
              const agent = agents.find((a) => a.id === option.proposedBy);
              const selected = chosen === option.id;
              return (
                <button
                  key={option.id}
                  ref={index === 0 ? firstOption : undefined}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => {
                    setChosen(option.id);
                    if (error?.field === "option") setError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowRight" && event.key !== "ArrowDown" && event.key !== "ArrowLeft" && event.key !== "ArrowUp") return;
                    event.preventDefault();
                    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
                    const next = options[(index + step + options.length) % options.length]!;
                    setChosen(next.id);
                    (event.currentTarget.parentElement?.children[(index + step + options.length) % options.length] as HTMLElement | undefined)?.focus();
                  }}
                  className={`rounded-[10px] border p-3 text-left transition-colors duration-150 ${
                    selected ? "border-ink bg-surface ring-1 ring-ink" : "border-line bg-surface-muted hover:border-line-strong"
                  }`}
                >
                  <div className="flex items-center gap-2 text-[12px] text-ink-3">
                    <span className="grid size-5 place-items-center rounded-full border border-line-strong bg-surface text-[10px] font-medium text-ink-2">
                      {agent ? agentInitials(agent) : String.fromCharCode(65 + index)}
                    </span>
                    <span>{actorName(option.proposedBy, agents)} 提出</span>
                    <span
                      aria-hidden="true"
                      className={`ml-auto grid size-4 place-items-center rounded-full border ${selected ? "border-ink" : "border-line-strong"}`}
                    >
                      {selected && <span className="size-2 rounded-full bg-ink" />}
                    </span>
                  </div>
                  <div className="mt-1.5 text-[14px] font-medium">{option.label}</div>
                  {option.rationale && <p className="mt-0.5 text-[12.5px] leading-relaxed text-ink-2">{option.rationale}</p>}
                  {option.risks && option.risks.length > 0 && (
                    <p className="mt-1 text-[12px] text-attention">风险：{option.risks.join("；")}</p>
                  )}
                </button>
              );
            })}
          </div>
          {error?.field === "option" && (
            <p id={`${noteId}-opt-err`} className="mt-1.5 text-[12.5px] text-danger">
              {error.text}
            </p>
          )}

          <label htmlFor={noteId} className="mt-3 block text-[12.5px] text-ink-2">
            决策说明或实验假设 <span className="text-ink-3">（采纳时可不填）</span>
          </label>
          <textarea
            id={noteId}
            ref={noteRef}
            rows={2}
            value={note}
            onChange={(event) => {
              setNote(event.target.value);
              if (error?.field === "note") setError(null);
            }}
            aria-invalid={error?.field === "note"}
            aria-describedby={error?.field === "note" ? `${noteId}-err` : undefined}
            placeholder="例如：我理解包体的顾虑，但想先验证动画体验"
            className="field mt-1 resize-none"
          />
          {error?.field === "note" && (
            <p id={`${noteId}-err`} className="mt-1 text-[12.5px] text-danger">
              {error.text}
            </p>
          )}

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button type="button" className="btn btn-primary" disabled={pending !== null} onClick={() => void submit("adopt")}>
              {pending === "adopt" ? "提交中…" : "采纳所选方案"}
            </button>
            <button type="button" className="btn" disabled={pending !== null} onClick={() => void submit("debate")}>
              {pending === "debate" ? "提交中…" : "继续辩论一轮"}
            </button>
            <button type="button" className="btn" disabled={pending !== null} onClick={() => void submit("override_experiment")}>
              {pending === "override_experiment" ? "提交中…" : "坚持我的实验"}
            </button>
            <span className="ml-auto text-[12px] text-ink-3">任何选择都会保留反对理由</span>
          </div>
          {error?.field === "submit" && (
            <p role="alert" className="mt-2 text-[12.5px] text-danger">
              {error.text}
            </p>
          )}
        </div>
      )}
    </motion.section>
  );
}
