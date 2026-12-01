// Plan geometry. Pure functions over plan-space centimetres; nothing here knows about the screen.

import type { MarkerAttach, Vec, Wall } from './model.ts';

/** Endpoints closer than this are the same joint. */
export const JOIN_TOLERANCE = 0.5;

const EPSILON = 1e-9;

export const add = (a: Vec, b: Vec): Vec => [a[0] + b[0], a[1] + b[1]];
export const sub = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1]];
export const scale = (a: Vec, k: number): Vec => [a[0] * k, a[1] * k];
export const dot = (a: Vec, b: Vec): number => a[0] * b[0] + a[1] * b[1];
export const cross = (a: Vec, b: Vec): number => a[0] * b[1] - a[1] * b[0];
export const length = (a: Vec): number => Math.hypot(a[0], a[1]);
export const distance = (a: Vec, b: Vec): number => Math.hypot(a[0] - b[0], a[1] - b[1]);
export const samePoint = (a: Vec, b: Vec, tolerance = JOIN_TOLERANCE): boolean => distance(a, b) <= tolerance;
export const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

export function normalize(a: Vec): Vec {
  const l = length(a);
  return l < EPSILON ? [0, 0] : [a[0] / l, a[1] / l];
}

/** Plan degrees: 0 along +X, 90 along +Y -- down the page, so clockwise as drawn. */
export const angleOf = (v: Vec): number => (Math.atan2(v[1], v[0]) * 180) / Math.PI;

export function fromAngle(degrees: number): Vec {
  const radians = (degrees * Math.PI) / 180;
  return [Math.cos(radians), Math.sin(radians)];
}

/** Into (-180, 180]. */
export function normalizeDegrees(degrees: number): number {
  let d = degrees % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

// --- Walls ---

export const wallLength = (wall: Wall): number => distance(wall.start, wall.end);

export const wallDirection = (wall: Wall): Vec => normalize(sub(wall.end, wall.start));

/**
 * The wall direction turned a quarter towards +Y: (-dy, dx). Which way that looks on screen depends on
 * the wall; it is only ever used as "one side" versus "the other".
 */
export function wallNormal(wall: Wall): Vec {
  const d = wallDirection(wall);
  return [-d[1], d[0]];
}

export function projectOnSegment(p: Vec, a: Vec, b: Vec): { t: number; point: Vec; distance: number } {
  const ab = sub(b, a);
  const lengthSquared = dot(ab, ab);
  const t = lengthSquared < EPSILON ? 0 : clamp(dot(sub(p, a), ab) / lengthSquared, 0, 1);
  const point = add(a, scale(ab, t));
  return { t, point, distance: distance(p, point) };
}

/** Which ends of each wall meet another wall, at its end or partway along it. */
export function connectedEnds(walls: Wall[]): Map<string, { start: boolean; end: boolean }> {
  const touches = (p: Vec, self: Wall) =>
    walls.some((other) => other !== self && projectOnSegment(p, other.start, other.end).distance <= JOIN_TOLERANCE);

  return new Map(walls.map((wall) => [wall.id, { start: touches(wall.start, wall), end: touches(wall.end, wall) }]));
}

/**
 * The four corners of a wall's footprint. A joined end is pushed out by half the thickness so two walls
 * meeting at a corner close it, rather than each stopping at the shared centreline and leaving a notch.
 */
export function wallOutline(wall: Wall, extendStart: boolean, extendEnd: boolean): Vec[] {
  const d = wallDirection(wall);
  const n: Vec = [-d[1], d[0]];
  const half = wall.thickness / 2;
  const a = extendStart ? sub(wall.start, scale(d, half)) : wall.start;
  const b = extendEnd ? add(wall.end, scale(d, half)) : wall.end;
  return [add(a, scale(n, half)), add(b, scale(n, half)), sub(b, scale(n, half)), sub(a, scale(n, half))];
}

// --- Polygons ---

/** Shoelace. Positive when the polygon runs anticlockwise in the maths sense, whatever the screen shows. */
export function polygonArea(points: Vec[]): number {
  let twice = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    twice += a[0] * b[1] - b[0] * a[1];
  }
  return twice / 2;
}

export function pointInPolygon(p: Vec, polygon: Vec[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i];
    const b = polygon[j];
    if (a[1] > p[1] !== b[1] > p[1]) {
      const crossingX = a[0] + ((p[1] - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
      if (p[0] < crossingX) inside = !inside;
    }
  }
  return inside;
}

export function polygonCentroid(points: Vec[]): Vec {
  const area = polygonArea(points);
  if (Math.abs(area) < EPSILON) {
    const sum = points.reduce((acc, p) => add(acc, p), [0, 0] as Vec);
    return scale(sum, 1 / Math.max(points.length, 1));
  }
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    const f = a[0] * b[1] - b[0] * a[1];
    cx += (a[0] + b[0]) * f;
    cy += (a[1] + b[1]) * f;
  }
  return [cx / (6 * area), cy / (6 * area)];
}

