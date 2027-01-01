"use client";

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Background,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  getBezierPath,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  getNodesBounds,
  getViewportForBounds,
  Panel,
  useReactFlow,
  useStore,
  useStoreApi,
  type Edge,
  type EdgeChange,
  type EdgeProps,
  type Node,
  type NodeChange,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { AlertTriangleIcon, CheckCircle2Icon, CircleIcon, ClockIcon, LockIcon, PlayIcon, RadioIcon, ZapIcon } from "lucide-react";
import type { ColumnDTO, EmitterDTO, StateDTO, StateKind, StateTimer, TransitionDTO } from "@wb/types";
import { cn } from "@wb/ui/lib/utils";
import { useThemeToggle } from "@wb/ui/blocks/theme-toggle";
import type { RunOverlay } from "../runs/timeline";
import { anywherePosition, effectsBadgeLabel, hasAnywhere, stateBadges, stateEmitterCounts, transitionBadges, type StateBadges, type TransitionBadges } from "./badges";
import type { Selection } from "./context";
import { choiceColor } from "./status-sync";
import { edgeLabelLift, placeLabelsWithLeaders, type LabelBox, type LabelPlace, type Rect } from "./edge-lift";
import { FIT_FLOOR, fitFor, fitsAtFloor } from "./fit-options";
import { nodeLook, stateDotColor } from "./node-look";
import { isStateKind, STATE_KIND_MIME } from "./state-palette";

const KIND_ICON: Record<StateKind, React.ComponentType<{ className?: string }>> = { initial: PlayIcon, normal: CircleIcon, final: CheckCircle2Icon, error: AlertTriangleIcon };

/** The header strip of a state node, by the tone of its colour (the `-subtle` fill and `-foreground` text of the status badge). */
const HEADER_TONE = {
  neutral: "bg-muted text-muted-foreground",
  info: "bg-info-subtle text-info-foreground",
  success: "bg-success-subtle text-success-foreground",
  warning: "bg-warning-subtle text-warning-foreground",
  danger: "bg-danger-subtle text-danger-foreground",
  "accent-2": "bg-accent-2-subtle text-accent-2-foreground",
};

/** How a run relates to a state on the read-only run canvas: the state it is in, or one it passed through. */
type RunMark = "current" | "visited";
type StateNodeData = { state: StateDTO; color: string | undefined; badges: StateBadges; emitters: { enter: number; exit: number }; run?: RunMark; runStatus?: RunOverlay["status"] };

const RUN_RING: Record<RunOverlay["status"], string> = {
  running: "ring-4 ring-info/50",
  completed: "ring-4 ring-success/50",
  failed: "ring-4 ring-destructive/50",
  cancelled: "ring-4 ring-muted-foreground/40",
};
type StateNodeType = Node<StateNodeData, "state">;

const StateNode = memo(function StateNode({ data, selected }: NodeProps<StateNodeType>) {
  const { state, color, badges, emitters, run, runStatus } = data;
  const look = nodeLook(state.kind, color);
  const KindIcon = KIND_ICON[state.kind];
  return (
    <div
      data-testid={`state-node-${state.key}`}
      data-run-state={run}
      data-tone={look.tone}
      className={cn(
        "min-w-[10.5rem] overflow-hidden rounded-lg border bg-card text-card-foreground shadow-xs",
        selected && "ring-4 ring-primary/30",
        run === "current" && RUN_RING[runStatus ?? "running"],
        run === undefined && runStatus !== undefined && "opacity-60",
      )}
    >
      <Handle type="target" position={Position.Left} className="!h-2.5 !w-2.5 !border-background !bg-muted-foreground" />
      <div className={cn("flex items-center gap-1.5 px-3 py-1 text-xs font-medium", HEADER_TONE[look.tone])}>
        <KindIcon className="size-3.5 shrink-0" />
        <span data-testid="state-kind">{look.label}</span>
        {look.dot && <span data-testid="state-dot" className="ml-auto size-2 shrink-0 rounded-full" style={{ background: look.dot }} />}
      </div>
      <div className="px-3 py-2">
        <div className="text-sm font-semibold">{state.name}</div>
        <div className="mt-0.5 font-mono text-xs text-muted-foreground">{state.key}</div>
      </div>
      {(badges.timers > 0 || badges.waits || badges.locks > 0 || emitters.enter + emitters.exit > 0) && (
        <div className="flex flex-wrap gap-1 px-3 pb-2 text-xs">
          {badges.timers > 0 && (
            <Chip tone="amber" testid="badge-timers">
              <ClockIcon className="size-3" /> {badges.timers} timer{badges.timers > 1 ? "s" : ""}
            </Chip>
          )}
          {badges.waits && (
            <Chip tone="sky" testid="badge-waits">
              <RadioIcon className="size-3" /> waits for signal
            </Chip>
          )}
          {badges.locks > 0 && (
            <Chip tone="slate" testid="badge-locks">
              <LockIcon className="size-3" /> {badges.locks} lock{badges.locks > 1 ? "s" : ""}
            </Chip>
          )}
          {emitters.enter > 0 && (
            <Chip tone="violet" testid="badge-emitters">
              <ZapIcon className="size-3" /> {emitters.enter} on enter
            </Chip>
          )}
          {emitters.exit > 0 && (
            <Chip tone="violet" testid="badge-emitters-exit">
              <ZapIcon className="size-3" /> {emitters.exit} on exit
            </Chip>
          )}
        </div>
      )}
      <Handle type="source" position={Position.Right} className="!h-2.5 !w-2.5 !border-background !bg-primary" />
    </div>
  );
});

