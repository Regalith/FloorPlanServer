// Run with: npm test   (Node runs the TypeScript directly; nothing to build)

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { addRoomAt, moveNode, normalizePlan, placeMarkerOnWall } from './editing.ts';
import { detectRoom, polygonArea, resolveMarker } from './geometry.ts';
import { emptyPlan, parsePlan, serializePlan, type Plan, type Vec, type Wall } from './model.ts';
import { formatLength, parseLength } from './units.ts';

let nextId = 0;
function wall(start: Vec, end: Vec, thickness = 10): Wall {
  return { id: `w${nextId++}`, start, end, thickness, height: 244, baseElevation: 0, openings: [] };
}

/** Closed loop of walls through the given centreline corners. */
function loop(corners: Vec[], thickness = 10): Wall[] {
  return corners.map((p, i) => wall(p, corners[(i + 1) % corners.length], thickness));
}

function bounds(points: Vec[]) {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
}

const near = (actual: number, expected: number, tolerance = 1e-6) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `expected ${expected}, got ${actual}`);

describe('detectRoom', () => {
  it('finds the inside faces of a rectangle of walls', () => {
    const walls = loop([[0, 0], [400, 0], [400, 300], [0, 300]]);
    const room = detectRoom(walls, [200, 150]);
    assert.ok(room);
    assert.equal(room.length, 4);
    const b = bounds(room);
    near(b.minX, 5);
    near(b.maxX, 395);
    near(b.minY, 5);
    near(b.maxY, 295);
    near(Math.abs(polygonArea(room)), 390 * 290);
  });

  it('does not depend on which way the walls were drawn', () => {
    const walls = loop([[0, 0], [0, 300], [400, 300], [400, 0]]);
    const room = detectRoom(walls, [200, 150]);
    assert.ok(room);
    near(Math.abs(polygonArea(room)), 390 * 290);
  });

  it('follows an L-shaped room round its inside corner', () => {
    const walls = loop([[0, 0], [600, 0], [600, 300], [300, 300], [300, 500], [0, 500]]);
    const room = detectRoom(walls, [100, 400]);
    assert.ok(room);
    assert.equal(room.length, 6);
    // Inner area: the outer L less a 5 cm band all round.
    near(Math.abs(polygonArea(room)), 590 * 290 + 290 * 200);
  });

  it('splits at a T-junction, giving each side its own room', () => {
    const walls = [...loop([[0, 0], [600, 0], [600, 300], [0, 300]]), wall([300, 0], [300, 300])];
    const left = detectRoom(walls, [100, 150]);
    const right = detectRoom(walls, [500, 150]);
    assert.ok(left && right);
    near(bounds(left).maxX, 295);
    near(bounds(right).minX, 305);
  });

  it('ignores a wall that stops partway into the room', () => {
    const walls = [...loop([[0, 0], [400, 0], [400, 300], [0, 300]]), wall([0, 150], [150, 150])];
    const room = detectRoom(walls, [300, 150]);
    assert.ok(room);
    const b = bounds(room);
    near(b.minX, 5);
    near(b.maxX, 395);
  });

  it('uses each wall\'s own thickness', () => {
    const walls = loop([[0, 0], [400, 0], [400, 300], [0, 300]]);
    walls[0].thickness = 30; // the top wall, along y = 0
    const room = detectRoom(walls, [200, 150]);
    assert.ok(room);
    near(bounds(room).minY, 15);
    near(bounds(room).maxY, 295);
  });

  it('returns null outside every room, and when the walls do not close', () => {
    const closed = loop([[0, 0], [400, 0], [400, 300], [0, 300]]);
    assert.equal(detectRoom(closed, [900, 900]), null);
    assert.equal(detectRoom(closed.slice(0, 3), [200, 150]), null);
  });
});

