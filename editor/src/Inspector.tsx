// The side panel: properties of whatever is selected, typed in as measured.

import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, FocusEvent, KeyboardEvent, ReactNode } from 'react';

import {
  deleteSelection,
  findWall,
  setWallAngle,
  setWallLength,
  updateMarker,
  updateOpening,
  updateRoom,
  updateWall,
} from './editing.ts';
import {
  angleOf,
  clamp,
  detectRoom,
  distance,
  interiorPoint,
  normalizeDegrees,
  polygonArea,
  sub,
  wallLength,
} from './geometry.ts';
import type { Opening, OpeningType, Plan, Room, Selection, Tool, Units, Wall, WallDraft } from './model.ts';
import { formatArea, formatLength, parseLength } from './units.ts';

export interface InspectorProps {
  plan: Plan;
  units: Units;
  tool: Tool;
  selection: Selection;
  draft: WallDraft;
  onChange(plan: Plan): void;
  onSelect(selection: Selection): void;
  onPlaceDraft(length: number, angle: number): void;
  onFinishDraft(): void;
}

export function Inspector(props: InspectorProps) {
  const { plan, selection, tool } = props;

  if (tool === 'wall') return <DraftPanel {...props} />;

  if (selection?.kind === 'wall') {
    const wall = findWall(plan, selection.id);
    if (wall) return <WallPanel {...props} wall={wall} />;
  }
  if (selection?.kind === 'opening') {
    const wall = findWall(plan, selection.wallId);
    const opening = wall?.openings.find((o) => o.id === selection.id);
    if (wall && opening) return <OpeningPanel {...props} wall={wall} opening={opening} />;
  }
  if (selection?.kind === 'room') {
    const room = plan.rooms.find((r) => r.id === selection.id);
    if (room) return <RoomPanel {...props} room={room} />;
  }
  if (selection?.kind === 'marker' && plan.marker) return <MarkerPanel {...props} />;

  return <PlanPanel {...props} />;
}

// --- Fields ---

/**
 * A text box that only touches the plan when you are done with it: Enter or leaving the box commits,
 * Escape puts it back. Typing does not turn every keystroke into an undo step.
 */
function useCommittedText(shown: string, commit: (text: string) => boolean) {
  const [text, setText] = useState(shown);
  const [focused, setFocused] = useState(false);
  const skipBlur = useRef(false);

  useEffect(() => {
    if (!focused) setText(shown);
  }, [shown, focused]);

  const finish = () => {
    if (!commit(text)) setText(shown);
  };

  return {
    value: text,
    onChange: (event: ChangeEvent<HTMLInputElement>) => setText(event.target.value),
    onFocus: (event: FocusEvent<HTMLInputElement>) => {
      setFocused(true);
      event.target.select();
    },
    onBlur: () => {
      setFocused(false);
      if (skipBlur.current) {
        skipBlur.current = false;
        setText(shown);
        return;
      }
      finish();
    },
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Enter') {
        finish();
        event.currentTarget.select();
      } else if (event.key === 'Escape') {
        // Blur fires synchronously and would commit what was typed; this is how it knows not to.
        skipBlur.current = true;
        event.currentTarget.blur();
      }
    },
  };
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}

function LengthField(props: {
  label: string;
  value: number;
  units: Units;
  onCommit(value: number): void;
  min?: number;
  hint?: string;
}) {
  const input = useCommittedText(formatLength(props.value, props.units), (text) => {
    const parsed = parseLength(text, props.units);
    if (parsed === null || (props.min !== undefined && parsed < props.min)) return false;
    if (Math.abs(parsed - props.value) > 1e-6) props.onCommit(parsed);
    return true;
  });
  return (
    <Field label={props.label} hint={props.hint}>
      <input {...input} inputMode="decimal" spellCheck={false} />
    </Field>
  );
}

