export type BoardZone =
  | "intent"
  | "tasks"
  | "divergences"
  | "artifacts"
  | "ideas"
  | "proposals"
  | (string & {});

export type OwnerState = "idle" | "editing" | "waiting" | "reviewing" | "done";

export type ItemStatus = "active" | "resolved" | "superseded" | "archived";

export type LedgerEventKind =
  | "intent.set"
  | "item.created"
  | "item.amended"
  | "item.superseded"
  | "keel.node.set"
  | "keel.node.removed"
  | "owner.claimed"
  | "owner.released"
  | "divergence.opened"
  | "divergence.resolved"
  | "task.blocked"
  | "highlight.flagged"
  | "mail.sent"
  | "proposal.submitted"
  | "briefing.created"
  | "briefing.handled"
  | "sovereign.decided"
  | "run.queued"
  | "run.started"
  | "run.output"
  | "run.progress"
  | "run.cancelled"
  | "run.finished"
  | "artifact.added"
  | "item.submitted"
  | "item.reviewed"
  | "secretary.recommended"
  | "review.requested"
  | "review.check"
  | "review.check_interrupted"
  | "review.self_check"
  | "review.spot_check"
  | "review.verdict"
  | "review.stale"
  | "review.run_failed"
  | "review.stalled"
  | "swarm.offered"
  | "task.escalated"
  | "task.escalation_waiting"
  | "swarm.bid"
  | "secretary.allocated"
  | "claim.contested"
  | "budget.exhausted"
  | "worktree.created"
  | "worktree.merged"
  | "worktree.conflict"
  | "worktree.merge_blocked"
  | "worktree.main_dirty_stashed"
  | "worktree.scratch_dirty"
  | "worktree.removed";

export type RunState = "queued" | "running" | "finished" | "failed" | "cancelled" | "unsubmitted";

export type RunPurpose = "task" | "self_check" | "review" | "swarm_offer" | "swarm_bid" | "recommend";

export type ArtifactKind = "diff" | "doc" | "test" | "note";

export type ReviewVerdict = "approve" | "changes";

export type PeerReviewVerdict = ReviewVerdict | "escalate";

export type ReviewPolicy = "human" | "peer" | "none";

export type ConflictEscalationOption = "human" | "peer_arbiter" | "all_vote";

export type ConflictResolutionPath = "member_self" | ConflictEscalationOption | "none";

export interface PendingEscalation {
  from: string;
  reason: string;
  targetTier: number;
  since: number;
  hasSubmission: boolean;
}

export interface TaskEscalation {
  from: string;
  to: string;
  reason: string;
  at: string;
}

export interface ItemAutonomy {
  selfClaim?: boolean;
  review?: ReviewPolicy;
  reviewer?: string;
  useWorktree?: boolean;
}

export interface AutonomyConfig {
  enabled: boolean;
  defaultSelfClaim: boolean;
  defaultReview: ReviewPolicy;
  autoApproveSubtasks: boolean;
  maxRejectionsBeforeEscalate: number;
  escalationWaitMs: number;
  swarmCooldownMs: number;
  swarmReofferMs: number;
  swarmOfferTimeoutMs: number;
  secretaryBrainAgentId: string | null;
  secretaryBrainTimeoutMs: number;
  conflictEscalation: ConflictEscalationOption[];
  /** Run the card's payload.acceptanceCommand before asking a member to peer-review it. */
  preReviewCheck: boolean;
  /**
   * Member ids from cheapest to most expensive. Reviewers are picked cheapest-first among members
   * that are not overloaded; empty = use each member's cost tier.
   */
  reviewerCostRank: string[];
  keyReviewer: string | null;
  /**
   * Members who take over after the author fails the acceptance check three times, in order of preference.
   * The first one that is not the author and is a current member is used.
   */
  acceptanceFallbackAgents: string[];
  /** Share (0..1) of peer approvals that get a second, independent review before merging. */
  reviewSpotCheckRate: number;
  /** Adapters whose submissions first get one fresh-session self-check run before review. */
  selfCheckAdapters: AgentDescriptor["adapter"][];
  claimMode: "race" | "bid" | "cascade";
  /** Bid mode: how long bids are collected before the secretary allocates. */
  bidWindowMs: number;
  /** Maximum open cards per member in bid and cascade modes; 0 = no limit. */
  maxOpenCardsPerMember: number;
  /** Bid mode: member profile summary (e.g. from past rounds) shown to the secretary. */
  memberProfileBrief: string;
}