const TONES = {
  amber: "bg-warning-subtle text-warning-foreground",
  sky: "bg-info-subtle text-info-foreground",
  violet: "bg-accent-2-subtle text-accent-2-foreground",
  slate: "bg-muted text-muted-foreground",
  emerald: "bg-success-subtle text-success-foreground",
};

function Chip({ tone, testid, children }: { tone: keyof typeof TONES; testid: string; children: React.ReactNode }) {
  return (
    <span data-testid={testid} className={cn("inline-flex items-center gap-0.5 rounded-sm px-1 py-0.5", TONES[tone])}>
      {children}
    </span>
  );
}

/** More transitions than this and the labels stay on one line, with their badges only on the selected one. */
const DENSE_EDGES = 8;

/**
 * How far each transition label moves off its place on its edge (see placeLabels). The edges report where they draw their label and how big it is; LabelPlacer reports the
 * state boxes; the store places them all together and the edges read their own move.
 */
type LabelStore = {
  get: (id: string) => LabelPlace;
  subscribe: (f: () => void) => () => void;
  report: (box: LabelBox) => void;
  forget: (id: string) => void;
  setNodes: (nodes: Rect[]) => void;
};
const NOT_MOVED: LabelPlace = { dx: 0, dy: 0, leader: false };
function createLabelStore(): LabelStore {
  let moved = new Map<string, LabelPlace>();
  let nodes: Rect[] = [];
  const natural = new Map<string, LabelBox>();
  const subs = new Set<() => void>();
  let queued = false;
  const place = () => {
    queued = false;
    const next = placeLabelsWithLeaders([...natural.values()].sort((a, b) => (a.id < b.id ? -1 : 1)), nodes);
    if (next.size === moved.size && [...next].every(([k, v]) => { const w = moved.get(k); return w && w.dx === v.dx && w.dy === v.dy && w.leader === v.leader; })) return;
    moved = next;
    subs.forEach((f) => f());
  };
  const later = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(place);
  };
  return {
    get: (id) => moved.get(id) ?? NOT_MOVED,
    subscribe: (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    report: (box) => {
      const was = natural.get(box.id);
      if (was && was.x === box.x && was.y === box.y && was.w === box.w && was.h === box.h) return;
      natural.set(box.id, box);
      later();
    },
    forget: (id) => {
      if (natural.delete(id)) later();
    },
    setNodes: (next) => {
      nodes = next;
      later();
    },
  };
}

type TransitionEdgeData = { labels: LabelStore; dense: boolean; loopIndex: number; lane: number; lanes: number; name: string; transitionKey: string; automatic: boolean; badges: TransitionBadges };
type TransitionEdgeType = Edge<TransitionEdgeData, "transition">;

/** How much higher each further self-loop on a state rides. The label sits 0.75 of the way up, so the label gap is 0.75 × this and must clear a label with badges (~50px). */
const LOOP_STEP = 90; // the canvas fits at 0.8-1.1 zoom (the palette narrows it): 0.75 × 90 × 0.8 still clears the ~50px label

/** A self-loop (a state to itself) would run between the node's own two handles, under the node. Arc it over the top; each further loop on the same state rides higher. */
function selfLoop(p: { sourceX: number; sourceY: number; targetX: number; targetY: number }, index: number): [string, number, number] {
  const h = 120 + LOOP_STEP * index;
  const path = `M ${p.sourceX},${p.sourceY} C ${p.sourceX + 60},${p.sourceY - h} ${p.targetX - 60},${p.targetY - h} ${p.targetX},${p.targetY}`;
  return [path, (p.sourceX + p.targetX) / 2, p.sourceY - 0.75 * h];
}

/** Vertical gap between the labels of transitions that join the same two states. */
const LANE_GAP = 56; // a label with badges is up to ~50px tall

/** Transitions between the same two states would draw one path and stack their labels on one point; each takes a lane, bowed above or below the straight line. */
function laneBend(p: { sourceX: number; sourceY: number; targetX: number; targetY: number }, offset: number): [string, number, number] {
  const dx = Math.max(40, Math.abs(p.targetX - p.sourceX) / 2);
  const h = offset / 0.75; // a cubic's midpoint sits 0.75 of the way to its control points
  const path = `M ${p.sourceX},${p.sourceY} C ${p.sourceX + dx},${p.sourceY + h} ${p.targetX - dx},${p.targetY + h} ${p.targetX},${p.targetY}`;
  return [path, (p.sourceX + p.targetX) / 2, (p.sourceY + p.targetY) / 2 + offset];
}

