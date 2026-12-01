// The plan view: draws the plan and turns pointer input into edits.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

import {
  addOpening,
  addRoomAt,
  findWall,
  moveNode,
  moveWall,
  placeMarkerFree,
  placeMarkerOnWall,
  roomAt,
  tidyPlan,
  updateMarker,
  updateOpening,
  wallNodes,
} from './editing.ts';
import {
  add,
  angleOf,
  clamp,
  connectedEnds,
  distance,
  fromAngle,
  interiorPoint,
  length,
  normalizeDegrees,
  polygonArea,
  projectOnSegment,
  scale,
  sub,
  wallDirection,
  wallLength,
  wallNormal,
  wallOutline,
} from './geometry.ts';
import type { Opening, Plan, Selection, Tool, Units, Vec, Wall, WallDraft } from './model.ts';
import { formatArea, formatLength } from './units.ts';

/** screen = plan * scale + translation. Scale is pixels per centimetre. */
interface View {
  scale: number;
  tx: number;
  ty: number;
}

export interface CanvasProps {
  plan: Plan;
  units: Units;
  tool: Tool;
  selection: Selection;
  draft: WallDraft;
  /** Bumped to ask for the view to fit the plan. */
  fitRequest: number;
  onSelect(selection: Selection): void;
  onDraftChange(draft: WallDraft): void;
  onPlaceDraftPoint(point: Vec): void;
  onFinishDraft(): void;
  onPreview(plan: Plan): void;
  onCommit(plan: Plan, origin?: Plan): void;
  onMessage(text: string): void;
  onToolChange(tool: Tool): void;
}

type Drag =
  | { kind: 'pan'; startClient: Vec; startView: View; moved: boolean }
  | { kind: 'node'; origin: Plan; node: Vec; startClient: Vec; moved: boolean }
  | { kind: 'wall'; origin: Plan; wallId: string; startPlan: Vec; startClient: Vec; moved: boolean }
  | { kind: 'opening'; origin: Plan; wallId: string; openingId: string; grab: number; startClient: Vec; moved: boolean }
  | { kind: 'marker'; origin: Plan; grab: Vec; startClient: Vec; moved: boolean };

type Hit =
  | { kind: 'node'; point: Vec }
  | { kind: 'marker' }
  | { kind: 'opening'; wallId: string; openingId: string; along: number }
  | { kind: 'wall'; wallId: string; along: number }
  | { kind: 'room'; roomId: string }
  | null;

type SnapKind = 'joint' | 'wall' | 'angle' | 'grid' | 'free';

/** A press that moves less than this is a click. */
const DRAG_THRESHOLD_PX = 4;
const SNAP_PX = 10;
const HIT_PX = 8;
const ANGLE_STEP_DEGREES = 15;

const points = (list: Vec[]): string => list.map((p) => `${p[0]},${p[1]}`).join(' ');

const TOOL_HINTS: Record<Tool, string> = {
  select: 'Drag joints, walls, openings or the marker · Shift: no snapping · Right-drag or Space-drag: pan · F: fit',
  wall: 'Click to place points, or type a length and press Enter · Click the first point to close a room · Shift: any angle · Esc: stop',
  room: 'Click inside a closed set of walls',
  door: 'Click on a wall',
  window: 'Click on a wall',
  passage: 'Click on a wall',
  marker: "Click the wall the screen faces out from, on the room side · Then set how far out it stands",
};