export interface BudgetLimits {
  estimatedRunCostUsd?: number | null;
  estimatedRunTokens?: number | null;
  maxTokens?: number | null;
  maxCostUsd?: number | null;
  maxRuns?: number | null;
  maxWallMs?: number | null;
}

export interface BudgetUsage {
  tokens: number;
  costUsd: number;
  runs: number;
  wallMs: number;
}

export interface BudgetSnapshot {
  reservedCostUsd?: number;
  reservedTokens?: number;
  unreportedCostUsd?: number;
  limits: BudgetLimits;
  used: BudgetUsage;
  exhausted: boolean;
  exhaustedReason: string | null;
  startedAt: string;
}

export interface WorktreeConfig {
  enabled: boolean;
  baseDir: string | null;
  keepOnDone: boolean;
  targetBranch: string | null;
  commitMessageTemplate: string;
}

export interface RecommendCandidate {
  agentId: string;
  score: number;
  reason: string;
}

export interface RecommendResult {
  itemId: string;
  source: "llm" | "rule";
  brainAgentId: string | null;
  fallbackReason?: string;
  candidates: RecommendCandidate[];
}

export interface RunResultBlock {
  submit?: string;
  progress?: string;
  artifacts?: Array<{
    title: string;
    kind?: ArtifactKind;
    body?: string;
    path?: string;
  }>;
  block?: string;
  subtasks?: Array<{
    title: string;
    body?: string;
  }>;
  mail?: Array<{
    to: string;
    subject: string;
    body: string;
  }>;
}

/**
 * Normalized token & cost usage for a single agent run.
 *
 * Conventions:
 * - `inputTokens`: non-cached input tokens only (adapters whose raw `input_tokens`
 *   includes cached tokens, such as Codex, subtract `cachedInputTokens`).
 * - `cachedInputTokens`: input tokens served from prompt cache.
 * - `cacheCreationTokens`: input tokens written to prompt cache.
 * - `outputTokens`: output tokens generated in this run.
 * - `totalCostUsd`: incremental USD cost for this single run (session-cumulative
 *   adapters such as Claude CLI are diffed against the previous cumulative total).
 */
export interface RunUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
  totalCostUsd?: number;
  /** False when `inputTokens` excludes `cachedInputTokens` (normalized default). */
  inputTokensIncludesCache?: boolean;
  /** True when the CLI/adapter did not report token or cost usage. */
  unreported?: boolean;
}

/** Thinking depth for one run; each member's tool maps it to its own setting. Absent means the member's usual setting. */
export type RunEffort = "high" | "max";

export interface RunSummary {
  /** Thinking depth requested for this run; null means the member's usual setting. */
  effort?: RunEffort | null;
  /** Set when a depth was requested but the member's tool cannot change it. */
  effortNote?: string | null;
  runId: string;
  agentId: string;
  itemId: string | null;
  purpose: RunPurpose;
  state: RunState;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  summary: string | null;
  sessionId: string | null;
  error: string | null;
  submitted: boolean;
  usage?: RunUsage | null;
}

export interface RunProgressEntry {
  seq: number;
  at: string;
  text: string;
}

export interface RunDetail extends RunSummary {
  output: string;
  resultBlock: RunResultBlock | null;
  progress?: RunProgressEntry[];
  artifacts?: BoardItem[];
}

