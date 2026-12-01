// The floor plan document: what the editor edits, the server stores and the phone builds walls from.
//
// The phone reads this with FFloorPlanJson (Source/Madison/FloorPlanJson.cpp). Change a field here,
// change it there. Fields the phone does not know -- `auto`, `attach`, `defaults`, `displayWidth` --
// are the editor's own bookkeeping and are ignored on the phone.
//
// Plan space throughout: centimetres, X to the right, Y down the page. That is Sweet Home 3D's
// convention and SVG's, so the plan draws with no conversion. Points are [x, y].

export type Vec = [number, number];

export const FORMAT = 'madison-floorplan';
export const FORMAT_VERSION = 1;

export type OpeningType = 'door' | 'window' | 'passage';

export interface Opening {
  id: string;
  type: OpeningType;
  name: string;
  /** From the wall's start point to the near edge of the opening. */
  offset: number;
  width: number;
  /** Sill height above the wall base. Zero for a door. */
  bottom: number;
  /** Head height above the wall base. */
  top: number;
}

export interface Wall {
  id: string;
  /** Centreline. */
  start: Vec;
  end: Vec;
  thickness: number;
  height: number;
  /** Only for a sloped wall; absent means level. */
  heightAtEnd?: number;
  baseElevation: number;
  openings: Opening[];
}

export interface Room {
  id: string;
  name: string;
  /** The inside faces of the walls round it -- where wall meets floor, which is what the phone outlines. */
  points: Vec[];
  floorElevation: number;
  ceilingHeight: number;
  hasFloor: boolean;
  hasCeiling: boolean;
  /** Present when the outline is worked out from the walls, from a point inside the room. */
  auto?: { seed: Vec };
}

/** The marker hung off a wall, so it follows the wall when the wall moves. */
export interface MarkerAttach {
  wallId: string;
  /** Along the wall from its start point, to the centre of the image. */
  offset: number;
  /** Which face of the wall: +1 is the side of the wall's left-hand normal, -1 the other. */
  side: 1 | -1;
  /** From the wall face out to the screen. A monitor on a desk sits well out from the wall. */
  standoff: number;
  /** Turned from facing straight out of the wall, degrees. */
  yaw: number;
}

export interface Marker {
  placed: boolean;
  /** Centre of the image as displayed. */
  position: Vec;
  /** Height of the image centre. */
  elevation: number;
  /** Way the image faces, plan degrees: 0 along +X, 90 along +Y (down the page). */
  facing: number;
  /** How far the top of the image leans back, degrees. */
  tiltBack: number;
  /** Editor only: how wide to draw it. The phone takes the real size from its own image asset. */
  displayWidth: number;
  attach?: MarkerAttach;
}

export interface PlanDefaults {
  wallThickness: number;
  wallHeight: number;
}

export interface Plan {
  format: typeof FORMAT;
  version: typeof FORMAT_VERSION;
  name: string;
  /** Set by the server on each save. */
  revision: number;
  updatedAt?: string;
  defaults: PlanDefaults;
  walls: Wall[];
  rooms: Room[];
  marker: Marker | null;
}

// --- Editor state that is not part of the document ---

export type Units = 'cm' | 'm' | 'ftin';

export type Tool = 'select' | 'wall' | 'room' | 'door' | 'window' | 'passage' | 'marker';

export type Selection =
  | { kind: 'wall'; id: string }
  | { kind: 'opening'; wallId: string; id: string }
  | { kind: 'room'; id: string }
  | { kind: 'marker' }
  | null;

/** A run of walls being drawn: the points placed so far, and where the next one would go. */
export interface WallDraft {
  points: Vec[];
  cursor: Vec | null;
}

// --- Defaults ---

export const OPENING_DEFAULTS: Record<OpeningType, { width: number; bottom: number; top: number }> = {
  door: { width: 80, bottom: 0, top: 203 },
  window: { width: 120, bottom: 90, top: 210 },
  passage: { width: 90, bottom: 0, top: 203 },
};

export const MARKER_DEFAULTS = {
  elevation: 110,
  /** A 1440 px square on a 49" 5120x1440 panel. */
  displayWidth: 33.6,
};

export function emptyPlan(): Plan {
  return {
    format: FORMAT,
    version: FORMAT_VERSION,
    name: 'Apartment',
    revision: 0,
    defaults: { wallThickness: 10, wallHeight: 244 },
    walls: [],
    rooms: [],
    marker: null,
  };
}