function NumberField(props: { label: string; value: number; suffix?: string; onCommit(value: number): void; hint?: string }) {
  const shown = `${Number(props.value.toFixed(2))}${props.suffix ?? ''}`;
  const input = useCommittedText(shown, (text) => {
    const parsed = Number.parseFloat(text);
    if (!Number.isFinite(parsed)) return false;
    if (Math.abs(parsed - props.value) > 1e-9) props.onCommit(parsed);
    return true;
  });
  return (
    <Field label={props.label} hint={props.hint}>
      <input {...input} inputMode="decimal" spellCheck={false} />
    </Field>
  );
}

function TextField(props: { label: string; value: string; onCommit(value: string): void; placeholder?: string }) {
  const input = useCommittedText(props.value, (text) => {
    if (text !== props.value) props.onCommit(text);
    return true;
  });
  return (
    <Field label={props.label}>
      <input {...input} placeholder={props.placeholder} />
    </Field>
  );
}

function Check(props: { label: string; checked: boolean; onChange(checked: boolean): void }) {
  return (
    <label className="check">
      <input type="checkbox" checked={props.checked} onChange={(event) => props.onChange(event.target.checked)} />
      {props.label}
    </label>
  );
}

// --- Panels ---

function PlanPanel({ plan, units, onChange }: InspectorProps) {
  const openings = plan.walls.reduce((count, wall) => count + wall.openings.length, 0);
  return (
    <div className="panel">
      <h2>Plan</h2>
      <TextField label="Name" value={plan.name} onCommit={(name) => onChange({ ...plan, name })} />
      <LengthField
        label="New walls: thickness"
        value={plan.defaults.wallThickness}
        units={units}
        min={0.5}
        onCommit={(wallThickness) => onChange({ ...plan, defaults: { ...plan.defaults, wallThickness } })}
      />
      <LengthField
        label="New walls: height"
        value={plan.defaults.wallHeight}
        units={units}
        min={1}
        onCommit={(wallHeight) => onChange({ ...plan, defaults: { ...plan.defaults, wallHeight } })}
      />
      <p className="summary">
        {plan.walls.length} walls · {plan.rooms.length} rooms · {openings} openings ·{' '}
        {plan.marker?.placed ? 'marker placed' : 'no marker'}
      </p>

      <h3>Getting a plan onto the phone</h3>
      <ol className="steps">
        <li>
          Draw the walls with <b>Wall</b>. Type each length as you measure it; close the loop on the first point and the
          room fills in.
        </li>
        <li>
          Add doors and windows, and put the <b>Marker</b> where the alignment image is shown.
        </li>
        <li>
          <b>Save</b>, then on the phone open <b>Floor Plan</b>, enter the address shown at the top right, and tap{' '}
          <b>Load</b>.
        </li>
      </ol>
      <p className="muted">
        Keys: V select · W wall · R room · D door · N window · P passage · M marker · F fit · Del delete · Ctrl+Z undo ·
        Ctrl+S save
      </p>
    </div>
  );
}