export interface BoardItem<TPayload extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  zone: BoardZone;
  kind: string;
  title: string;
  summary: string;
  author: string;
  owner: string | null;
  ownerState: OwnerState;
  status: ItemStatus;
  filePath: string | null;
  supersededBy: string | null;
  payload: TPayload;
  createdAt: string;
  updatedAt: string;
}

/**
 * Optional relation convention stored inside `BoardItem.payload.links`.
 * The blackboard keeps payload free-form; visual clients draw arrows from these ids.
 */
export interface BoardItemLinks {
  derivedFrom?: string[];
}

export function readItemLinks(item: Pick<BoardItem, "payload">): BoardItemLinks {
  const raw = item.payload.links;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const derivedFrom = (raw as Record<string, unknown>).derivedFrom;
  return Array.isArray(derivedFrom)
    ? { derivedFrom: derivedFrom.filter((id): id is string => typeof id === "string") }
    : {};
}

/**
 * Compatibility input and old-kernel view of keel structure inside `BoardItem.payload.keel`.
 */
export type KeelKindHint = "milestone" | "task";
export type KeelLaneHint = "main" | "side" | "experiment";

export interface KeelPayload {
  /** "milestone" without a parent becomes a rib of the main spine. */
  kind?: KeelKindHint;
  /** Board item id of the parent card. */
  parent?: string;
  /** Position among siblings; cards without it follow creation time. */
  order?: number;
  /** "side" and "experiment" grow as small keels off the parent. */
  lane?: KeelLaneHint;
  /** Short label such as "阶段 5.1". */
  tag?: string;
}

export interface KeelPayloadRead {
  /** Only the fields that passed validation. */
  keel: KeelPayload;
  /** True when the card carries a `keel` field at all. */
  present: boolean;
  /** Fields whose value is malformed ("keel" when the field itself is not an object). */
  invalid: string[];
}

const KEEL_KINDS: readonly string[] = ["milestone", "task"] satisfies KeelKindHint[];
const KEEL_LANES: readonly string[] = ["main", "side", "experiment"] satisfies KeelLaneHint[];

export type KeelBranchState = "open" | "merged" | "abandoned";

export interface KeelNodeMeta {
  itemId: string;
  spineKind: KeelKindHint;
  parentId: string | null;
  order: number | null;
  lane: KeelLaneHint;
  tag: string | null;
  mergeIntoId: string | null;
  branchState: KeelBranchState | null;
  branchName: string | null;
  updatedAt: string;
}

export type KeelNodeFields = Omit<KeelNodeMeta, "itemId" | "updatedAt">;
export type KeelValidationCode =
  | "INVALID_KEEL_NODE"
  | "INVALID_KEEL_KIND"
  | "INVALID_KEEL_LANE"
  | "KEEL_PARENT_NOT_FOUND"
  | "KEEL_PARENT_CYCLE"
  | "KEEL_MERGE_TARGET_NOT_FOUND";

export interface KeelValidationIssue {
  code: KeelValidationCode;
  field: string;
}

export type KeelNodeChange = {
  itemId: string;
  before: KeelNodeMeta | null;
  after: KeelNodeMeta | null;
  /** The best known baseline for cards that predate structured ledger events. */
  migrated?: true;
};

const KEEL_BRANCH_STATES: readonly string[] = ["open", "merged", "abandoned"] satisfies KeelBranchState[];
const keelId = (value: unknown) => value === null || (typeof value === "string" && value.trim().length > 0);
const keelText = (value: unknown) => value === null || typeof value === "string";

