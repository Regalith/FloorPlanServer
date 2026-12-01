import { useCallback, useEffect, useMemo, useReducer, useState } from 'react';

import { Canvas } from './Canvas.tsx';
import { addRoomAt, addWall, deleteSelection, normalizePlan, selectionExists } from './editing.ts';
import { add, fromAngle, interiorPoint, pointInPolygon, polygonArea, samePoint, scale } from './geometry.ts';
import { historyReducer } from './history.ts';
import { Inspector } from './Inspector.tsx';
import { emptyPlan, parsePlan, serializePlan, type Plan, type Selection, type Tool, type Units, type Vec, type WallDraft } from './model.ts';

const TOOLS: { id: Tool; label: string; key: string }[] = [
  { id: 'select', label: 'Select', key: 'v' },
  { id: 'wall', label: 'Wall', key: 'w' },
  { id: 'room', label: 'Room', key: 'r' },
  { id: 'door', label: 'Door', key: 'd' },
  { id: 'window', label: 'Window', key: 'n' },
  { id: 'passage', label: 'Passage', key: 'p' },
  { id: 'marker', label: 'Marker', key: 'm' },
];

const UNITS_KEY = 'madison-floorplan-units';
const NO_DRAFT: WallDraft = { points: [], cursor: null };

function readUnits(): Units {
  try {
    const stored = window.localStorage.getItem(UNITS_KEY);
    if (stored === 'cm' || stored === 'm' || stored === 'ftin') return stored;
  } catch {
    // Storage blocked: fall through to the default.
  }
  return 'cm';
}

function writeUnits(units: Units) {
  try {
    window.localStorage.setItem(UNITS_KEY, units);
  } catch {
    // Only a preference; nothing to do if it cannot be kept.
  }
}

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