function DraftPanel({ draft, units, onPlaceDraft, onFinishDraft }: InspectorProps) {
  const last = draft.points[draft.points.length - 1];
  const cursor = draft.cursor;
  const liveLength = last && cursor ? distance(last, cursor) : 0;
  const liveAngle = last && cursor ? normalizeDegrees(angleOf(sub(cursor, last))) : 0;

  const [lengthText, setLengthText] = useState('');
  const [angleText, setAngleText] = useState('');
  const lengthRef = useRef<HTMLInputElement>(null);

  // After every point, straight back to the length box: measure, type, Enter, measure, type, Enter.
  useEffect(() => {
    if (last) lengthRef.current?.focus();
  }, [draft.points.length, last]);

  if (!last) {
    return (
      <div className="panel">
        <h2>Draw walls</h2>
        <p>Click where the first wall starts. Then either click each corner, or type each length as you measure it.</p>
        <p className="muted">
          Points land on joints, along walls, at 15° steps from the last point, or on the grid. Hold Shift for any angle.
        </p>
      </div>
    );
  }

  const place = () => {
    const length = lengthText.trim() ? parseLength(lengthText, units) : liveLength;
    const angle = angleText.trim() ? Number.parseFloat(angleText) : liveAngle;
    if (length === null || !(length > 0) || !Number.isFinite(angle)) return;
    onPlaceDraft(length, angle);
    setLengthText('');
  };

  const keys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') place();
    if (event.key === 'Escape') onFinishDraft();
  };

  return (
    <div className="panel">
      <h2>Draw walls</h2>
      <Field label="Length" hint="Blank follows the pointer. Takes 365.8, 3.66 m, 12' 4&quot; …">
        <input
          ref={lengthRef}
          value={lengthText}
          placeholder={formatLength(liveLength, units)}
          onChange={(event) => setLengthText(event.target.value)}
          onKeyDown={keys}
          inputMode="decimal"
          spellCheck={false}
        />
      </Field>
      <Field label="Angle" hint="Blank follows the pointer. 0° is right, 90° down the page.">
        <input
          value={angleText}
          placeholder={`${liveAngle.toFixed(1)}°`}
          onChange={(event) => setAngleText(event.target.value)}
          onKeyDown={keys}
          inputMode="decimal"
          spellCheck={false}
        />
      </Field>
      <div className="buttons">
        <button onClick={place}>Place (Enter)</button>
        <button onClick={onFinishDraft}>Stop (Esc)</button>
      </div>
      <p className="muted">Click the first point to close the loop; the room inside fills in by itself.</p>
    </div>
  );
}