export function Canvas(props: CanvasProps) {
  const { plan, units, tool, selection, draft } = props;

  const svgRef = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState({ width: 800, height: 600 });
  const sizeRef = useRef(size);
  sizeRef.current = size;

  const [view, setView] = useState<View>({ scale: 0.5, tx: 400, ty: 300 });
  const viewRef = useRef(view);
  viewRef.current = view;

  const dragRef = useRef<Drag | null>(null);
  const previewRef = useRef<Plan | null>(null);
  const spaceHeldRef = useRef(false);
  const [panning, setPanning] = useState(false);
  const [pointer, setPointer] = useState<Vec | null>(null);
  const [snapMark, setSnapMark] = useState<{ point: Vec; kind: SnapKind } | null>(null);

  // --- Size, zoom, fit ---

  useLayoutEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const observer = new ResizeObserver(([entry]) => {
      setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(svg);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    // Registered by hand: React's wheel listener is passive, and a passive listener cannot stop the
    // page scrolling instead of zooming.
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = svg.getBoundingClientRect();
      const mx = event.clientX - rect.left;
      const my = event.clientY - rect.top;
      setView((v) => {
        const next = clamp(v.scale * Math.exp(-event.deltaY * 0.0015), 0.02, 20);
        const k = next / v.scale;
        return { scale: next, tx: mx - (mx - v.tx) * k, ty: my - (my - v.ty) * k };
      });
    };
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
  }, []);

  useEffect(() => {
    const typing = (target: EventTarget | null) =>
      target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));
    const down = (event: KeyboardEvent) => {
      if (event.code === 'Space' && !typing(event.target)) {
        spaceHeldRef.current = true;
        event.preventDefault();
      }
    };
    const up = (event: KeyboardEvent) => {
      if (event.code === 'Space') spaceHeldRef.current = false;
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  }, []);

  const fit = useCallback(() => {
    const all: Vec[] = [
      ...plan.walls.flatMap((w) => [w.start, w.end]),
      ...plan.rooms.flatMap((r) => r.points),
      ...(plan.marker ? [plan.marker.position] : []),
    ];
    const { width, height } = sizeRef.current;
    if (!all.length) {
      setView({ scale: 0.5, tx: width / 2, ty: height / 2 });
      return;
    }
    const xs = all.map((p) => p[0]);
    const ys = all.map((p) => p[1]);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const pad = 70;
    const s = clamp(
      Math.min((width - 2 * pad) / Math.max(maxX - minX, 100), (height - 2 * pad) / Math.max(maxY - minY, 100)),
      0.02,
      20,
    );
    setView({ scale: s, tx: width / 2 - ((minX + maxX) / 2) * s, ty: height / 2 - ((minY + maxY) / 2) * s });
  }, [plan]);

  useEffect(() => {
    if (props.fitRequest > 0) fit();
    // Only when asked, so `fit` is deliberately not a dependency: fitting on every edit would yank the view about.
  }, [props.fitRequest]);

  // --- Coordinates, snapping, hit testing ---

  const toPlan = (clientX: number, clientY: number): Vec => {
    const rect = svgRef.current!.getBoundingClientRect();
    const v = viewRef.current;
    return [(clientX - rect.left - v.tx) / v.scale, (clientY - rect.top - v.ty) / v.scale];
  };

  /** Half an inch or a centimetre: the finest anything snaps to. */
  const fineStep = units === 'ftin' ? 1.27 : 1;
  /** An inch or 5 cm: where a free point lands. */
  const gridStep = units === 'ftin' ? 2.54 : 5;
  const roundTo = (value: number, step: number) => Math.round(value / step) * step;
  const toGrid = (p: Vec): Vec => [roundTo(p[0], gridStep), roundTo(p[1], gridStep)];

  /**
   * Where a point lands: on a joint, else on a wall, else at a whole angle from the last point, else on
   * the grid. `source` is the plan as it was before a drag, so the thing being dragged never snaps to itself.
   */
  function snap(raw: Vec, options: { source: Plan; from?: Vec; ignore?: Vec; free: boolean }): { point: Vec; kind: SnapKind } {
    const tolerance = SNAP_PX / viewRef.current.scale;
    const ignored = (p: Vec) => options.ignore !== undefined && distance(p, options.ignore) <= 0.5;

    let best: { point: Vec; d: number } | null = null;
    for (const node of wallNodes(options.source)) {
      if (ignored(node)) continue;
      const d = distance(raw, node);
      if (d <= tolerance && (!best || d < best.d)) best = { point: node, d };
    }
    if (best) return { point: best.point, kind: 'joint' };

    for (const wall of options.source.walls) {
      if (ignored(wall.start) || ignored(wall.end)) continue;
      const hit = projectOnSegment(raw, wall.start, wall.end);
      if (hit.distance <= tolerance && (!best || hit.distance < best.d)) best = { point: hit.point, d: hit.distance };
    }
    if (best) return { point: best.point, kind: 'wall' };

    if (options.free) return { point: raw, kind: 'free' };

    if (options.from) {
      const delta = sub(raw, options.from);
      const len = length(delta);
      if (len > 1e-6) {
        const angle = roundTo(angleOf(delta), ANGLE_STEP_DEGREES);
        return { point: add(options.from, scale(fromAngle(angle), roundTo(len, fineStep))), kind: 'angle' };
      }
    }

    return { point: toGrid(raw), kind: 'grid' };
  }

  function hitTest(p: Vec, withJoints: boolean): Hit {
    const tolerance = HIT_PX / viewRef.current.scale;

    if (withJoints) {
      for (const node of wallNodes(plan)) {
        if (distance(p, node) <= tolerance) return { kind: 'node', point: node };
      }
    }

    const marker = plan.marker;
    if (marker?.placed && distance(p, marker.position) <= Math.max(marker.displayWidth / 2, tolerance * 1.5)) {
      return { kind: 'marker' };
    }

    let nearest: { wall: Wall; along: number; d: number } | null = null;
    for (const wall of plan.walls) {
      const hit = projectOnSegment(p, wall.start, wall.end);
      if (hit.distance <= wall.thickness / 2 + tolerance && (!nearest || hit.distance < nearest.d)) {
        nearest = { wall, along: hit.t * wallLength(wall), d: hit.distance };
      }
    }
    if (nearest) {
      const { wall, along } = nearest;
      const opening = wall.openings.find((o) => along >= o.offset && along <= o.offset + o.width);
      if (opening) return { kind: 'opening', wallId: wall.id, openingId: opening.id, along };
      return { kind: 'wall', wallId: wall.id, along };
    }

    const room = roomAt(plan, p);
    return room ? { kind: 'room', roomId: room.id } : null;
  }

  // --- Pointer input ---

  const preview = (next: Plan) => {
    previewRef.current = next;
    props.onPreview(next);
  };

  const startPan = (client: Vec) => {
    dragRef.current = { kind: 'pan', startClient: client, startView: viewRef.current, moved: false };
  };

  const onPointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    const svg = svgRef.current;
    if (!svg) return;
    const client: Vec = [event.clientX, event.clientY];

    if (event.button === 1 || event.button === 2 || (event.button === 0 && spaceHeldRef.current)) {
      event.preventDefault();
      svg.setPointerCapture(event.pointerId);
      startPan(client);
      return;
    }
    if (event.button !== 0) return;

    const p = toPlan(event.clientX, event.clientY);

    switch (tool) {
      case 'select': {
        svg.setPointerCapture(event.pointerId);
        const hit = hitTest(p, true);

        if (!hit || hit.kind === 'room') {
          props.onSelect(hit ? { kind: 'room', id: hit.roomId } : null);
          startPan(client);
          return;
        }

        switch (hit.kind) {
          case 'node':
            dragRef.current = { kind: 'node', origin: plan, node: hit.point, startClient: client, moved: false };
            return;

          case 'marker':
            props.onSelect({ kind: 'marker' });
            dragRef.current = { kind: 'marker', origin: plan, grab: sub(p, plan.marker!.position), startClient: client, moved: false };
            return;

          case 'opening': {
            props.onSelect({ kind: 'opening', wallId: hit.wallId, id: hit.openingId });
            const opening = findWall(plan, hit.wallId)?.openings.find((o) => o.id === hit.openingId);
            dragRef.current = {
              kind: 'opening',
              origin: plan,
              wallId: hit.wallId,
              openingId: hit.openingId,
              grab: hit.along - (opening?.offset ?? 0),
              startClient: client,
              moved: false,
            };
            return;
          }

          case 'wall':
            props.onSelect({ kind: 'wall', id: hit.wallId });
            dragRef.current = { kind: 'wall', origin: plan, wallId: hit.wallId, startPlan: p, startClient: client, moved: false };
            return;
        }
        return;
      }

      case 'wall': {
        const from = draft.points[draft.points.length - 1];
        props.onPlaceDraftPoint(snap(p, { source: plan, from, free: event.shiftKey }).point);
        return;
      }

      case 'room': {
        const existing = roomAt(plan, p);
        if (existing) {
          props.onSelect({ kind: 'room', id: existing.id });
          return;
        }
        const added = addRoomAt(plan, p);
        if (!added) {
          props.onMessage('The walls do not close round that point. Join them up, then try again.');
          return;
        }
        props.onCommit(added.plan);
        props.onSelect({ kind: 'room', id: added.id });
        return;
      }

      case 'door':
      case 'window':
      case 'passage': {
        const hit = hitTest(p, false);
        if (!hit || (hit.kind !== 'wall' && hit.kind !== 'opening')) {
          props.onMessage(`Click on a wall to put the ${tool} in it.`);
          return;
        }
        const added = addOpening(plan, hit.wallId, tool, hit.along);
        if (added) {
          props.onCommit(added.plan);
          props.onSelect({ kind: 'opening', wallId: hit.wallId, id: added.id });
        }
        return;
      }

      case 'marker': {
        const hit = hitTest(p, false);
        const next =
          hit && (hit.kind === 'wall' || hit.kind === 'opening') ? placeMarkerOnWall(plan, hit.wallId, p) : placeMarkerFree(plan, toGrid(p));
        props.onCommit(next);
        props.onSelect({ kind: 'marker' });
        props.onToolChange('select');
        return;
      }
    }
  };

  const onPointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const p = toPlan(event.clientX, event.clientY);
    setPointer(p);

    const drag = dragRef.current;
    if (drag) {
      const client: Vec = [event.clientX, event.clientY];
      if (!drag.moved && distance(client, drag.startClient) < DRAG_THRESHOLD_PX) return;
      drag.moved = true;

      switch (drag.kind) {
        case 'pan':
          setPanning(true);
          setView({
            ...drag.startView,
            tx: drag.startView.tx + client[0] - drag.startClient[0],
            ty: drag.startView.ty + client[1] - drag.startClient[1],
          });
          return;

        case 'node': {
          const landed = snap(p, { source: drag.origin, ignore: drag.node, free: event.shiftKey });
          setSnapMark(landed.kind === 'joint' || landed.kind === 'wall' ? landed : null);
          preview(moveNode(drag.origin, drag.node, landed.point));
          return;
        }

        case 'wall': {
          const delta = sub(p, drag.startPlan);
          preview(moveWall(drag.origin, drag.wallId, event.shiftKey ? delta : toGrid(delta)));
          return;
        }

        case 'opening': {
          const wall = findWall(drag.origin, drag.wallId);
          const opening = wall?.openings.find((o) => o.id === drag.openingId);
          if (!wall || !opening) return;
          const along = projectOnSegment(p, wall.start, wall.end).t * wallLength(wall);
          const offset = clamp(roundTo(along - drag.grab, fineStep), 0, wallLength(wall) - opening.width);
          preview(updateOpening(drag.origin, drag.wallId, drag.openingId, { offset }));
          return;
        }

        case 'marker': {
          const marker = drag.origin.marker;
          if (!marker) return;
          const target = sub(p, drag.grab);
          const wall = marker.attach ? findWall(drag.origin, marker.attach.wallId) : undefined;
          if (marker.attach && wall) {
            const along = projectOnSegment(target, wall.start, wall.end).t * wallLength(wall);
            preview(updateMarker(drag.origin, { attach: { ...marker.attach, offset: roundTo(along, fineStep) } }));
          } else {
            preview(updateMarker(drag.origin, { position: event.shiftKey ? target : toGrid(target) }));
          }
          return;
        }
      }
    }

    if (tool === 'wall') {
      const from = draft.points[draft.points.length - 1];
      const landed = snap(p, { source: plan, from, free: event.shiftKey });
      setSnapMark(landed.kind === 'joint' || landed.kind === 'wall' ? landed : null);
      props.onDraftChange({ ...draft, cursor: landed.point });
    } else if (snapMark) {
      setSnapMark(null);
    }
  };

  const endDrag = (event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    dragRef.current = null;
    setPanning(false);
    setSnapMark(null);
    const svg = svgRef.current;
    if (svg?.hasPointerCapture(event.pointerId)) svg.releasePointerCapture(event.pointerId);

    const final = previewRef.current;
    previewRef.current = null;
    if (!drag || !drag.moved || drag.kind === 'pan' || !final) return;

    // Joint and wall drags can pull a wall down to nothing; those go once the drag is over.
    props.onCommit(drag.kind === 'node' || drag.kind === 'wall' ? tidyPlan(final) : final, drag.origin);
  };

  // --- Drawing ---

  const s = view.scale;
  const px = (n: number) => n / s;
  const ends = useMemo(() => connectedEnds(plan.walls), [plan.walls]);
  const joints = useMemo(() => wallNodes(plan), [plan]);

  const selectedWallId =
    selection?.kind === 'wall' ? selection.id : selection?.kind === 'opening' ? selection.wallId : null;

  const grid = useMemo(() => {
    const steps = [10, 25, 50, 100, 250, 500, 1000];
    const minor = steps.find((step) => step * s >= 12) ?? 1000;
    const major = minor < 100 ? 100 : minor * 10;
    const x0 = -view.tx / s;
    const x1 = (size.width - view.tx) / s;
    const y0 = -view.ty / s;
    const y1 = (size.height - view.ty) / s;
    const path = (step: number) => {
      let d = '';
      for (let x = Math.floor(x0 / step) * step; x <= x1; x += step) d += `M${x} ${y0}V${y1}`;
      for (let y = Math.floor(y0 / step) * step; y <= y1; y += step) d += `M${x0} ${y}H${x1}`;
      return d;
    };
    return { minor: path(minor), major: path(major) };
  }, [s, view.tx, view.ty, size.width, size.height]);

  const draftLast = draft.points[draft.points.length - 1];
  const scaleBar = [10, 25, 50, 100, 200, 500, 1000, 2000].find((cm) => cm * s >= 60) ?? 2000;

  return (
    <div className="canvas-wrap">
      <svg
        ref={svgRef}
        className={`canvas tool-${tool}${panning ? ' panning' : ''}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={() => setPointer(null)}
        onDoubleClick={() => tool === 'wall' && props.onFinishDraft()}
        onContextMenu={(event) => event.preventDefault()}
      >
        <g transform={`translate(${view.tx} ${view.ty}) scale(${s})`}>
          <path d={grid.minor} className="grid-minor" />
          <path d={grid.major} className="grid-major" />
          <path d={`M${px(-12)} 0H${px(12)}M0 ${px(-12)}V${px(12)}`} className="origin" />

          {plan.rooms.map(
            (room) =>
              room.points.length >= 3 && (
                <polygon
                  key={room.id}
                  points={points(room.points)}
                  className={`room${selection?.kind === 'room' && selection.id === room.id ? ' selected' : ''}`}
                />
              ),
          )}

          {plan.walls.map((wall) => {
            const joined = ends.get(wall.id);
            return (
              <polygon
                key={wall.id}
                points={points(wallOutline(wall, joined?.start ?? false, joined?.end ?? false))}
                className={`wall${wall.id === selectedWallId ? ' selected' : ''}`}
              />
            );
          })}

          {plan.walls.flatMap((wall) =>
            wall.openings.map((opening) => (
              <OpeningShape
                key={opening.id}
                wall={wall}
                opening={opening}
                selected={selection?.kind === 'opening' && selection.id === opening.id}
              />
            )),
          )}

          {plan.walls.map((wall) => {
            const wallLen = wallLength(wall);
            if (wallLen * s < 45) return null;
            const d = wallDirection(wall);
            const n = wallNormal(wall);
            const mid = add(scale(add(wall.start, wall.end), 0.5), scale(n, wall.thickness / 2 + px(11)));
            let angle = angleOf(d);
            if (angle > 90 || angle <= -90) angle += 180;
            return (
              <text
                key={wall.id}
                className="dimension"
                transform={`translate(${mid[0]} ${mid[1]}) rotate(${angle})`}
                fontSize={px(11)}
                textAnchor="middle"
                dominantBaseline="middle"
              >
                {formatLength(wallLen, units)}
              </text>
            );
          })}

          {plan.rooms.map((room) => {
            if (room.points.length < 3) return null;
            const at = interiorPoint(room.points);
            return (
              <g key={room.id} className="room-label">
                <text x={at[0]} y={at[1]} fontSize={px(13)} textAnchor="middle">
                  {room.name}
                </text>
                <text x={at[0]} y={at[1] + px(15)} fontSize={px(11)} textAnchor="middle" className="muted">
                  {formatArea(Math.abs(polygonArea(room.points)), units)}
                </text>
              </g>
            );
          })}

          {selectedWallId &&
            (() => {
              const wall = findWall(plan, selectedWallId);
              if (!wall) return null;
              // Distances are measured from the start, so show which end that is.
              return (
                <g className="wall-ends">
                  <circle cx={wall.start[0]} cy={wall.start[1]} r={px(5)} className="start" />
                  <circle cx={wall.end[0]} cy={wall.end[1]} r={px(5)} className="end" />
                </g>
              );
            })()}

          {plan.marker?.placed &&
            (() => {
              const marker = plan.marker;
              const facing = fromAngle(marker.facing);
              const across: Vec = [-facing[1], facing[0]];
              const half = marker.displayWidth / 2;
              const tip = add(marker.position, scale(facing, Math.max(45, px(36))));
              const head = px(9);
              const back = sub(tip, scale(facing, head));
              return (
                <g className={`marker${selection?.kind === 'marker' ? ' selected' : ''}`}>
                  <line
                    x1={marker.position[0] + across[0] * half}
                    y1={marker.position[1] + across[1] * half}
                    x2={marker.position[0] - across[0] * half}
                    y2={marker.position[1] - across[1] * half}
                    className="marker-screen"
                  />
                  <line x1={marker.position[0]} y1={marker.position[1]} x2={tip[0]} y2={tip[1]} className="marker-facing" />
                  <polygon points={points([tip, add(back, scale(across, head * 0.6)), sub(back, scale(across, head * 0.6))])} />
                  <text
                    x={marker.position[0] - facing[0] * px(14)}
                    y={marker.position[1] - facing[1] * px(14)}
                    fontSize={px(11)}
                    textAnchor="middle"
                    dominantBaseline="middle"
                  >
                    Marker
                  </text>
                </g>
              );
            })()}

          {tool === 'select' &&
            joints.map((joint, index) => <circle key={index} cx={joint[0]} cy={joint[1]} r={px(4)} className="joint" />)}

          {tool === 'wall' && draftLast && draft.cursor && (
            <g className="draft">
              {draft.points.length > 1 && <polyline points={points(draft.points)} className="draft-run" />}
              <polygon
                points={points(
                  wallOutline(
                    { id: 'draft', start: draftLast, end: draft.cursor, thickness: plan.defaults.wallThickness, height: 0, baseElevation: 0, openings: [] },
                    false,
                    false,
                  ),
                )}
                className="draft-wall"
              />
              <text x={draft.cursor[0] + px(12)} y={draft.cursor[1] - px(12)} fontSize={px(12)} className="draft-label">
                {formatLength(distance(draftLast, draft.cursor), units)} · {normalizeDegrees(angleOf(sub(draft.cursor, draftLast))).toFixed(1)}°
              </text>
            </g>
          )}

          {tool === 'wall' && draft.cursor && (
            <circle cx={draft.cursor[0]} cy={draft.cursor[1]} r={px(3)} className="draft-cursor" />
          )}

          {snapMark &&
            (snapMark.kind === 'joint' ? (
              <rect
                x={snapMark.point[0] - px(6)}
                y={snapMark.point[1] - px(6)}
                width={px(12)}
                height={px(12)}
                className="snap"
              />
            ) : (
              <circle cx={snapMark.point[0]} cy={snapMark.point[1]} r={px(6)} className="snap" />
            ))}
        </g>

        <g className="scale-bar" transform={`translate(${size.width - scaleBar * s - 20} ${size.height - 24})`}>
          <path d={`M0 -5V0H${scaleBar * s}V-5`} />
          <text x={(scaleBar * s) / 2} y={-8} textAnchor="middle">
            {formatLength(scaleBar, units)}
          </text>
        </g>
      </svg>

      <div className="canvas-hint">{TOOL_HINTS[tool]}</div>
      {pointer && (
        <div className="canvas-pointer">
          {formatLength(pointer[0], units)}, {formatLength(pointer[1], units)}
        </div>
      )}
    </div>
  );
}

/** A gap in a wall, drawn the way plans draw them: a swing for a door, glazing for a window. */
function OpeningShape({ wall, opening, selected }: { wall: Wall; opening: Opening; selected: boolean }) {
  const d = wallDirection(wall);
  const n = wallNormal(wall);
  const half = wall.thickness / 2;
  const a = add(wall.start, scale(d, opening.offset));
  const b = add(wall.start, scale(d, opening.offset + opening.width));
  const cover = [add(a, scale(n, half + 0.5)), add(b, scale(n, half + 0.5)), sub(b, scale(n, half + 0.5)), sub(a, scale(n, half + 0.5))];
  const jamb = (p: Vec) => <line x1={p[0] + n[0] * half} y1={p[1] + n[1] * half} x2={p[0] - n[0] * half} y2={p[1] - n[1] * half} />;

  let symbol = null;
  if (opening.type === 'window') {
    const inset = half / 3;
    symbol = (
      <>
        <line x1={a[0] + n[0] * inset} y1={a[1] + n[1] * inset} x2={b[0] + n[0] * inset} y2={b[1] + n[1] * inset} />
        <line x1={a[0] - n[0] * inset} y1={a[1] - n[1] * inset} x2={b[0] - n[0] * inset} y2={b[1] - n[1] * inset} />
      </>
    );
  } else if (opening.type === 'door') {
    const hinge = add(a, scale(n, half));
    const leafEnd = add(hinge, scale(n, opening.width));
    const closed = add(b, scale(n, half));
    // The swing runs from along the wall to straight out of it: a quarter turn the positive way, so sweep 1.
    symbol = (
      <>
        <line x1={hinge[0]} y1={hinge[1]} x2={leafEnd[0]} y2={leafEnd[1]} />
        <path d={`M${closed[0]} ${closed[1]}A${opening.width} ${opening.width} 0 0 1 ${leafEnd[0]} ${leafEnd[1]}`} className="swing" />
      </>
    );
  }

  return (
    <g className={`opening opening-${opening.type}${selected ? ' selected' : ''}`}>
      <polygon points={points(cover)} className="opening-cover" />
      {jamb(a)}
      {jamb(b)}
      {symbol}
    </g>
  );
}