/** Normalize legacy aliases as well as canonical write input. Canonical names take precedence. */
export function readKeelNodeFields(raw: unknown): { fields: Partial<KeelNodeFields>; issues: KeelValidationIssue[] } {
  const fields: Partial<KeelNodeFields> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { fields, issues: [{ code: "INVALID_KEEL_NODE", field: "keel" }] };
  }
  const input = raw as Record<string, unknown>;
  const issues: KeelValidationIssue[] = [];
  const read = <K extends keyof KeelNodeFields>(
    key: K,
    valid: (value: unknown) => boolean,
    code: KeelValidationCode = "INVALID_KEEL_NODE",
    alias?: string,
  ) => {
    for (const field of alias ? [alias, key] : [key]) {
      if (!Object.hasOwn(input, field)) continue;
      const value = input[field];
      if (valid(value)) fields[key] = value as KeelNodeFields[K];
      else issues.push({ code, field });
    }
  };
  read("spineKind", (v) => typeof v === "string" && KEEL_KINDS.includes(v), "INVALID_KEEL_KIND", "kind");
  read("parentId", keelId, "INVALID_KEEL_NODE", "parent");
  read("order", (v) => v === null || (typeof v === "number" && Number.isFinite(v)));
  read("lane", (v) => typeof v === "string" && KEEL_LANES.includes(v), "INVALID_KEEL_LANE");
  read("tag", keelText);
  read("mergeIntoId", keelId);
  read("branchState", (v) => v === null || (typeof v === "string" && KEEL_BRANCH_STATES.includes(v)));
  read("branchName", keelText);
  return { fields, issues };
}

export function defaultKeelNodeFields(itemKind: string): KeelNodeFields {
  return {
    spineKind: itemKind === "milestone" ? "milestone" : "task",
    parentId: null,
    order: null,
    lane: "main",
    tag: null,
    mergeIntoId: null,
    branchState: null,
    branchName: null,
  };
}

/** Keep legacy board readers working when a node is edited through the canonical API. */
export function keelPayloadFromNode(node: KeelNodeMeta, ...hints: unknown[]): Record<string, unknown> {
  const compatibility: Record<string, unknown> = {};
  for (const hint of hints) {
    if (hint && typeof hint === "object" && !Array.isArray(hint)) Object.assign(compatibility, hint);
  }
  const { itemId, updatedAt, spineKind, parentId, ...fields } = node;
  delete compatibility.itemId;
  delete compatibility.updatedAt;
  if (Object.hasOwn(compatibility, "spineKind")) compatibility.spineKind = spineKind;
  if (Object.hasOwn(compatibility, "parentId")) compatibility.parentId = parentId;
  for (const [key, value] of Object.entries({ ...fields, kind: spineKind, parent: parentId })) {
    if (value === null) delete compatibility[key];
    else compatibility[key] = value;
  }
  return compatibility;
}

/** Validate references against the board and the authoritative parent graph. */
export function validateKeelNodeLinks(
  node: Pick<KeelNodeMeta, "itemId" | "parentId" | "mergeIntoId">,
  hasItem: (id: string) => boolean,
  parentOf: (id: string) => string | null,
): KeelValidationIssue | undefined {
  if (node.parentId && node.parentId !== node.itemId && !hasItem(node.parentId)) {
    return { code: "KEEL_PARENT_NOT_FOUND", field: "parentId" };
  }
  const seen = new Set([node.itemId]);
  for (let id = node.parentId; id !== null; id = parentOf(id)) {
    if (seen.has(id)) return { code: "KEEL_PARENT_CYCLE", field: "parentId" };
    seen.add(id);
  }
  if (node.mergeIntoId && !hasItem(node.mergeIntoId)) {
    return { code: "KEEL_MERGE_TARGET_NOT_FOUND", field: "mergeIntoId" };
  }
}

/** Return the members of parent cycles, excluding descendants of those cycles. */
export function keelParentCycles(parentOf: ReadonlyMap<string, string>): Set<string> {
  const cycles = new Set<string>();
  const settled = new Set<string>();
  for (const start of parentOf.keys()) {
    const path = new Map<string, number>();
    let id: string | undefined = start;
    while (id !== undefined && !settled.has(id) && !path.has(id)) {
      path.set(id, path.size);
      id = parentOf.get(id);
    }
    const cycleStart = id === undefined ? undefined : path.get(id);
    for (const [member, index] of path) {
      if (cycleStart !== undefined && index >= cycleStart) cycles.add(member);
      settled.add(member);
    }
  }
  return cycles;
}