export function newId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 9)}`;
}

// --- Reading ---

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const num = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

const str = (value: unknown, fallback: string): string => (typeof value === 'string' ? value : fallback);

const bool = (value: unknown, fallback: boolean): boolean => (typeof value === 'boolean' ? value : fallback);

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function point(value: unknown): Vec | null {
  if (Array.isArray(value) && value.length >= 2 && Number.isFinite(value[0]) && Number.isFinite(value[1])) {
    return [value[0] as number, value[1] as number];
  }
  if (isObject(value) && Number.isFinite(value.x) && Number.isFinite(value.y)) {
    return [value.x as number, value.y as number];
  }
  return null;
}

function parseOpening(value: unknown): Opening | null {
  if (!isObject(value)) return null;
  const type: OpeningType = value.type === 'window' || value.type === 'passage' ? value.type : 'door';
  const defaults = OPENING_DEFAULTS[type];
  return {
    id: str(value.id, newId('o')),
    type,
    name: str(value.name, ''),
    offset: num(value.offset, 0),
    width: Math.max(1, num(value.width, defaults.width)),
    bottom: Math.max(0, num(value.bottom, defaults.bottom)),
    top: num(value.top, defaults.top),
  };
}

function parseWall(value: unknown, defaults: PlanDefaults, index: number): Wall {
  if (!isObject(value)) throw new Error(`Wall ${index + 1} is not an object.`);
  const start = point(value.start);
  const end = point(value.end);
  if (!start || !end) throw new Error(`Wall ${index + 1} needs "start" and "end" as [x, y].`);

  const height = num(value.height, defaults.wallHeight);
  const wall: Wall = {
    id: str(value.id, newId('w')),
    start,
    end,
    thickness: Math.max(0.1, num(value.thickness, defaults.wallThickness)),
    height,
    baseElevation: num(value.baseElevation, 0),
    openings: list(value.openings).map(parseOpening).filter((o): o is Opening => o !== null),
  };
  if (typeof value.heightAtEnd === 'number' && Math.abs(value.heightAtEnd - height) > 1e-6) {
    wall.heightAtEnd = value.heightAtEnd;
  }
  return wall;
}

function parseRoom(value: unknown, defaults: PlanDefaults): Room | null {
  if (!isObject(value)) return null;
  const points = list(value.points).map(point).filter((p): p is Vec => p !== null);
  const room: Room = {
    id: str(value.id, newId('r')),
    name: str(value.name, 'Room'),
    points,
    floorElevation: num(value.floorElevation, 0),
    ceilingHeight: num(value.ceilingHeight, defaults.wallHeight),
    hasFloor: bool(value.hasFloor, true),
    hasCeiling: bool(value.hasCeiling, true),
  };
  const seed = isObject(value.auto) ? point(value.auto.seed) : null;
  if (seed) room.auto = { seed };
  return points.length >= 3 || room.auto ? room : null;
}

function parseMarker(value: unknown): Marker | null {
  if (!isObject(value)) return null;
  const position = point(value.position);
  if (!position) return null;

  const marker: Marker = {
    placed: bool(value.placed, true),
    position,
    elevation: num(value.elevation, MARKER_DEFAULTS.elevation),
    facing: num(value.facing, 0),
    tiltBack: num(value.tiltBack, 0),
    displayWidth: num(value.displayWidth, MARKER_DEFAULTS.displayWidth),
  };

  if (isObject(value.attach) && typeof value.attach.wallId === 'string') {
    marker.attach = {
      wallId: value.attach.wallId,
      offset: num(value.attach.offset, 0),
      side: value.attach.side === -1 ? -1 : 1,
      standoff: num(value.attach.standoff, 0),
      yaw: num(value.attach.yaw, 0),
    };
  }
  return marker;
}

/** Reads a plan, filling in anything missing. Throws with a readable message if it is not one. */
export function parsePlan(input: unknown): Plan {
  if (!isObject(input)) throw new Error('The plan is not a JSON object.');
  if (input.format !== undefined && input.format !== FORMAT) {
    throw new Error(`This is not a floor plan (format "${String(input.format)}").`);
  }
  if (typeof input.version === 'number' && input.version > FORMAT_VERSION) {
    throw new Error(`This plan is format version ${input.version}; this editor understands ${FORMAT_VERSION}.`);
  }

  const plan = emptyPlan();
  plan.name = str(input.name, plan.name);
  plan.revision = num(input.revision, 0);
  if (typeof input.updatedAt === 'string') plan.updatedAt = input.updatedAt;

  if (isObject(input.defaults)) {
    plan.defaults = {
      wallThickness: Math.max(0.1, num(input.defaults.wallThickness, plan.defaults.wallThickness)),
      wallHeight: Math.max(1, num(input.defaults.wallHeight, plan.defaults.wallHeight)),
    };
  }

  plan.walls = list(input.walls).map((wall, index) => parseWall(wall, plan.defaults, index));
  plan.rooms = list(input.rooms)
    .map((room) => parseRoom(room, plan.defaults))
    .filter((room): room is Room => room !== null);
  plan.marker = parseMarker(input.marker);
  return plan;
}

// --- Writing ---

/** Three decimals of a centimetre is far below anything a tape measure resolves. */
function roundNumbers(_key: string, value: unknown): unknown {
  return typeof value === 'number' && !Number.isInteger(value) ? Math.round(value * 1000) / 1000 : value;
}

export function serializePlan(plan: Plan): string {
  return `${JSON.stringify(plan, roundNumbers, 2)}\n`;
}
