// Undo history: a list of whole plans. Plans are never mutated, so keeping one costs a few references.

import type { Plan } from './model.ts';

export interface History {
  past: Plan[];
  present: Plan;
  future: Plan[];
}

export type HistoryAction =
  | { type: 'load'; plan: Plan }
  /** A finished edit. `origin` is where a drag started, so the whole drag is one undo step. */
  | { type: 'commit'; plan: Plan; origin?: Plan }
  /** Mid-drag: shown, but not an undo step. */
  | { type: 'preview'; plan: Plan }
  | { type: 'undo' }
  | { type: 'redo' }
  /** The server has numbered the plan. Not an edit. */
  | { type: 'saved'; revision: number; updatedAt?: string };

const LIMIT = 200;

export function historyReducer(state: History, action: HistoryAction): History {
  switch (action.type) {
    case 'load':
      return { past: [], present: action.plan, future: [] };

    case 'preview':
      return { ...state, present: action.plan };

    case 'commit': {
      const before = action.origin ?? state.present;
      if (before === action.plan) return state;
      return { past: [...state.past, before].slice(-LIMIT), present: action.plan, future: [] };
    }

    case 'undo': {
      if (!state.past.length) return state;
      return {
        past: state.past.slice(0, -1),
        present: state.past[state.past.length - 1],
        future: [state.present, ...state.future],
      };
    }

    case 'redo': {
      if (!state.future.length) return state;
      return {
        past: [...state.past, state.present],
        present: state.future[0],
        future: state.future.slice(1),
      };
    }

    case 'saved': {
      // Stamped on every state, so undoing past a save does not bring back an old revision number.
      const stamp = (plan: Plan): Plan => ({ ...plan, revision: action.revision, updatedAt: action.updatedAt });
      return { past: state.past.map(stamp), present: stamp(state.present), future: state.future.map(stamp) };
    }
  }
}