function WallPanel({ plan, units, wall, onChange, onSelect }: InspectorProps & { wall: Wall }) {
  const wallLen = wallLength(wall);
  const angle = normalizeDegrees(angleOf(sub(wall.end, wall.start)));

  return (
    <div className="panel">
      <h2>Wall</h2>
      <LengthField
        label="Length"
        value={wallLen}
        units={units}
        min={1}
        hint="Keeps the start (filled dot) where it is"
        onCommit={(value) => onChange(setWallLength(plan, wall.id, value))}
      />
      <NumberField
        label="Angle"
        value={angle}
        suffix="°"
        hint="0° right, 90° down the page"
        onCommit={(value) => onChange(setWallAngle(plan, wall.id, value))}
      />
      <LengthField
        label="Thickness"
        value={wall.thickness}
        units={units}
        min={0.5}
        onCommit={(thickness) => onChange(updateWall(plan, wall.id, { thickness }))}
      />
      <LengthField
        label={wall.heightAtEnd === undefined ? 'Height' : 'Height at start'}
        value={wall.height}
        units={units}
        min={1}
        onCommit={(height) => onChange(updateWall(plan, wall.id, { height }))}
      />
      <Check
        label="Sloped top"
        checked={wall.heightAtEnd !== undefined}
        onChange={(sloped) => onChange(updateWall(plan, wall.id, { heightAtEnd: sloped ? wall.height : undefined }))}
      />
      {wall.heightAtEnd !== undefined && (
        <LengthField
          label="Height at end"
          value={wall.heightAtEnd}
          units={units}
          min={1}
          onCommit={(heightAtEnd) => onChange(updateWall(plan, wall.id, { heightAtEnd }))}
        />
      )}
      <LengthField
        label="Base above floor"
        value={wall.baseElevation}
        units={units}
        onCommit={(baseElevation) => onChange(updateWall(plan, wall.id, { baseElevation }))}
      />

      <h3>Openings</h3>
      {wall.openings.length ? (
        <ul className="list">
          {wall.openings.map((opening) => (
            <li key={opening.id}>
              <button onClick={() => onSelect({ kind: 'opening', wallId: wall.id, id: opening.id })}>
                {opening.name || OPENING_LABELS[opening.type]} · {formatLength(opening.width, units)} wide, at{' '}
                {formatLength(opening.offset, units)}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">None. Pick Door, Window or Passage and click on the wall.</p>
      )}

      <div className="buttons">
        <button
          className="danger"
          onClick={() => {
            onChange(deleteSelection(plan, { kind: 'wall', id: wall.id }));
            onSelect(null);
          }}
        >
          Delete wall
        </button>
      </div>
    </div>
  );
}

const OPENING_LABELS: Record<OpeningType, string> = { door: 'Door', window: 'Window', passage: 'Passage' };

function OpeningPanel({ plan, units, wall, opening, onChange, onSelect }: InspectorProps & { wall: Wall; opening: Opening }) {
  const wallLen = wallLength(wall);
  const set = (patch: Partial<Opening>) => onChange(updateOpening(plan, wall.id, opening.id, patch));

  return (
    <div className="panel">
      <h2>{OPENING_LABELS[opening.type]}</h2>
      <Field label="Kind">
        <select value={opening.type} onChange={(event) => set({ type: event.target.value as OpeningType })}>
          <option value="door">Door</option>
          <option value="window">Window</option>
          <option value="passage">Passage (no door)</option>
        </select>
      </Field>
      <TextField label="Name" value={opening.name} placeholder="Optional" onCommit={(name) => set({ name })} />
      <LengthField
        label="From wall start"
        value={opening.offset}
        units={units}
        min={0}
        hint="Start of the wall (filled dot) to the near edge"
        onCommit={(offset) => set({ offset })}
      />
      <LengthField
        label="From wall end"
        value={wallLen - opening.offset - opening.width}
        units={units}
        min={0}
        hint="Far edge to the end of the wall (hollow dot)"
        onCommit={(fromEnd) => set({ offset: wallLen - opening.width - fromEnd })}
      />
      <LengthField label="Width" value={opening.width} units={units} min={1} onCommit={(width) => set({ width })} />
      <LengthField
        label="Bottom"
        value={opening.bottom}
        units={units}
        min={0}
        hint={opening.type === 'window' ? 'Floor to the sill' : 'Zero for a door'}
        onCommit={(bottom) => set({ bottom })}
      />
      <LengthField label="Top" value={opening.top} units={units} min={1} hint="Floor to the head" onCommit={(top) => set({ top })} />
      {opening.top > Math.max(wall.height, wall.heightAtEnd ?? 0) && <p className="warning">Taller than the wall.</p>}
      {opening.bottom >= opening.top && <p className="warning">The bottom is above the top.</p>}

      <div className="buttons">
        <button onClick={() => onSelect({ kind: 'wall', id: wall.id })}>Select the wall</button>
        <button
          className="danger"
          onClick={() => {
            onChange(deleteSelection(plan, { kind: 'opening', wallId: wall.id, id: opening.id }));
            onSelect({ kind: 'wall', id: wall.id });
          }}
        >
          Delete
        </button>
      </div>
    </div>
  );
}

function RoomPanel({ plan, units, room, onChange, onSelect }: InspectorProps & { room: Room }) {
  const set = (patch: Partial<Room>) => onChange(updateRoom(plan, room.id, patch));
  const brokenLoop = room.auto !== undefined && detectRoom(plan.walls, room.auto.seed) === null;

  return (
    <div className="panel">
      <h2>Room</h2>
      <TextField label="Name" value={room.name} onCommit={(name) => set({ name })} />
      <p className="summary">{formatArea(Math.abs(polygonArea(room.points)), units)} inside the walls</p>
      <LengthField
        label="Floor level"
        value={room.floorElevation}
        units={units}
        hint="Above the plan's datum. Zero for a flat apartment."
        onCommit={(floorElevation) => set({ floorElevation })}
      />
      <LengthField
        label="Ceiling height"
        value={room.ceilingHeight}
        units={units}
        min={1}
        hint="Floor to ceiling"
        onCommit={(ceilingHeight) => set({ ceilingHeight })}
      />
      <Check label="Has a floor" checked={room.hasFloor} onChange={(hasFloor) => set({ hasFloor })} />
      <Check label="Has a ceiling" checked={room.hasCeiling} onChange={(hasCeiling) => set({ hasCeiling })} />
      <Check
        label="Follows the walls"
        checked={room.auto !== undefined}
        onChange={(follows) => set({ auto: follows ? { seed: interiorPoint(room.points) } : undefined })}
      />
      {brokenLoop && <p className="warning">The walls no longer close round this room, so it keeps its last outline.</p>}

      <div className="buttons">
        <button
          className="danger"
          onClick={() => {
            onChange(deleteSelection(plan, { kind: 'room', id: room.id }));
            onSelect(null);
          }}
        >
          Delete room
        </button>
      </div>
    </div>
  );
}

function MarkerPanel({ plan, units, onChange, onSelect }: InspectorProps) {
  const marker = plan.marker!;
  const attach = marker.attach;
  const wall = attach ? findWall(plan, attach.wallId) : undefined;
  const set = (patch: Partial<typeof marker>) => onChange(updateMarker(plan, patch));

  return (
    <div className="panel">
      <h2>Marker</h2>
      <p className="muted">The image the phone lines the walls up to, measured to the centre of the image as displayed.</p>

      {attach && wall ? (
        <>
          <LengthField
            label="Along the wall"
            value={attach.offset}
            units={units}
            min={0}
            hint="From the wall's start (filled dot) to the middle of the image"
            onCommit={(offset) => set({ attach: { ...attach, offset: clamp(offset, 0, wallLength(wall)) } })}
          />
          <LengthField
            label="Out from the wall"
            value={attach.standoff}
            units={units}
            min={0}
            hint="Wall face to the screen. A monitor on a desk sits well out."
            onCommit={(standoff) => set({ attach: { ...attach, standoff } })}
          />
          <NumberField
            label="Turned"
            value={attach.yaw}
            suffix="°"
            hint="Away from facing straight out of the wall"
            onCommit={(yaw) => set({ attach: { ...attach, yaw } })}
          />
          <div className="buttons">
            <button onClick={() => set({ attach: { ...attach, side: attach.side === 1 ? -1 : 1 } })}>Face the other way</button>
            <button onClick={() => set({ attach: undefined })}>Unhook from wall</button>
          </div>
        </>
      ) : (
        <>
          <LengthField label="X" value={marker.position[0]} units={units} onCommit={(x) => set({ position: [x, marker.position[1]] })} />
          <LengthField label="Y" value={marker.position[1]} units={units} onCommit={(y) => set({ position: [marker.position[0], y] })} />
          <NumberField
            label="Facing"
            value={marker.facing}
            suffix="°"
            hint="Out of the screen. 0° right, 90° down the page."
            onCommit={(facing) => set({ facing })}
          />
          <p className="muted">To hang it on a wall instead, pick the Marker tool and click the wall.</p>
        </>
      )}

      <LengthField
        label="Centre height"
        value={marker.elevation}
        units={units}
        hint="Floor to the middle of the image"
        onCommit={(elevation) => set({ elevation })}
      />
      <NumberField
        label="Tilted back"
        value={marker.tiltBack}
        suffix="°"
        hint="How far the screen leans back on its stand"
        onCommit={(tiltBack) => set({ tiltBack: clamp(tiltBack, -90, 90) })}
      />
      <LengthField
        label="Drawn width"
        value={marker.displayWidth}
        units={units}
        min={1}
        hint="For drawing only. The phone uses its image's own size."
        onCommit={(displayWidth) => set({ displayWidth })}
      />

      <p className="readout">
        Sent to the phone: {formatLength(marker.position[0], units)}, {formatLength(marker.position[1], units)}, facing{' '}
        {marker.facing.toFixed(1)}°, centre {formatLength(marker.elevation, units)} up
      </p>

      <div className="buttons">
        <button
          className="danger"
          onClick={() => {
            onChange(deleteSelection(plan, { kind: 'marker' }));
            onSelect(null);
          }}
        >
          Remove marker
        </button>
      </div>
    </div>
  );
}
