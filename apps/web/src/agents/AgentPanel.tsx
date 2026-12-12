import { useId,useMemo,useState } from "react";
import { toast } from "sonner";
import { useUi } from "../app/ui";
import { api,errorText } from "../lib/api";
import { OWNER_STATE_LABEL,actorName,agentInitials,describeEvent,relativeTime } from "../lib/labels";
import { useSociety } from "../store/society";
import { Field,Sheet } from "../ui/Sheet";

/** Bypass the secretary: see what a member is doing and call on it directly. */
export function AgentPanel({ agentId, onClose }: { agentId: string; onClose: () => void }) {
  const ui = useUi();
  const agents = useSociety((s) => s.agents);
  const items = useSociety((s) => s.items);
  const events = useSociety((s) => s.events);
  const running = useSociety((s) => s.running);
  const agent = agents.find((a) => a.id === agentId);
  const promptId = useId();
  const [prompt, setPrompt] = useState("");
  const [withSlice, setWithSlice] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const slice = useMemo(
    () => [...items.values()].find((item) => item.owner === agentId && item.status === "active"),
    [items, agentId],
  );
  const recent = useMemo(
    () =>
      events
        .filter((event) => event.actor === agentId && event.kind !== "run.output")
        .slice(-3)
        .reverse(),
    [events, agentId],
  );

  if (!agent) return null;
  const run = running[agentId];
  const name = actorName(agent.id) === agent.id ? agent.name : actorName(agent.id);

  const send = async () => {
    if (!prompt.trim()) {
      setError("请输入指令内容");
      return;
    }
    setError(null);
    setSending(true);
    const text = prompt.trim();
    setPrompt("");
    toast(`已发送指令给 ${name}`, { description: "运行结果会出现在项目看板中" });
    try {
      const answer = await api.invoke(agent.id, text, withSlice ? slice?.id : undefined);
      if (answer.kind === "started") toast(answer.queued ? `${name} 正忙，已排队` : `${name} 开始运行`, { description: "进度会出现在项目看板中" });
      else if (answer.result.ok) toast.success(`${name} 已回复`, { description: answer.result.output.slice(0, 140) });
      else toast.error(`${name} 运行失败`, { description: answer.result.error });
    } catch (err) {
      toast.error(errorText(err, "发送指令失败"));
    } finally {
      setSending(false);
    }
  };

  return (
    <Sheet
      side="left"
      onClose={onClose}
      width={360}
      eyebrow={
        <>
          <span className="grid size-5 place-items-center rounded-full border border-line-strong text-meta font-semibold text-ink">
            {agentInitials(agent)}
          </span>
          成员 · {agent.adapter}
        </>
      }
      title={name}
      footer={
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <label htmlFor={promptId} className="text-body font-medium">
            直接向成员发送指令
          </label>
          <textarea
            id={promptId}
            rows={3}
            value={prompt}
            onChange={(event) => {
              setPrompt(event.target.value);
              if (error) setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void send();
            }}
            aria-invalid={Boolean(error)}
            placeholder="这个调度为什么要设跳数上限？"
            className="field mt-1.5 resize-none"
          />
          {error && <p className="mt-1 text-body text-danger">{error}</p>}
          <div className="mt-2 flex items-center gap-2">
            {slice && (
              <label className="flex items-center gap-1.5 text-body text-ink-2">
                <input type="checkbox" checked={withSlice} onChange={(event) => setWithSlice(event.target.checked)} />
                带上「{slice.title}」
              </label>
            )}
            <button type="submit" className="btn btn-primary ml-auto" disabled={sending}>
              {sending ? "运行中…" : "发送指令"}
            </button>
          </div>
          <p className="mt-2 text-meta leading-relaxed text-ink-3">会立即运行这名成员；接入真实 CLI 时会消耗对应额度。</p>
        </form>
      }
    >
      <dl>
        <Field label="状态">
          {run ? <span className="text-write">运行中 · 始于 {relativeTime(run.startedAt)}</span> : agent.status === "error" ? <span className="text-danger">上次运行出错</span> : "空闲"}
        </Field>
        <Field label="持有">
          {slice ? (
            <button type="button" className="text-left underline decoration-line-strong underline-offset-2 hover:decoration-ink" onClick={() => ui.focusItem(slice.id)}>
              {slice.title} · {OWNER_STATE_LABEL[slice.ownerState]}
            </button>
          ) : (
            <span className="text-ink-3">未负责其他任务</span>
          )}
        </Field>
        <Field label="能力">
          <span className="flex flex-wrap gap-1">
            {agent.capabilities.map((cap) => (
              <span key={cap} className="rounded bg-ink/[0.06] px-1.5 text-label text-ink-2">
                {cap}
              </span>
            ))}
          </span>
        </Field>
      </dl>

      <h3 className="mt-4 mb-1 text-body font-medium text-ink-2">最近活动</h3>
      <button type="button" className="mb-2 text-label text-intent underline underline-offset-2" onClick={() => ui.openActivity({ kind: "agent", id: agentId })}>
        在时间线中查看此成员
      </button>
      {recent.length === 0 ? (
        <p className="text-body text-ink-3">暂无活动记录。</p>
      ) : (
        <ol className="space-y-1.5">
          {recent.map((event) => (
            <li key={event.seq} className="text-body leading-snug">
              <span className="text-ink">{describeEvent(event, items, agents)}</span>
              <span className="ml-1.5 text-meta text-ink-3">{relativeTime(event.at)}</span>
            </li>
          ))}
        </ol>
      )}
    </Sheet>
  );
}