const TransitionEdge = memo(function TransitionEdge({ id, data, selected, markerEnd, style, ...p }: EdgeProps<TransitionEdgeType>) {
  const offset = (data!.lane - (data!.lanes - 1) / 2) * LANE_GAP;
  const lift = p.source === p.target ? 0 : edgeLabelLift(p);
  const [path, x, py] = p.source === p.target ? selfLoop(p, data!.loopIndex) : data!.lanes > 1 || lift !== 0 ? laneBend(p, (data!.lanes > 1 ? offset : 0) + lift) : getBezierPath(p);
  const b = data!.badges;
  const dense = data!.dense;
  // a label drawn over a state or another label hides it (and fails the page audit): LabelPlacer moves it straight up or down, so it stays on its own edge
  const place = useSyncExternalStore(data!.labels.subscribe, () => data!.labels.get(id), () => NOT_MOVED);
  const lx = x + place.dx;
  const y = py + place.dy;
  const labelRef = useRef<HTMLDivElement>(null);
  const { labels } = data!;
  useLayoutEffect(() => {
    const el = labelRef.current;
    if (el) labels.report({ id, x, y: py, w: el.offsetWidth, h: el.offsetHeight });
  });
  useLayoutEffect(() => () => labels.forget(id), [id, labels]);
  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={markerEnd} style={style} interactionWidth={24} />
      {place.leader && <path data-testid={`label-leader-${data!.transitionKey}`} d={`M ${x},${py} L ${lx},${y}`} fill="none" strokeWidth={1} strokeDasharray="3 3" className={cn("wb-leader pointer-events-none", selected ? "stroke-primary" : "stroke-muted-foreground")} />}
      <EdgeLabelRenderer>
        <div
          ref={labelRef}
          data-testid={`transition-edge-${data!.transitionKey}`}
          data-label-dy={Math.round(y - py)}
          data-label-dx={Math.round(lx - x)}
          className={cn(
            "nodrag nopan pointer-events-auto absolute flex flex-col items-center gap-0.5 rounded-md border bg-background/95 px-1.5 py-0.5 text-xs shadow-xs",
            selected && "border-primary",
          )}
          style={{ transform: `translate(-50%, -50%) translate(${lx}px, ${y}px)` }}
        >
          <span className={cn("font-medium", dense && !selected && "max-w-40 truncate")}>{data!.name}</span>
          {(!dense || selected) && (data!.automatic || b.system || b.checks > 0 || b.apiChecks > 0 || b.transforms > 0 || b.effects || b.postActions > 0) && (
            <span className="flex flex-wrap justify-center gap-1 text-xs">
              {data!.automatic && <Chip tone="violet" testid="badge-auto">auto</Chip>}
              {b.system && <Chip tone="slate" testid="badge-system">system</Chip>}
              {b.checks > 0 && <Chip tone="emerald" testid="badge-checks">{b.checks} check{b.checks > 1 ? "s" : ""}</Chip>}
              {b.apiChecks > 0 && <Chip tone="sky" testid="badge-api-checks">{b.apiChecks} API</Chip>}
              {b.transforms > 0 && <Chip tone="amber" testid="badge-transforms">{b.transforms} transform{b.transforms > 1 ? "s" : ""}</Chip>}
              {b.effects ? <Chip tone="sky" testid="badge-effects">{effectsBadgeLabel(b.effects)}</Chip> : null}
              {b.postActions > 0 && <Chip tone="violet" testid="badge-post-actions">{b.postActions} after</Chip>}
            </span>
          )}
        </div>
      </EdgeLabelRenderer>
    </>
  );
});

const miniMapColor = (n: Node) => {
  if (n.type === "anywhere") return "var(--muted-foreground)";
  const { state, color } = n.data as StateNodeData;
  return stateDotColor(state.kind, color);
};

/** Where transitions that can be fired from any state (`fromStateKey === ''`) start: one shared node, not a real state. */
const ANYWHERE_ID = "__anywhere__";
type AnywhereNodeType = Node<Record<string, never>, "anywhere">;
type CanvasNode = StateNodeType | AnywhereNodeType;
const AnywhereNode = memo(function AnywhereNode() {
  return (
    <div data-testid="anywhere-node" className="rounded-lg border-2 border-dashed border-border bg-card px-3 py-2 text-sm font-semibold text-muted-foreground">
      Any state
      <Handle type="source" position={Position.Right} isConnectable={false} className="!h-2.5 !w-2.5 !border-background !bg-primary" />
    </div>
  );
});

const nodeTypes = { state: StateNode, anywhere: AnywhereNode };
const edgeTypes = { transition: TransitionEdge };

type ViewRef = { current: { x: number; y: number; zoom: number } | null };
type ViewRecorder = (vp: { x: number; y: number; zoom: number }) => void;
/** True once the person has moved the view: a gesture (touched), or a view that is not the one the last fit set (zoom buttons, minimap). */
function movedByPerson(touched: { current: boolean }, applied: ViewRef, v: { x: number; y: number; zoom: number }) {
  const a = applied.current;
  if (a && (Math.abs(v.x - a.x) > 1 || Math.abs(v.y - a.y) > 1 || Math.abs(v.zoom - a.zoom) > 0.001)) touched.current = true;
  return touched.current;
}