/** Lenient reader: unknown fields are ignored, malformed ones are dropped and reported. */
export function readKeelPayload(item: Pick<BoardItem, "payload">): KeelPayloadRead {
  const raw = item.payload.keel;
  if (raw === undefined || raw === null) {
    return { keel: {}, present: false, invalid: [] };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { keel: {}, present: true, invalid: ["keel"] };
  }
  const r = raw as Record<string, unknown>;
  const keel: KeelPayload = {};
  const invalid: string[] = [];
  const check = <K extends keyof KeelPayload>(key: K, ok: (value: unknown) => boolean, alias?: string) => {
    const value = alias && Object.hasOwn(r, alias) ? r[alias] : r[key];
    if (value === undefined || value === null) return;
    if (ok(value)) keel[key] = value as KeelPayload[K];
    else invalid.push(key);
  };
  check("kind", (v) => typeof v === "string" && KEEL_KINDS.includes(v), "spineKind");
  check("parent", (v) => typeof v === "string" && v.length > 0, "parentId");
  check("order", (v) => typeof v === "number" && Number.isFinite(v));
  check("lane", (v) => typeof v === "string" && KEEL_LANES.includes(v));
  check("tag", (v) => typeof v === "string");
  return { keel, present: true, invalid };
}

/** What an agent's context packet contained when a run started (`run.started` payload.reads). */
export interface RunReads {
  intentId: string | null;
  sliceId: string | null;
  divergenceIds: string[];
  inboxSeqs: number[];
}

export interface LedgerEvent<TPayload extends Record<string, unknown> = Record<string, unknown>> {
  seq: number;
  id: string;
  at: string;
  actor: string;
  kind: LedgerEventKind;
  refId: string | null;
  payload: TPayload;
}

export interface DivergenceOption {
  id: string;
  proposedBy: string;
  label: string;
  rationale: string;
  risks?: string[];
}

export interface DivergencePayload extends Record<string, unknown> {
  topic: string;
  options: DivergenceOption[];
  resolution?: {
    action: SovereignActionType;
    decidedBy: string;
    chosenOptionId?: string;
    note: string;
    decidedAt: string;
    experimentTaskId?: string;
    resolutionPath?: ConflictResolutionPath;
  };
}

export type SovereignActionType = "adopt" | "debate" | "override_experiment";

export interface SovereignDecisionInput {
  divergenceId: string;
  action: SovereignActionType;
  actor?: string;
  chosenOptionId?: string;
  note: string;
  experimentTitle?: string;
}

export interface SecretaryBriefing {
  id: string;
  triggerEventSeq: number;
  triggerKind: "divergence.opened" | "task.blocked" | "highlight.flagged";
  refItemId: string;
  headline: string;
  summary: string;
  suggestedActions: SovereignActionType[];
  status: "open" | "handled";
  createdAt: string;
}

export type EnvironmentIssue = "login" | "key" | "command" | "config" | "rateLimit" | "network" | "timeout" | "server";

export interface AgentDescriptor {
  unavailable?: { reason: EnvironmentIssue; until: number };
  /** No longer in the current member config; kept so older history still shows its name. */
  retired?: boolean;
  id: string;
  costTier?: 0 | 1 | 2 | 3;
  name: string;
  adapter: "mock" | "codex-cli" | "claude-cli" | "agy-cli" | "grok-cli" | "dsh-cli" | "pi-cli" | "http-worker";
  role: "secretary" | "member" | "verifier";
  capabilities: string[];
  status: "idle" | "running" | "error";
  command?: string;
  extraArgs?: string[];
  defaultTimeoutMs?: number;
  env?: Record<string, string>;
  cwd?: string;
  queueLength?: number;
}