/**
 * A point inside the polygon. The centroid when that is inside, which it is for any convex room;
 * otherwise the middle of the widest span across the centroid's row -- an L-shaped room's centroid can
 * sit outside the room altogether.
 */
export function interiorPoint(polygon: Vec[]): Vec {
  const centroid = polygonCentroid(polygon);
  if (pointInPolygon(centroid, polygon)) return centroid;

  const y = centroid[1];
  const crossings: number[] = [];
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i];
    const b = polygon[j];
    if (a[1] > y !== b[1] > y) crossings.push(a[0] + ((y - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
  }
  crossings.sort((p, q) => p - q);

  let best: Vec = centroid;
  let bestWidth = -1;
  for (let i = 0; i + 1 < crossings.length; i += 2) {
    const width = crossings[i + 1] - crossings[i];
    if (width > bestWidth) {
      bestWidth = width;
      best = [(crossings[i] + crossings[i + 1]) / 2, y];
    }
  }
  return best;
}

/** Drops points that sit on a straight line between their neighbours, and repeats. */
export function removeCollinear(points: Vec[]): Vec[] {
  const out = points.filter((p, i) => !samePoint(p, points[(i + 1) % points.length], 0.01));
  let changed = true;
  while (changed && out.length > 3) {
    changed = false;
    for (let i = 0; i < out.length; i++) {
      const prev = out[(i - 1 + out.length) % out.length];
      const next = out[(i + 1) % out.length];
      const a = sub(out[i], prev);
      const b = sub(next, out[i]);
      const scaleAB = length(a) * length(b);
      if (scaleAB < EPSILON || (Math.abs(cross(a, b)) / scaleAB < 1e-6 && dot(a, b) > 0)) {
        out.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  return out;
}

// --- Rooms from walls ---

interface GraphEdge {
  a: number;
  b: number;
  half: number;
}

interface HalfEdge {
  from: number;
  to: number;
  edge: number;
}

/**
 * Walls as a planar graph. Every endpoint is a node, and so is every point where one wall ends partway
 * along another: a T-junction splits the wall it meets, or no loop could ever turn through it.
 */
function buildGraph(walls: Wall[]): { nodes: Vec[]; edges: GraphEdge[] } {
  const nodes: Vec[] = [];
  const nodeAt = (p: Vec): number => {
    const found = nodes.findIndex((n) => samePoint(n, p));
    if (found >= 0) return found;
    nodes.push([p[0], p[1]]);
    return nodes.length - 1;
  };

  const solid = walls.filter((w) => wallLength(w) > JOIN_TOLERANCE);
  const ends = solid.flatMap((w) => [w.start, w.end]);
  const edges: GraphEdge[] = [];
  const seen = new Set<string>();

  for (const wall of solid) {
    const cuts: { t: number; p: Vec }[] = [
      { t: 0, p: wall.start },
      { t: 1, p: wall.end },
    ];
    for (const p of ends) {
      const hit = projectOnSegment(p, wall.start, wall.end);
      if (hit.distance <= JOIN_TOLERANCE && hit.t > 1e-6 && hit.t < 1 - 1e-6) cuts.push({ t: hit.t, p: hit.point });
    }
    cuts.sort((x, y) => x.t - y.t);

    for (let i = 0; i + 1 < cuts.length; i++) {
      const a = nodeAt(cuts[i].p);
      const b = nodeAt(cuts[i + 1].p);
      if (a === b) continue;
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ a, b, half: wall.thickness / 2 });
    }
  }

  return { nodes, edges };
}

/**
 * Every face of the graph, as loops of half-edges. At each node the walk takes the edge just before the
 * way back in angle order -- the sharpest left turn -- which takes every bounded face round anticlockwise
 * (positive area) and the unbounded outside the other way.
 */
function traceFaces(nodes: Vec[], edges: GraphEdge[]): { half: HalfEdge[]; faces: number[][] } {
  // Half-edges in pairs, so the twin of h is h ^ 1.
  const half: HalfEdge[] = [];
  edges.forEach((edge, index) => {
    half.push({ from: edge.a, to: edge.b, edge: index }, { from: edge.b, to: edge.a, edge: index });
  });

  const heading = (h: number): number => {
    const d = sub(nodes[half[h].to], nodes[half[h].from]);
    return Math.atan2(d[1], d[0]);
  };

  const outgoing: number[][] = nodes.map(() => []);
  half.forEach((h, index) => outgoing[h.from].push(index));
  for (const list of outgoing) list.sort((x, y) => heading(x) - heading(y));

  const slot = new Map<number, number>();
  outgoing.forEach((list) => list.forEach((h, index) => slot.set(h, index)));

  const visited = new Uint8Array(half.length);
  const faces: number[][] = [];

  for (let start = 0; start < half.length; start++) {
    if (visited[start]) continue;
    const face: number[] = [];
    let h = start;
    while (!visited[h]) {
      visited[h] = 1;
      face.push(h);
      const around = outgoing[half[h].to];
      const back = slot.get(h ^ 1) ?? 0;
      h = around[(back - 1 + around.length) % around.length];
    }
    faces.push(face);
  }

  return { half, faces };
}

/** A wall that stops inside a room is walked out and straight back. Those there-and-backs are not room edges. */
function removeSpikes(face: number[]): number[] {
  const result = [...face];
  let changed = true;
  while (changed && result.length >= 2) {
    changed = false;
    for (let i = 0; i < result.length; i++) {
      const j = (i + 1) % result.length;
      if ((result[i] ^ 1) === result[j]) {
        if (j === 0) {
          result.splice(i, 1);
          result.splice(0, 1);
        } else {
          result.splice(i, 2);
        }
        changed = true;
        break;
      }
    }
  }
  return result;
}

/**
 * Moves each edge of an anticlockwise loop inward by its own wall's half-thickness and joins them up:
 * centrelines in, wall faces out.
 */
function offsetInward(loop: { from: Vec; to: Vec; half: number }[]): Vec[] {
  const lines = loop.map((edge) => {
    const dir = normalize(sub(edge.to, edge.from));
    // Left of travel, and an anticlockwise loop keeps its inside on the left.
    const inward: Vec = [-dir[1], dir[0]];
    return { point: add(edge.from, scale(inward, edge.half)), dir, inward, half: edge.half, corner: edge.from };
  });

  const out: Vec[] = [];
  for (let i = 0; i < lines.length; i++) {
    const prev = lines[(i - 1 + lines.length) % lines.length];
    const cur = lines[i];
    const turn = cross(prev.dir, cur.dir);

    if (Math.abs(turn) < 1e-6) {
      // Straight on, where a wall was split at a junction: no corner to find -- or a step, where the two
      // pieces differ in thickness.
      const a = add(cur.corner, scale(prev.inward, prev.half));
      const b = add(cur.corner, scale(cur.inward, cur.half));
      out.push(a);
      if (!samePoint(a, b, 0.01)) out.push(b);
    } else {
      const t = cross(sub(cur.point, prev.point), cur.dir) / turn;
      out.push(add(prev.point, scale(prev.dir, t)));
    }
  }

  return removeCollinear(out);
}

/**
 * The room around a point: the smallest closed loop of walls containing it, as the inside faces of those
 * walls. Null when the walls do not close round the point.
 */
export function detectRoom(walls: Wall[], seed: Vec): Vec[] | null {
  const { nodes, edges } = buildGraph(walls);
  if (edges.length < 3) return null;

  const { half, faces } = traceFaces(nodes, edges);

  let best: { loop: number[]; area: number } | null = null;
  for (const face of faces) {
    const loop = removeSpikes(face);
    if (loop.length < 3) continue;

    const polygon = loop.map((h) => nodes[half[h].from]);
    const area = polygonArea(polygon);

    // The outside runs the other way round, so its area is negative.
    if (area <= 1) continue;
    if (!pointInPolygon(seed, polygon)) continue;
    if (!best || area < best.area) best = { loop, area };
  }

  if (!best) return null;

  return offsetInward(
    best.loop.map((h) => ({
      from: nodes[half[h].from],
      to: nodes[half[h].to],
      half: edges[half[h].edge].half,
    })),
  );
}

// --- Marker ---

/** Where a wall-hung marker is and the way it faces, or null if its wall is gone. */
export function resolveMarker(attach: MarkerAttach, walls: Wall[]): { position: Vec; facing: number } | null {
  const wall = walls.find((w) => w.id === attach.wallId);
  if (!wall) return null;

  const wallLen = wallLength(wall);
  if (wallLen < EPSILON) return null;

  const outward = scale(wallNormal(wall), attach.side);
  const along = add(wall.start, scale(wallDirection(wall), clamp(attach.offset, 0, wallLen)));

  return {
    position: add(along, scale(outward, wall.thickness / 2 + attach.standoff)),
    facing: normalizeDegrees(angleOf(outward) + attach.yaw),
  };
}