// Re-fit the view when states are removed. When one is added the view keeps its zoom and pans to centre the new state, so it is on screen
// (a fit cannot show it: the canvas is narrower than the graph at the zoom floor).
function AutoFit({ count, ids, touched, applied, record }: { count: number; ids: string[]; touched: { current: boolean }; applied: ViewRef; record: ViewRecorder }) {
  const { fitView, getZoom, getViewport } = useReactFlow();
  const fitAll = useFitAll(record);
  const prev = useRef(count);
  const known = useRef(new Set(ids));
  useEffect(() => {
    const added = ids.filter((id) => !known.current.has(id));
    known.current = new Set(ids);
    if (prev.current === count) return;
    const grew = count > prev.current;
    prev.current = count;
    if (grew && added.length === 1) {
      const id = added[0]!;
      // two frames: the new node is measured on the first
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          // The pan that centres the new state is this code's own view: record it in `applied`, or the next delete reads it as the person's move and never refits.
          // (A view the person had already moved stays theirs. The pans of EdgeFocusPan and CanvasTabStop are NOT recorded: they count as the person's view on purpose.)
          const moved = movedByPerson(touched, applied, getViewport());
          void fitView({ nodes: [{ id }], minZoom: getZoom(), maxZoom: getZoom(), padding: 0.5, duration: 300 }).then(() => {
            if (!moved) applied.current = getViewport();
          });
        }),
      );
    } else {
      // the same rule as the FitManager (wb#826 b): a view the person has moved is never refitted, and a fit made here is recorded in `applied` like any other
      if (movedByPerson(touched, applied, getViewport())) return;
      requestAnimationFrame(() => fitAll(300));
    }
  }, [count, ids, fitView, getZoom, getViewport, fitAll, touched, applied]);
  return null;
}

/**
 * Fits the whole graph in the canvas: zoomed out to show it, never below FIT_FLOOR. A graph that is too wide for the canvas at the
 * floor is fitted to its Start state instead (the rest is reachable by panning, as on main).
 */
function useFitAll(record?: ViewRecorder) {
  const rf = useReactFlow();
  const store = useStoreApi();
  return useCallback(
    (duration = 0) => {
      const states = rf.getNodes().filter((n) => n.type === "state");
      if (states.length === 0) return;
      const { width, height } = store.getState();
      const bounds = getNodesBounds(rf.getNodes());
      // Not rf.fitView: it leaves out a node that has no measured size (the Any node), so the Any node and its label opened off the pane.
      // getNodesBounds does count it (its left edge is the graph's left bound).
      const put = (vp: { x: number; y: number; zoom: number }) => {
        record?.(vp);
        void rf.setViewport(vp, { duration });
      };
      if (fitsAtFloor(bounds.width, width)) {
        const o = fitFor();
        return put(getViewportForBounds(bounds, width, height, o.minZoom, o.maxZoom, o.padding));
      }
      // too wide at the floor: anchored on the LEFT BOUND of the graph (the Any node when there is one, else the leftmost state), not on Start
      const start = states.find((n) => (n.data as StateNodeData).state.kind === "initial") ?? states[0]!;
      const h = start.measured?.height ?? 64;
      put({ x: 24 - bounds.x * FIT_FLOOR, y: height / 2 - (start.position.y + h / 2) * FIT_FLOOR, zoom: FIT_FLOOR });
    },
    [rf, store, record],
  );
}

// The pane's width settles after first paint (the inspector panel mounts, a sidebar collapses), so the initial fit can
// cut nodes off. Re-fit on width changes during the first moments only, so a user's own panning is never undone.
// When the graph does not fit at the floor, ask the page once to give the canvas room (the palette collapses to an overlay).
const SETTLE_MS = 1500;
const FALLBACK_MS = 1200;
/** Tab onto an edge that is off the canvas: pan so its label (or its path) is in view, keeping the zoom. */
/**
 * The canvas is ONE Tab stop: every state and transition used to be its own (39 Tabs to get past a dense workflow).
 * One element at a time has tabindex 0 (the last one focused, else the first state); Tab leaves the canvas, and the
 * arrow keys step through the states, then the transitions. Enter or Space on a state grabs it: its arrow keys then move it (as before) until Escape or focus leaves. Escape releases and keeps focus on the same element. Arrow order is reading order.
 */