describe('editing', () => {
  function square(): Plan {
    return { ...emptyPlan(), walls: loop([[0, 0], [400, 0], [400, 300], [0, 300]]) };
  }

  it('moves a joint for every wall that meets there', () => {
    const moved = moveNode(square(), [400, 0], [450, 0]);
    const touching = moved.walls.filter((w) => w.start[0] === 450 || w.end[0] === 450);
    assert.equal(touching.length, 2);
  });

  it('keeps a room in step with its walls', () => {
    const added = addRoomAt(square(), [200, 150]);
    assert.ok(added);
    const moved = moveNode(moveNode(added.plan, [400, 0], [500, 0]), [400, 300], [500, 300]);
    near(bounds(moved.rooms[0].points).maxX, 495);
  });

  it('hangs the marker on the face it was placed against, and follows the wall', () => {
    let plan = square();
    // Inside the room, just below the top wall (y = 0): the room side is +y.
    plan = placeMarkerOnWall(plan, plan.walls[0].id, [100, 20]);
    assert.ok(plan.marker?.attach);
    near(plan.marker.position[0], 100);
    near(plan.marker.position[1], 5); // the inside face
    near(plan.marker.facing, 90); // facing +y, into the room

    plan = normalizePlan({ ...plan, marker: { ...plan.marker, attach: { ...plan.marker.attach, standoff: 50 } } });
    near(plan.marker!.position[1], 55);
  });

  it('places a marker standing out from a wall and turned', () => {
    const walls = loop([[0, 0], [400, 0], [400, 300], [0, 300]]);
    const resolved = resolveMarker({ wallId: walls[3].id, offset: 100, side: 1, standoff: 60, yaw: 10 }, walls);
    assert.ok(resolved);
    // Wall 3 runs from (0,300) up to (0,0): direction (0,-1), so its +1 normal (-dy, dx) is +x, into the room.
    near(resolved.position[0], 65);
    near(resolved.position[1], 200);
    near(resolved.facing, 10);
  });
});

describe('plan files', () => {
  it('round-trips through JSON', () => {
    const added = addRoomAt({ ...emptyPlan(), walls: loop([[0, 0], [400, 0], [400, 300], [0, 300]]) }, [200, 150]);
    assert.ok(added);
    const plan = placeMarkerOnWall(added.plan, added.plan.walls[0].id, [120, 20]);
    const again = parsePlan(JSON.parse(serializePlan(plan)));
    assert.deepEqual(JSON.parse(serializePlan(again)), JSON.parse(serializePlan(plan)));
  });

  it('rejects things that are not plans', () => {
    assert.throws(() => parsePlan([]));
    assert.throws(() => parsePlan({ format: 'something-else' }));
    assert.throws(() => parsePlan({ walls: [{ start: [0, 0] }] }));
  });
});

describe('units', () => {
  it('reads what is written on a tape', () => {
    near(parseLength('365.76', 'cm')!, 365.76);
    near(parseLength('3.6576 m', 'cm')!, 365.76);
    near(parseLength("12'", 'cm')!, 365.76);
    near(parseLength('12 ft', 'm')!, 365.76);
    near(parseLength('17\' 4"', 'cm')!, 528.32);
    near(parseLength('17ft 4in', 'cm')!, 528.32);
    near(parseLength("12' 4 1/2", 'cm')!, (12 * 12 + 4.5) * 2.54);
    near(parseLength('148', 'ftin')!, 148 * 2.54);
    near(parseLength('1/2"', 'cm')!, 1.27);
    near(parseLength('-5', 'cm')!, -5);
    assert.equal(parseLength('banana', 'cm'), null);
    assert.equal(parseLength('', 'cm'), null);
  });

  it('writes lengths back the same way', () => {
    assert.equal(formatLength(365.76, 'ftin'), `12' 0"`);
    assert.equal(formatLength(528.32, 'ftin'), `17' 4"`);
    assert.equal(formatLength(11.43, 'ftin'), `4.5"`);
    assert.equal(formatLength(365.76, 'cm'), '365.8 cm');
    assert.equal(formatLength(365.76, 'm'), '3.658 m');
  });
});