/** One failed acceptance check on the card's ladder. */
export interface AcceptanceAttempt {
  by: string;
  /** Depth the failing run was asked for; null = the member's usual setting. */
  effort: RunEffort | null;
  reason: string;
  at: string;
}

/**
 * Stored as `payload.acceptanceLadder` while a task keeps failing its acceptance check; cleared when it passes.
 * next: retry_high / retry_max = the author retries at that depth; handover = `current` took over the task;
 * human = waiting for a person to decide.
 */
export interface AcceptanceLadder {
  /** Author whose failures started the ladder. */
  author: string;
  /** Failed checks so far, 1..4. */
  failures: number;
  /** Member working on the task now (or the last one, once it stopped for a person). */
  current: string;
  /** Depth of the current member's next run; null = usual setting. */
  effort: RunEffort | null;
  next: "retry_high" | "retry_max" | "handover" | "human";
  /** Member who took over after the third failure. */
  handedTo?: string;
  attempts: AcceptanceAttempt[];
}

export interface TaskHistoryEntry {
  at: string;
  kind: "submitted" | "changes" | "check_failed";
  by: string;
  text: string;
}

export interface ContextPacket {
  intent: BoardItem | null;
  slice: BoardItem | null;
  inbox: LedgerEvent[];
  relatedDivergences: BoardItem<DivergencePayload>[];
  prompt: string;
  agentId?: string;
  runId?: string;
  keelContext?: {
    parentTitle?: string | null;
    siblingTitles?: string[];
  };
  sliceArtifacts?: BoardItem[];
  /** Readable task facts for the member: acceptance command, allowed paths, attempt, review, notes. */
  taskFacts?: string[];
  /** Most recent submissions, change requests and failed acceptance checks on the task, oldest first. */
  history?: TaskHistoryEntry[];
  /** How many older history entries were left out of `history`. */
  earlierHistoryCount?: number;
  lastReviewComment?: string | null;
  reviewDiff?: string | null;
  writebackInstructions?: string;
}

export interface RunResult {
  runId: string;
  agentId: string;
  ok: boolean;
  output: string;
  sessionId?: string;
  error?: string;
  durationMs: number;
}

/** How a file differs from where the card's working copy started. */
export type WorkingFileChange = "modified" | "added" | "deleted" | "renamed" | "untracked";

export interface WorkingFile {
  /** Path relative to the repository root, forward slashes. */
  path: string;
  change: WorkingFileChange;
}

/**
 * Files changed in a card's working copy, kept in `BoardItem.payload.workingFiles`.
 * The kernel refreshes it every few seconds while a member runs on the card, and once more when the run ends.
 */
export interface WorkingFiles {
  files: WorkingFile[];
  /** True while a run on this card is still going. */
  live: boolean;
  updatedAt: string;
  runId: string | null;
}

/** Another open card that changed some of the same files, kept in `BoardItem.payload.fileOverlaps`. */
export interface FileOverlap {
  itemId: string;
  title: string;
  files: string[];
}

export function readWorkingFiles(item: Pick<BoardItem, "payload">): WorkingFiles | null {
  const raw = item.payload.workingFiles as Partial<WorkingFiles> | undefined;
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.files)) return null;
  const files = raw.files.filter(
    (f): f is WorkingFile => !!f && typeof f === "object" && typeof (f as WorkingFile).path === "string",
  );
  return {
    files,
    live: raw.live === true,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
    runId: typeof raw.runId === "string" ? raw.runId : null,
  };
}

export function readFileOverlaps(item: Pick<BoardItem, "payload">): FileOverlap[] {
  const raw = item.payload.fileOverlaps;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (o): o is FileOverlap =>
      !!o && typeof o === "object" && typeof (o as FileOverlap).itemId === "string" && Array.isArray((o as FileOverlap).files),
  );
}
