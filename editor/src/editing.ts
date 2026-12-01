// Edits to a plan. Every function returns a new plan and leaves its argument alone, which is what makes
// undo a list of plans rather than a list of inverse operations.

import {
  add,
  clamp,
  detectRoom,
  dot,
  fromAngle,
  interiorPoint,
  JOIN_TOLERANCE,
  pointInPolygon,
  polygonArea,
  projectOnSegment,
  resolveMarker,
  samePoint,
  scale,
  sub,
  wallDirection,
  wallLength,
  wallNormal,
} from './geometry.ts';
import {
  MARKER_DEFAULTS,
  newId,
  OPENING_DEFAULTS,
  type Marker,
  type Opening,
  type OpeningType,
  type Plan,
  type Room,
  type Selection,
  type Vec,
  type Wall,
} from './model.ts';

// --- Derived state ---

/**
 * Brings everything worked out from the walls back into line with them: a wall-hung marker's position
 * and facing, and the outline of each room that follows its walls. Run after every edit.
 */
export function normalizePlan(plan: Plan): Plan {
  let marker = plan.marker;
  if (marker?.attach) {
    const resolved = resolveMarker(marker.attach, plan.walls);
    // Wall deleted: keep the marker where it was, no longer hung on anything.
    marker = resolved ? { ...marker, ...resolved } : { ...marker, attach: undefined };
  }

  const rooms = plan.rooms.map((room) => {
    if (!room.auto) return room;
    const points = detectRoom(plan.walls, room.auto.seed);
    // Walls opened up: keep the last good outline rather than lose the room.
    if (!points) return room;
    // Re-seed from the room as it now is, so the seed stays inside it as walls move.
    return { ...room, points, auto: { seed: interiorPoint(points) } };
  });

  return { ...plan, marker, rooms };
}

/** Drops walls dragged down to nothing, and keeps openings inside the walls they are in. */
export function tidyPlan(plan: Plan): Plan {
  const walls = plan.walls
    .filter((wall) => wallLength(wall) > JOIN_TOLERANCE)
    .map((wall) => {
      const wallLen = wallLength(wall);
      const openings = wall.openings.map((opening) => {
        const width = Math.min(opening.width, wallLen);
        return { ...opening, width, offset: clamp(opening.offset, 0, wallLen - width) };
      });
      return { ...wall, openings };
    });
  return normalizePlan({ ...plan, walls });
}

// --- Walls ---

export function addWall(plan: Plan, start: Vec, end: Vec): { plan: Plan; id: string } {
  const wall: Wall = {
    id: newId('w'),
    start,
    end,
    thickness: plan.defaults.wallThickness,
    height: plan.defaults.wallHeight,
    baseElevation: 0,
    openings: [],
  };
  return { plan: normalizePlan({ ...plan, walls: [...plan.walls, wall] }), id: wall.id };
}

/** Moves a joint: every wall end at `from` goes to `to`, so walls that met there still meet. */
export function moveNode(plan: Plan, from: Vec, to: Vec): Plan {
  const walls = plan.walls.map((wall) => {
    const start = samePoint(wall.start, from) ? to : wall.start;
    const end = samePoint(wall.end, from) ? to : wall.end;
    return start === wall.start && end === wall.end ? wall : { ...wall, start, end };
  });
  return normalizePlan({ ...plan, walls });
}

/** Moves a wall bodily. Its joints move with it, stretching the walls on either side. */
export function moveWall(origin: Plan, wallId: string, delta: Vec): Plan {
  const wall = origin.walls.find((w) => w.id === wallId);
  if (!wall) return origin;
  // Both from the original positions, or the second move could catch the first's result.
  const startTo = add(wall.start, delta);
  const endTo = add(wall.end, delta);
  const walls = origin.walls.map((w) => {
    const start = samePoint(w.start, wall.start) ? startTo : samePoint(w.start, wall.end) ? endTo : w.start;
    const end = samePoint(w.end, wall.start) ? startTo : samePoint(w.end, wall.end) ? endTo : w.end;
    return start === w.start && end === w.end ? w : { ...w, start, end };
  });
  return normalizePlan({ ...origin, walls });
}

/** Keeps the start where it is and moves the end along the wall. */
export function setWallLength(plan: Plan, wallId: string, newLength: number): Plan {
  const wall = plan.walls.find((w) => w.id === wallId);
  if (!wall || newLength <= JOIN_TOLERANCE) return plan;
  return tidyPlan(moveNode(plan, wall.end, add(wall.start, scale(wallDirection(wall), newLength))));
}

/** Keeps the start where it is and swings the end round to the given angle. */
export function setWallAngle(plan: Plan, wallId: string, degrees: number): Plan {
  const wall = plan.walls.find((w) => w.id === wallId);
  if (!wall) return plan;
  return moveNode(plan, wall.end, add(wall.start, scale(fromAngle(degrees), wallLength(wall))));
}

export function updateWall(plan: Plan, wallId: string, patch: Partial<Wall>): Plan {
  const walls = plan.walls.map((w) => (w.id === wallId ? { ...w, ...patch } : w));
  return tidyPlan({ ...plan, walls });
}

// --- Openings ---

export function addOpening(
  plan: Plan,
  wallId: string,
  type: OpeningType,
  centreAlong: number,
): { plan: Plan; id: string } | null {
  const wall = plan.walls.find((w) => w.id === wallId);
  if (!wall) return null;

  const wallLen = wallLength(wall);
  const defaults = OPENING_DEFAULTS[type];
  const width = Math.min(defaults.width, wallLen);
  const opening: Opening = {
    id: newId('o'),
    type,
    name: '',
    offset: clamp(centreAlong - width / 2, 0, wallLen - width),
    width,
    bottom: defaults.bottom,
    top: Math.min(defaults.top, wall.height),
  };

  const walls = plan.walls.map((w) =>
    w.id === wallId ? { ...w, openings: [...w.openings, opening].sort((a, b) => a.offset - b.offset) } : w,
  );
  return { plan: normalizePlan({ ...plan, walls }), id: opening.id };
}

