/**
 * The keel: the single main checklist drawn as a spine.
 *
 * One recursive node type carries every level (milestone → task → step → …), so the
 * same grammar — spine, ribs, vertebrae, twigs — repeats at any depth (fractal).
 * The renderer only knows this tree; where the tree comes from is the source's job.
 */

/** "review": submitted, waiting for the human. Not finished — only an approved card is "done". */
export type KeelState = "todo" | "claimed" | "running" | "review" | "done" | "abandoned";
export type KeelLane = "main" | "side" | "experiment";

export interface KeelNode {
  id: string;
  kind: "root" | "milestone" | "task" | "step";
  title: string;
  /** Short tag such as "M5.1"; milestones show it on their rib. */
  tag?: string;
  state: KeelState;
  lane: KeelLane;
  /** Agent id of whoever holds it. */
  owner?: string;
  /** Initials override for temporary members (e.g. "苔"). */
  ownerLabel?: string;
  /** The board card behind this node; opening it uses the reading drawer. */
  itemId?: string;
  /** One line under a branch or the goal. */
  caption?: string;
  isNew?: boolean;
  children: KeelNode[];
  /** Small keels that leave from here: side quests and experiments. */
  branches: KeelNode[];
}

export interface KeelTree {
  root: KeelNode;
  /** Where the spine is heading, drawn as the diamond at the end. */
  goal: { title: string; caption: string };
  /** True for the illustrative dataset, which must never pass for real progress. */
  sample: boolean;
}

export function isFinished(node: KeelNode): boolean {
  return node.state === "done" || node.state === "abandoned";
}

/** A node with children takes its state from them (unless closed explicitly); a leaf keeps its own. */
export function rollUp(node: KeelNode): KeelNode {
  const children = node.children.map(rollUp);
  const branches = node.branches.map(rollUp);
  if (children.length === 0 || isFinished(node)) {
    return { ...node, children, branches };
  }
  const allDone = children.every(isFinished);
  const anyActive = children.some((c) => c.state === "running" || c.state === "claimed" || c.state === "review" || c.state === "done");
  const state: KeelState =
    node.state === "abandoned" ? "abandoned" : allDone ? "done" : anyActive ? (children.some((c) => c.state === "running") ? "running" : "claimed") : "todo";
  return { ...node, children, branches, state };
}

export function countDone(nodes: KeelNode[]): number {
  return nodes.filter((n) => n.state === "done").length;
}

/** Depth-first walk over children and branches. */
export function* walk(node: KeelNode, depth = 0): Generator<{ node: KeelNode; depth: number }> {
  yield { node, depth };
  for (const child of node.children) yield* walk(child, depth + 1);
  for (const branch of node.branches) yield* walk(branch, depth + 1);
}

export function findPath(root: KeelNode, id: string): KeelNode[] | null {
  if (root.id === id) return [root];
  for (const next of [...root.children, ...root.branches]) {
    const path = findPath(next, id);
    if (path) return [root, ...path];
  }
  return null;
}

/** First rib that is not finished: where "now" sits on this spine. */
export function currentIndex(spine: KeelNode): number {
  const index = spine.children.findIndex((c) => !isFinished(c));
  return index === -1 ? spine.children.length : index;
}