function CanvasTabStop({ onHint, coveredRight = 0 }: { onHint?: (text: string) => void; coveredRight?: number }) {
  const dom = useStore((s) => s.domNode);
  const flow = useStoreApi();
  const rf = useReactFlow();
  // The inspector overlay hides this much of the canvas's right side (below xl); a grabbed state is kept clear of it.
  const covered = useRef(coveredRight);
  const keepGrabbedInView = useRef<() => void>(() => {});
  const [said, setSaid] = useState("");
  useEffect(() => {
    if (!dom) return;
    let current: Element | null = null;
    let moving: Element | null = null;
    let clear: ReturnType<typeof setTimeout> | undefined;
    // The state's own name from the graph data (the node's text content would read "StepState 2s2").
    const nameOf = (el: Element) => {
      const data = flow.getState().nodeLookup.get(el.getAttribute("data-id") ?? "")?.data as StateNodeData | undefined;
      return data?.state.name ?? "state";
    };
    // Pan the canvas sideways just enough that a grabbed state is neither under the inspector overlay nor off the left edge (it was hidden at 820 and 1024 once Enter opened the inspector).
    const keepInView = (el: Element) => {
      const pane = dom.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      const right = pane.right - covered.current - 16;
      const left = pane.left + 16;
      let dx = 0;
      if (r.right > right) dx = right - r.right;
      if (r.left + dx < left) dx = left - r.left;
      if (Math.abs(dx) < 1) return;
      const v = rf.getViewport();
      void rf.setViewport({ ...v, x: v.x + dx }, { duration: 150 });
    };
    keepGrabbedInView.current = () => {
      if (moving) keepInView(moving);
    };
    // The node moves (and the inspector opens) after the key is handled: look once the frame has been drawn.
    const soon = () => requestAnimationFrame(() => requestAnimationFrame(() => keepGrabbedInView.current()));
    // A grabbed state is drawn (data-grabbed: a primary ring) and announced (the status below); letting go is announced for a moment.
    const grab = (el: Element | null) => {
      if (moving && moving !== el) moving.removeAttribute("data-grabbed");
      const was = moving;
      moving = el;
      clearTimeout(clear);
      if (el) {
        el.setAttribute("data-grabbed", "true");
        setSaid(`Moving ${nameOf(el)}: arrow keys move it, Enter or Escape to drop`);
      } else if (was) {
        was.removeAttribute("data-grabbed");
        setSaid(`Dropped ${nameOf(was)}`);
        clear = setTimeout(() => setSaid(""), 2000);
      }
    };
    const items = () => [...dom.querySelectorAll<SVGElement | HTMLElement>(".react-flow__node[tabindex], .react-flow__edge[tabindex]")];
    // Arrow order: states then transitions, each in reading order (rows of 80 px, then left to right), so "right" goes right.
    const ordered = () => {
      const at = (el: Element) => {
        const r = (el.querySelector("[data-testid^='transition-edge-']") ?? el).getBoundingClientRect();
        return { row: Math.round((r.top + r.height / 2) / 80), x: r.left + r.width / 2 };
      };
      const pos = new Map(items().map((el) => [el, at(el)]));
      return items().sort((a, b) => Number(b.classList.contains("react-flow__node")) - Number(a.classList.contains("react-flow__node")) || pos.get(a)!.row - pos.get(b)!.row || pos.get(a)!.x - pos.get(b)!.x);
    };
    let applying = false;
    const apply = () => {
      if (applying) return;
      applying = true;
      const all = items();
      if (!current || !all.includes(current as HTMLElement)) current = ordered()[0] ?? null;
      for (const el of all) {
        const want = el === current ? "0" : "-1";
        if (el.getAttribute("tabindex") !== want) el.setAttribute("tabindex", want);
      }
      applying = false;
    };
    const onFocusIn = (e: FocusEvent) => {
      const el = e.target instanceof Element ? e.target.closest(".react-flow__node, .react-flow__edge") : null;
      if (el && el === e.target) {
        current = el;
        if (el !== moving && moving) grab(null);
        apply();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const el = e.target;
      // Enter or Space on a state GRABS it (what moves it by keyboard today); a plain arrow on a state that was only clicked or tabbed to steps.
      if (el instanceof Element && el.classList.contains("react-flow__node")) {
        if (e.key === "Enter" || e.key === " ") {
          grab(el === moving ? null : el);
          soon();
        }
      }
      // Escape backs out of a grab and KEEPS focus where it is (React Flow's own Escape blurs the element and drops focus to the page). It releases only: a state already moved stays where it was moved to.
      if (e.key === "Escape" && el instanceof Element && el.matches(".react-flow__node, .react-flow__edge")) {
        if (moving) grab(null);
        e.stopPropagation();
        return;
      }
      if (!(el instanceof Element) || !el.matches(".react-flow__node, .react-flow__edge") || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
      if (!step) return;
      if (el === moving) {
        soon(); // Enter on a state grabbed it: React Flow moves it, and it stays in view
        return;
      }
      const all = ordered();
      const next = all[all.indexOf(el as SVGElement) + step];
      if (!next) return;
      e.preventDefault();
      e.stopPropagation();
      next.focus();
    };
    apply();
    const mo = new MutationObserver(apply);
    mo.observe(dom, { subtree: true, childList: true, attributes: true, attributeFilter: ["tabindex"] });
    dom.addEventListener("focusin", onFocusIn);
    dom.addEventListener("keydown", onKeyDown, true);
    return () => {
      clearTimeout(clear);
      mo.disconnect();
      dom.removeEventListener("focusin", onFocusIn);
      dom.removeEventListener("keydown", onKeyDown, true);
    };
  }, [dom, flow, rf]);
  useEffect(() => {
    covered.current = coveredRight;
    keepGrabbedInView.current(); // the inspector opened or was resized under a grabbed state
  }, [coveredRight]);
  // The visible words are shown by the page in place of its help bar (same box, nothing stacked under it); the announcement is always rendered but visually hidden.
  useEffect(() => onHint?.(said), [said, onHint]);
  return <div role="status" aria-live="polite" className="sr-only" data-testid="canvas-status">{said}</div>;
}

function EdgeFocusPan() {
  const rf = useReactFlow();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onFocusIn = (e: FocusEvent) => {
      const el = e.target instanceof Element ? e.target.closest(".react-flow__edge") : null;
      if (!el) return;
      // Measure after the browser's own scroll-into-view and React Flow's reset of it, or an off-canvas edge can look inside.
      clearTimeout(timer);
      timer = setTimeout(() => panTo(el), 60);
    };
    const panTo = (el: Element) => {
      const pane = el.closest(".react-flow")?.getBoundingClientRect();
      if (!pane) return;
      const r = (el.querySelector("[data-testid^='transition-edge-']") ?? el.querySelector("path") ?? el).getBoundingClientRect();
      const inside = r.left >= pane.left && r.right <= pane.right && r.top >= pane.top && r.bottom <= pane.bottom;
      if (inside) return;
      const c = rf.screenToFlowPosition({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
      void rf.setCenter(c.x, c.y, { zoom: rf.getZoom(), duration: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 200 });
    };
    document.addEventListener("focusin", onFocusIn);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("focusin", onFocusIn);
    };
  }, [rf]);
  return null;
}

function FitManager({ onNeedRoom, touched, applied, record }: { onNeedRoom?: () => void; touched: { current: boolean }; applied: ViewRef; record: ViewRecorder }) {
  const fitAll = useFitAll(record);
  const rf = useReactFlow();
  // Every STATE is measured. Not useNodesInitialized(): that waits for every node, and the Any state node is never given a
  // measured size, so it stayed false and the canvas was never fitted.
  const ready = useStore((s) => {
    let states = 0;
    for (const n of s.nodeLookup.values()) {
      if (n.type !== "state") continue;
      states += 1;
      if (!n.measured?.width || !n.measured?.height) return false;
    }
    return states > 0;
  });
  const width = useStore((s) => s.width);
  const count = useStore((s) => s.nodeLookup.size);
  const settling = useRef(true);
  const last = useRef(0);
  const lastCount = useRef(0);
  const asked = useRef(false);
  const refit = useRef(false);
  // The page re-renders while it loads (and hands in a new onNeedRoom / fitAll each time). A scheduled fit must survive
  // those re-runs: cancelling it from the effect cleanup left only a stale width behind, so the fit never happened.
  const room = useRef(onNeedRoom);
  const fit = useRef(fitAll);
  useLayoutEffect(() => {
    room.current = onNeedRoom;
    // Once the person has zoomed or panned, no fit runs again: a change of pane size (inspector, window, palette) must not undo their view.
    // The zoom buttons and the minimap move the view without a gesture event, so a view that is not the one the last fit set also counts as the person's.
    fit.current = (d) => {
      if (!movedByPerson(touched, applied, rf.getViewport())) fitAll(d);
    };
  });
  const pending = useRef<{ raf?: number; timer?: ReturnType<typeof setTimeout> }>({});
  useEffect(() => {
    const t = setTimeout(() => {
      settling.current = false;
    }, SETTLE_MS);
    // bounded fallback: if nothing has fitted the canvas by now (a node that never reports a size), fit anyway
    const fallback = setTimeout(() => {
      if (last.current === 0 && rf.getNodes().some((n) => n.type === "state")) fit.current(0);
    }, FALLBACK_MS);
    const p = pending.current;
    return () => {
      clearTimeout(t);
      clearTimeout(fallback);
      if (p.raf !== undefined) cancelAnimationFrame(p.raf);
      if (p.timer !== undefined) clearTimeout(p.timer);
    };
  }, [rf]);
  useEffect(() => {
    // wait until every node is measured and the pane has a width: fitting earlier centres the graph on unmeasured boxes
    if (!ready || width <= 0) return;
    const states = rf.getNodes().filter((n) => n.type === "state");
    if (states.length === 0) return;
    if (!asked.current && room.current && !fitsAtFloor(getNodesBounds(rf.getNodes()).width, width)) {
      asked.current = true;
      refit.current = true;
      room.current();
      // if the page cannot give room (no palette inline at this width) the width never changes: fit anyway
      pending.current.timer = setTimeout(() => fit.current(0), 400);
      return;
    }
    // a node that joins after the first measure (the Any state node) moves the graph's bounds: fit again while settling
    if (last.current === width && lastCount.current === count) return;
    const first = last.current === 0;
    last.current = width;
    lastCount.current = count;
    if (first || settling.current || refit.current) {
      refit.current = false;
      if (pending.current.raf !== undefined) cancelAnimationFrame(pending.current.raf);
      pending.current.raf = requestAnimationFrame(() => fit.current(0));
    }
  }, [ready, width, count, rf]);
  return null;
}

/** Tells the label store where the states are (their measured boxes), so labels are placed clear of them. */
function LabelPlacer({ store }: { store: LabelStore }) {
  // the state boxes as "x,y,w,h;…" (a string, so this runs only when a node moves or is measured)
  const boxes = useStore((s) => {
    const out: string[] = [];
    for (const n of s.nodeLookup.values()) if (n.type === "state" && n.measured.width && n.measured.height) out.push(`${Math.round(n.internals.positionAbsolute.x)},${Math.round(n.internals.positionAbsolute.y)},${n.measured.width},${n.measured.height}`);
    return out.join(";");
  });
  useEffect(() => {
    store.setNodes(
      boxes
        .split(";")
        .filter(Boolean)
        .map((r) => {
          const [x, y, w, h] = r.split(",").map(Number) as [number, number, number, number];
          return { x, y, w, h };
        }),
    );
  }, [boxes, store]);
  return null;
}

export function FlowCanvas({
  states,
  transitions,
  emitters,
  timers,
  lockCounts = {},
  statusColumn,
  readOnly,
  runOverlay,
  selection,
  onSelect,
  onMoveState,
  onConnect,
  onDelete,
  onDropState,
  onHint,
  coveredRight,
  onNeedRoom,
}: {
  states: StateDTO[];
  transitions: TransitionDTO[];
  emitters: EmitterDTO[];
  timers: StateTimer[];
  /** Column locks per state key (`lockCounts`); empty when the caller cannot read them. */
  lockCounts?: Record<string, number>;
  statusColumn: ColumnDTO | null;
  readOnly: boolean;
  /** The read-only run view marks the path a run took (states it visited, transitions it took, where it is now). */
  runOverlay?: RunOverlay;
  selection: Selection | null;
  onSelect: (s: Selection | null) => void;
  onMoveState: (id: string, x: number, y: number) => Promise<void>;
  onConnect: (fromKey: string, toKey: string) => void;
  onDelete: (s: Selection) => void;
  /** A palette item was dropped on the canvas, at this flow position. */
  onDropState?: (kind: StateKind, x: number, y: number) => void;
  /** The words to show while a state is grabbed from the keyboard (empty otherwise): the page shows them in place of its help bar. */
  onHint?: (text: string) => void;
  /** px of the canvas's right side an overlay (the inspector, below xl) covers: a grabbed state is panned clear of it. */
  coveredRight?: number;
  /** The graph is too wide for the canvas at the smallest readable zoom: the page may give it room (once per canvas). */
  onNeedRoom?: () => void;
}) {
  // set when the person zooms or pans (a gesture has an event; a programmatic fit does not): the fit then leaves the view alone
  const touched = useRef(false);
  const applied = useRef<{ x: number; y: number; zoom: number } | null>(null);
  // the fit hooks record the view they set through this, so a hook never writes to a ref it was handed
  const record = useCallback<ViewRecorder>((vp) => { applied.current = vp; }, []);
  const flow = useRef<{ screenToFlowPosition: (p: { x: number; y: number }) => { x: number; y: number } } | null>(null);
  const { isDark } = useThemeToggle();
  // Automatic transitions animate their dashes; people who ask for less motion get still edges.
  const reduceMotion = useSyncExternalStore(
    (cb) => {
      const q = window.matchMedia("(prefers-reduced-motion: reduce)");
      q.addEventListener("change", cb);
      return () => q.removeEventListener("change", cb);
    },
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    () => false,
  );
  // Local overrides while dragging, plus measured sizes reported by React Flow.
  const [drag, setDrag] = useState<Record<string, { x: number; y: number }>>({});
  const [sizes, setSizes] = useState<Record<string, { width: number; height: number }>>({});
  const keyOf = useMemo(() => new Map(states.map((s) => [s.key, s.id])), [states]);
  const nameOfKey = useMemo(() => new Map(states.map((s) => [s.key, s.name])), [states]);
  // A mouse drag also ends with a `dragging: false` position change; only the keyboard's arrive without a drag start.
  const mouseDrag = useRef(false);
  // Latest key-move save per node: only the last one to settle drops the override, so held keys don't snap the node back.
  const keySave = useRef<Record<string, number>>({});
  const settleDrag = (id: string) => setDrag((d) => Object.fromEntries(Object.entries(d).filter(([k]) => k !== id)));

  const nodes: CanvasNode[] = useMemo(
    () => [
      ...states.map((s) => ({
        id: s.id,
        type: "state" as const,
        position: drag[s.id] ?? s.position,
        measured: sizes[s.id],
        selected: selection?.kind === "state" && selection.id === s.id,
        draggable: !readOnly,
        data: {
          state: s,
          color: choiceColor(s.key, s.color, statusColumn),
          badges: stateBadges(timers.filter((t) => t.stateId === s.id), s.waitsForSignal, lockCounts[s.key] ?? 0),
          emitters: stateEmitterCounts(emitters, s.key),
          ...(runOverlay
            ? { run: runOverlay.current === s.key ? ("current" as const) : runOverlay.visited.has(s.key) ? ("visited" as const) : undefined, runStatus: runOverlay.status }
            : {}),
        },
      })),
      ...(hasAnywhere(transitions)
        ? [{ id: ANYWHERE_ID, type: "anywhere" as const, position: anywherePosition(states), data: {}, draggable: false, selectable: false, connectable: false, deletable: false }]
        : []),
    ],
    [states, drag, sizes, selection, readOnly, timers, lockCounts, emitters, statusColumn, runOverlay, transitions],
  );

  const labelStore = useMemo(() => createLabelStore(), []);
  const edges: TransitionEdgeType[] = useMemo(
    () =>
      transitions.flatMap((t) => {
        // A transition from anywhere (`fromStateKey === ''`) starts at the shared "Any state" node.
        const source = t.fromStateKey === "" ? ANYWHERE_ID : keyOf.get(t.fromStateKey);
        const target = keyOf.get(t.toStateKey);
        if (!source || !target) return [];
        const selected = selection?.kind === "transition" && selection.id === t.id;
        const sameEnds = transitions.filter((o) => o.fromStateKey === t.fromStateKey && o.toStateKey === t.toStateKey);
        const loopIndex = source === target ? sameEnds.indexOf(t) : 0;
        const lanes = source === target ? 1 : sameEnds.length;
        const lane = sameEnds.indexOf(t);
        const taken = runOverlay?.traversed.has(t.key) ?? false;
        const color = selected || taken ? "var(--primary)" : t.isAutomatic ? "var(--accent-2)" : "var(--muted-foreground)";
        return [
          {
            id: t.id,
            type: "transition" as const,
            source,
            target,
            selected,
            // A Tab stop on an edge is announced by what it connects, not by its ids.
            ariaLabel: `${t.name}: from ${t.fromStateKey === "" ? "any state" : (nameOfKey.get(t.fromStateKey) ?? t.fromStateKey)} to ${nameOfKey.get(t.toStateKey) ?? t.toStateKey}`,
            className: "wb-edge",
            animated: t.isAutomatic && !reduceMotion,
            markerEnd: { type: MarkerType.ArrowClosed, color, width: 18, height: 18 },
            style: { stroke: color, strokeWidth: selected || taken ? 2.5 : 1.5, ...(runOverlay && !taken ? { opacity: 0.45 } : {}) },
            data: {
              labels: labelStore,
              dense: transitions.length > DENSE_EDGES,
              loopIndex,
              lane,
              lanes,
              name: t.name,
              transitionKey: t.key,
              automatic: t.isAutomatic,
              badges: transitionBadges(t, emitters.filter((e) => e.transitionKey === t.key).length),
            },
          },
        ];
      }),
    [transitions, keyOf, nameOfKey, selection, emitters, runOverlay, reduceMotion, labelStore],
  );

  // Enter/Space on a focused node arrives as a select change, not a click. Only a single pick is forwarded (a box or
  // shift selection stays unselected), and deselecting stays with the pane click.
  const picked = (changes: { type: string; selected?: boolean; id?: string }[]) => {
    const on = changes.filter((c) => c.type === "select" && c.selected);
    return on.length === 1 ? on[0].id : undefined;
  };

  function onNodesChange(changes: NodeChange<CanvasNode>[]) {
    const pick = picked(changes);
    if (pick) onSelect({ kind: "state", id: pick });
    for (const c of changes) {
      if (c.type === "position" && c.position) {
        const p = c.position;
        setDrag((d) => ({ ...d, [c.id]: p }));
        // Arrow-key moves (React Flow moves a selected node) are saved like a drag; a failed save snaps back.
        if (c.dragging === false && !mouseDrag.current && !readOnly) {
          const n = (keySave.current[c.id] = (keySave.current[c.id] ?? 0) + 1);
          void onMoveState(c.id, Math.round(p.x), Math.round(p.y)).finally(() => {
            if (keySave.current[c.id] === n) settleDrag(c.id);
          });
        }
      } else if (c.type === "dimensions" && c.dimensions) {
        const dims = c.dimensions;
        setSizes((s) => (s[c.id]?.width === dims.width && s[c.id]?.height === dims.height ? s : { ...s, [c.id]: dims }));
      }
    }
  }

  function onEdgesChange(changes: EdgeChange<TransitionEdgeType>[]) {
    const pick = picked(changes);
    if (pick) onSelect({ kind: "transition", id: pick });
  }

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      colorMode={isDark ? "dark" : "light"}
      minZoom={0.2}
      nodesConnectable={!readOnly}
      elementsSelectable
      deleteKeyCode={readOnly ? null : ["Backspace", "Delete"]}
      onNodesChange={onNodesChange}
      onNodeClick={(_, n) => n.id !== ANYWHERE_ID && onSelect({ kind: "state", id: n.id })}
      onEdgeClick={(_, e) => onSelect({ kind: "transition", id: e.id })}
      onEdgesChange={onEdgesChange}
      selectNodesOnDrag={false}
      onMoveStart={(e) => {
        if (e) touched.current = true;
      }}
      onInit={(rf) => {
        flow.current = rf;
      }}
      onDragOver={(e) => {
        if (readOnly || !onDropState || !e.dataTransfer.types.includes(STATE_KIND_MIME)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }}
      onDrop={(e) => {
        const kind = e.dataTransfer.getData(STATE_KIND_MIME);
        if (readOnly || !isStateKind(kind) || !flow.current) return;
        e.preventDefault();
        const p = flow.current.screenToFlowPosition({ x: e.clientX, y: e.clientY });
        onDropState?.(kind, Math.round(p.x), Math.round(p.y));
      }}
      onPaneClick={() => onSelect(null)}
      onNodeDragStart={() => {
        mouseDrag.current = true;
      }}
      onNodeDragStop={(_, n) => {
        mouseDrag.current = false;
        // Keep the drag override until the save settles, then drop it: a failed save snaps back to the server's position.
        const settle = () => settleDrag(n.id);
        if (readOnly) return settle();
        void onMoveState(n.id, Math.round(n.position.x), Math.round(n.position.y)).finally(settle);
      }}
      onConnect={(c) => {
        const from = states.find((s) => s.id === c.source);
        const to = states.find((s) => s.id === c.target);
        if (from && to) onConnect(from.key, to.key);
      }}
      onBeforeDelete={async ({ nodes: ns, edges: es }) => {
        // The parent deletes on the server; React Flow itself never removes elements. One element at a time: a
        // multi-selection deletes its first node (or edge) only.
        if (ns[0]) onDelete({ kind: "state", id: ns[0].id });
        else if (es[0]) onDelete({ kind: "transition", id: es[0].id });
        return false;
      }}
      proOptions={{ hideAttribution: true }}
      style={{ background: "var(--background)" }}
    >
      <AutoFit count={states.length + (hasAnywhere(transitions) ? 1 : 0)} ids={states.map((s) => s.id)} touched={touched} applied={applied} record={record} />
      <FitManager onNeedRoom={onNeedRoom} touched={touched} applied={applied} record={record} />
      <EdgeFocusPan />
      <CanvasTabStop onHint={onHint} coveredRight={coveredRight} />
      <LabelPlacer store={labelStore} />
      <Background gap={20} />
      <Controls showInteractive={false} />
      <MiniMap pannable zoomable nodeColor={miniMapColor} style={{ width: 128, height: 84 }} className="!hidden xl:!block" />
    </ReactFlow>
  );
}