export function updateOpening(plan: Plan, wallId: string, openingId: string, patch: Partial<Opening>): Plan {
  const walls = plan.walls.map((w) =>
    w.id === wallId
      ? {
          ...w,
          openings: w.openings
            .map((o) => (o.id === openingId ? { ...o, ...patch } : o))
            .sort((a, b) => a.offset - b.offset),
        }
      : w,
  );
  return tidyPlan({ ...plan, walls });
}

// --- Rooms ---

/** The room the walls close round a point, or null if they do not. */
export function addRoomAt(plan: Plan, seed: Vec): { plan: Plan; id: string } | null {
  const points = detectRoom(plan.walls, seed);
  if (!points) return null;

  const room: Room = {
    id: newId('r'),
    name: `Room ${plan.rooms.length + 1}`,
    points,
    floorElevation: 0,
    ceilingHeight: plan.defaults.wallHeight,
    hasFloor: true,
    hasCeiling: true,
    auto: { seed: interiorPoint(points) },
  };
  return { plan: { ...plan, rooms: [...plan.rooms, room] }, id: room.id };
}

export function roomAt(plan: Plan, p: Vec): Room | undefined {
  // Smallest first, so a closet inside a bedroom is found before the bedroom.
  return [...plan.rooms]
    .filter((room) => room.points.length >= 3 && pointInPolygon(p, room.points))
    .sort((a, b) => Math.abs(polygonArea(a.points)) - Math.abs(polygonArea(b.points)))[0];
}

export function updateRoom(plan: Plan, roomId: string, patch: Partial<Room>): Plan {
  const rooms = plan.rooms.map((r) => (r.id === roomId ? { ...r, ...patch } : r));
  return normalizePlan({ ...plan, rooms });
}

// --- Marker ---

/** Hangs the marker on a wall at a point along it, on whichever face `towards` is nearer. */
export function placeMarkerOnWall(plan: Plan, wallId: string, towards: Vec): Plan {
  const wall = plan.walls.find((w) => w.id === wallId);
  if (!wall) return plan;

  const hit = projectOnSegment(towards, wall.start, wall.end);
  const side: 1 | -1 = dot(sub(towards, hit.point), wallNormal(wall)) >= 0 ? 1 : -1;
  const previous = plan.marker;

  const marker: Marker = {
    placed: true,
    position: hit.point,
    elevation: previous?.elevation ?? MARKER_DEFAULTS.elevation,
    facing: 0,
    tiltBack: previous?.tiltBack ?? 0,
    displayWidth: previous?.displayWidth ?? MARKER_DEFAULTS.displayWidth,
    attach: {
      wallId,
      offset: hit.t * wallLength(wall),
      side,
      standoff: previous?.attach?.standoff ?? 0,
      yaw: previous?.attach?.yaw ?? 0,
    },
  };
  return normalizePlan({ ...plan, marker });
}

export function placeMarkerFree(plan: Plan, position: Vec): Plan {
  const previous = plan.marker;
  const marker: Marker = {
    placed: true,
    position,
    elevation: previous?.elevation ?? MARKER_DEFAULTS.elevation,
    facing: previous?.facing ?? 0,
    tiltBack: previous?.tiltBack ?? 0,
    displayWidth: previous?.displayWidth ?? MARKER_DEFAULTS.displayWidth,
  };
  return normalizePlan({ ...plan, marker });
}

export function updateMarker(plan: Plan, patch: Partial<Marker>): Plan {
  if (!plan.marker) return plan;
  return normalizePlan({ ...plan, marker: { ...plan.marker, ...patch } });
}

// --- Deleting ---

export function deleteSelection(plan: Plan, selection: Selection): Plan {
  if (!selection) return plan;

  switch (selection.kind) {
    case 'wall':
      return tidyPlan({ ...plan, walls: plan.walls.filter((w) => w.id !== selection.id) });
    case 'opening':
      return normalizePlan({
        ...plan,
        walls: plan.walls.map((w) =>
          w.id === selection.wallId ? { ...w, openings: w.openings.filter((o) => o.id !== selection.id) } : w,
        ),
      });
    case 'room':
      return { ...plan, rooms: plan.rooms.filter((r) => r.id !== selection.id) };
    case 'marker':
      return { ...plan, marker: null };
  }
}

// --- Looking things up ---

export function findWall(plan: Plan, id: string): Wall | undefined {
  return plan.walls.find((w) => w.id === id);
}

/** Distinct wall endpoints: the joints a drag can pick up. */
export function wallNodes(plan: Plan): Vec[] {
  const nodes: Vec[] = [];
  for (const wall of plan.walls) {
    for (const p of [wall.start, wall.end]) {
      if (!nodes.some((n) => samePoint(n, p))) nodes.push(p);
    }
  }
  return nodes;
}

/** Whether a selection still points at something, after an undo or a delete. */
export function selectionExists(plan: Plan, selection: Selection): boolean {
  if (!selection) return true;
  switch (selection.kind) {
    case 'wall':
      return plan.walls.some((w) => w.id === selection.id);
    case 'opening':
      return plan.walls.some((w) => w.id === selection.wallId && w.openings.some((o) => o.id === selection.id));
    case 'room':
      return plan.rooms.some((r) => r.id === selection.id);
    case 'marker':
      return plan.marker !== null;
  }
}