const describeError = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function App() {
  const [history, dispatch] = useReducer(historyReducer, { past: [], present: emptyPlan(), future: [] });
  const plan = history.present;

  const [units, setUnitsState] = useState<Units>(readUnits);
  const [tool, setToolState] = useState<Tool>('select');
  const [selectionState, setSelection] = useState<Selection>(null);
  const [draft, setDraft] = useState<WallDraft>(NO_DRAFT);
  const [fitRequest, setFitRequest] = useState(0);

  const [connection, setConnection] = useState<'loading' | 'ready' | 'offline'>('loading');
  const [savedText, setSavedText] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [phoneAddresses, setPhoneAddresses] = useState<string[]>([]);
  const [toast, setToast] = useState<{ text: string; error: boolean; key: number } | null>(null);

  // An undo can take away what was selected.
  const selection = selectionExists(plan, selectionState) ? selectionState : null;

  const text = useMemo(() => serializePlan(plan), [plan]);
  const dirty = savedText !== null && text !== savedText;

  const flash = useCallback((message: string, error = false) => setToast({ text: message, error, key: Date.now() }), []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), toast.error ? 8000 : 4500);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const commit = useCallback((next: Plan, origin?: Plan) => dispatch({ type: 'commit', plan: next, origin }), []);
  const preview = useCallback((next: Plan) => dispatch({ type: 'preview', plan: next }), []);

  const setTool = useCallback((next: Tool) => {
    setToolState(next);
    setDraft(NO_DRAFT);
  }, []);

  const setUnits = (next: Units) => {
    setUnitsState(next);
    writeUnits(next);
  };

  // --- Server ---

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [planResponse, infoResponse] = await Promise.all([
          fetch('/api/plan', { cache: 'no-store' }),
          fetch('/api/info', { cache: 'no-store' }),
        ]);

        if (infoResponse.ok) {
          const info: unknown = await infoResponse.json();
          const addresses = (info as { addresses?: unknown }).addresses;
          if (!cancelled && Array.isArray(addresses)) setPhoneAddresses(addresses.filter((a): a is string => typeof a === 'string'));
        }

        let loaded = emptyPlan();
        if (planResponse.ok) loaded = parsePlan(await planResponse.json());
        else if (planResponse.status !== 404) throw new Error(`the server answered ${planResponse.status}`);

        const normalized = normalizePlan(loaded);
        if (cancelled) return;
        dispatch({ type: 'load', plan: normalized });
        setSavedText(serializePlan(normalized));
        setConnection('ready');
        setFitRequest((n) => n + 1);
      } catch (error) {
        if (cancelled) return;
        setConnection('offline');
        setSavedText(serializePlan(emptyPlan()));
        flash(`Could not load the plan from the server: ${describeError(error)}`, true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [flash]);

  const save = useCallback(async () => {
    if (saving) return;
    setSaving(true);
    const sent = plan;
    try {
      const response = await fetch('/api/plan', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: serializePlan(sent),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const reason = (body as { error?: unknown } | null)?.error;
        throw new Error(typeof reason === 'string' ? reason : `the server answered ${response.status}`);
      }

      const saved = parsePlan(body);
      dispatch({ type: 'saved', revision: saved.revision, updatedAt: saved.updatedAt });
      // What was sent, as the server numbered it. Anything edited while the save was in flight still shows as unsaved.
      setSavedText(serializePlan({ ...sent, revision: saved.revision, updatedAt: saved.updatedAt }));
      setConnection('ready');
      flash(`Saved as revision ${saved.revision}. On the phone: Floor Plan, then Load.`);
    } catch (error) {
      flash(`Could not save: ${describeError(error)}`, true);
    } finally {
      setSaving(false);
    }
  }, [flash, plan, saving]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  // --- Drawing walls ---

  const placeDraftPoint = useCallback(
    (point: Vec) => {
      if (!draft.points.length) {
        setDraft({ points: [point], cursor: point });
        return;
      }

      const last = draft.points[draft.points.length - 1];
      // A double-click lands twice on the same spot.
      if (samePoint(last, point)) return;

      const closes = draft.points.length >= 2 && samePoint(point, draft.points[0]);
      let next = addWall(plan, last, closes ? draft.points[0] : point).plan;

      if (closes) {
        // A closed loop is a room. Fill it in, unless that room is already there.
        const seed = interiorPoint(draft.points);
        const added = addRoomAt(next, seed);
        const duplicate =
          added &&
          next.rooms.some((room) => {
            const fresh = added.plan.rooms[added.plan.rooms.length - 1].points;
            return (
              room.points.length >= 3 &&
              Math.abs(Math.abs(polygonArea(room.points)) - Math.abs(polygonArea(fresh))) < 1 &&
              pointInPolygon(interiorPoint(room.points), fresh)
            );
          });
        if (added && !duplicate) next = added.plan;
        setDraft({ points: [], cursor: point });
      } else {
        setDraft({ points: [...draft.points, point], cursor: point });
      }

      commit(next);
    },
    [commit, draft.points, plan],
  );

  const placeDraftByLength = useCallback(
    (lengthCm: number, angle: number) => {
      const last = draft.points[draft.points.length - 1];
      if (last) placeDraftPoint(add(last, scale(fromAngle(angle), lengthCm)));
    },
    [draft.points, placeDraftPoint],
  );

  const finishDraft = useCallback(() => setDraft(NO_DRAFT), []);

  // --- Keys ---

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();

      if (mod && key === 's') {
        event.preventDefault();
        void save();
        return;
      }
      if (isTyping(event.target)) return;

      if (mod && key === 'z') {
        event.preventDefault();
        dispatch({ type: event.shiftKey ? 'redo' : 'undo' });
        return;
      }
      if (mod && key === 'y') {
        event.preventDefault();
        dispatch({ type: 'redo' });
        return;
      }
      if (mod || event.altKey) return;

      if (event.key === 'Escape') {
        if (draft.points.length) finishDraft();
        else if (tool !== 'select') setTool('select');
        else setSelection(null);
        return;
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (selection) {
          event.preventDefault();
          commit(deleteSelection(plan, selection));
          setSelection(null);
        }
        return;
      }
      if (key === 'f') {
        setFitRequest((n) => n + 1);
        return;
      }
      const picked = TOOLS.find((t) => t.key === key);
      if (picked) setTool(picked.id);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [commit, draft.points.length, finishDraft, plan, save, selection, setTool, tool]);

  // --- Layout ---

  const saveState =
    connection === 'loading'
      ? 'Loading…'
      : connection === 'offline'
        ? 'Server not reachable'
        : dirty
          ? 'Unsaved changes'
          : plan.revision
            ? `Saved · revision ${plan.revision}`
            : 'Nothing saved yet';

  return (
    <div className="app">
      <header className="toolbar">
        <span className="brand">Floor plan</span>

        <div className="tools">
          {TOOLS.map((t) => (
            <button
              key={t.id}
              className={tool === t.id ? 'active' : undefined}
              title={`${t.label} (${t.key.toUpperCase()})`}
              onClick={() => setTool(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="group">
          <button onClick={() => dispatch({ type: 'undo' })} disabled={!history.past.length} title="Undo (Ctrl+Z)">
            Undo
          </button>
          <button onClick={() => dispatch({ type: 'redo' })} disabled={!history.future.length} title="Redo (Ctrl+Y)">
            Redo
          </button>
          <button onClick={() => setFitRequest((n) => n + 1)} title="Fit the plan in view (F)">
            Fit
          </button>
        </div>

        <label className="units">
          Units
          <select value={units} onChange={(event) => setUnits(event.target.value as Units)}>
            <option value="cm">cm</option>
            <option value="m">m</option>
            <option value="ftin">ft &amp; in</option>
          </select>
        </label>

        <span className="spacer" />

        <span className="phone" title={phoneAddresses.length > 1 ? `Also: ${phoneAddresses.slice(1).join(', ')}` : undefined}>
          Phone address: <b>{phoneAddresses[0] ?? 'unknown'}</b>
        </span>
        <span className={`save-state${dirty ? ' dirty' : ''}`}>{saveState}</span>
        <button className="primary" onClick={() => void save()} disabled={saving || connection === 'loading'}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </header>

      <main className="workspace">
        <Canvas
          plan={plan}
          units={units}
          tool={tool}
          selection={selection}
          draft={draft}
          fitRequest={fitRequest}
          onSelect={setSelection}
          onDraftChange={setDraft}
          onPlaceDraftPoint={placeDraftPoint}
          onFinishDraft={finishDraft}
          onPreview={preview}
          onCommit={commit}
          onMessage={(message) => flash(message)}
          onToolChange={setTool}
        />
        {toast && (
          <div key={toast.key} className={`toast${toast.error ? ' error' : ''}`}>
            {toast.text}
          </div>
        )}
      </main>

      <aside className="inspector">
        <Inspector
          plan={plan}
          units={units}
          tool={tool}
          selection={selection}
          draft={draft}
          onChange={commit}
          onSelect={setSelection}
          onPlaceDraft={placeDraftByLength}
          onFinishDraft={finishDraft}
        />
      </aside>
    </div>
  );
}
