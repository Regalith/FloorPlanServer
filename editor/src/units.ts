// Lengths as people type and read them. Everything is stored in centimetres; this is only the surface.

import type { Units } from './model.ts';

const CM_PER_INCH = 2.54;

function trimNumber(value: number, decimals: number): string {
  return Number(value.toFixed(decimals)).toString();
}

/** Feet and inches to the nearest quarter inch, which is about what a tape measure is read to. */
function formatFeetInches(cm: number): string {
  const sign = cm < 0 ? '-' : '';
  const quarters = Math.round((Math.abs(cm) / CM_PER_INCH) * 4);
  const feet = Math.floor(quarters / 48);
  const inches = (quarters - feet * 48) / 4;
  if (feet === 0) return `${sign}${trimNumber(inches, 2)}"`;
  return `${sign}${feet}' ${trimNumber(inches, 2)}"`;
}

export function formatLength(cm: number, units: Units): string {
  switch (units) {
    case 'm':
      return `${trimNumber(cm / 100, 3)} m`;
    case 'ftin':
      return formatFeetInches(cm);
    default:
      return `${trimNumber(cm, 1)} cm`;
  }
}

export function formatArea(squareCm: number, units: Units): string {
  if (units === 'ftin') return `${trimNumber(squareCm / (30.48 * 30.48), 1)} ft²`;
  return `${trimNumber(squareCm / 10000, 2)} m²`;
}

const NUMBER = String.raw`\d+(?:\.\d+)?|\.\d+`;

/** "4", "4.5", "4 1/2", "1/2" -- a quantity of inches as written on a tape. */
function parseInches(text: string): number | null {
  const match = new RegExp(String.raw`^(${NUMBER})?\s*(?:(\d+)\s*/\s*(\d+))?$`).exec(text.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const whole = match[1] ? Number(match[1]) : 0;
  const fraction = match[2] ? Number(match[2]) / Number(match[3]) : 0;
  return Number.isFinite(fraction) ? whole + fraction : null;
}

/**
 * Reads a length in centimetres, or null if it cannot. Takes whatever is on the tape: "365.8", "3.66 m",
 * "12'", "12' 4 1/2\"", "12ft 4in", "148in". A bare number is in the current units -- and in inches when
 * those are feet and inches, since that is how a tape is usually read off.
 */
export function parseLength(input: string, units: Units): number | null {
  const text = input
    .trim()
    .toLowerCase()
    .replace(/[′’‘`]/g, "'")
    .replace(/[″“”]|''/g, '"')
    // No \b in front: "17ft" has no word boundary between the 7 and the f.
    .replace(/(?:feet|foot|ft)\b/g, "'")
    .replace(/(?:inches|inch|in)\b/g, '"');

  if (!text) return null;

  const negative = text.startsWith('-');
  const body = negative ? text.slice(1).trim() : text;
  const signed = (cm: number | null): number | null => (cm === null ? null : negative ? -cm : cm);

  // Feet, then optionally inches: 12' / 12' 4 / 12' 4 1/2"
  const feet = new RegExp(String.raw`^(${NUMBER})\s*'\s*(.*)$`).exec(body);
  if (feet) {
    const rest = feet[2].replace(/"$/, '').trim();
    const inches = rest ? parseInches(rest) : 0;
    return inches === null ? null : signed((Number(feet[1]) * 12 + inches) * CM_PER_INCH);
  }

  // Inches with a mark: 148" / 4 1/2"
  if (body.endsWith('"')) {
    const inches = parseInches(body.slice(0, -1));
    return signed(inches === null ? null : inches * CM_PER_INCH);
  }

  // Metric with a unit, or a bare number.
  const metric = new RegExp(String.raw`^(${NUMBER})\s*(mm|cm|m)?$`).exec(body);
  if (metric) {
    const value = Number(metric[1]);
    switch (metric[2]) {
      case 'mm':
        return signed(value / 10);
      case 'cm':
        return signed(value);
      case 'm':
        return signed(value * 100);
      default:
        if (units === 'm') return signed(value * 100);
        if (units === 'ftin') return signed(value * CM_PER_INCH);
        return signed(value);
    }
  }

  // A bare fraction or mixed number in feet-and-inches mode: 4 1/2
  if (units === 'ftin') {
    const inches = parseInches(body);
    if (inches !== null) return signed(inches * CM_PER_INCH);
  }

  return null;
}
