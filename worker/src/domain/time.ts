/**
 * Every time the worker stores or compares is a canonical ISO string from
 * Date#toISOString (UTC, milliseconds, `Z`). Canonical strings sort and
 * compare correctly as text, which D1 queries and incident subjects rely on,
 * so every time that arrives from outside goes through `iso` first.
 */
export type Iso = string;

export function iso(value: string | number | Date): Iso {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) throw new RangeError(`not a time: ${String(value)}`);
  return d.toISOString();
}

/** `iso` for optional values: null and undefined pass through. */
export function isoOrNull(value: string | number | Date | null | undefined): Iso | null {
  return value === null || value === undefined ? null : iso(value);
}

export const ms = (t: Iso): number => Date.parse(t);

export const addSeconds = (t: Iso, seconds: number): Iso => new Date(ms(t) + seconds * 1000).toISOString();

export function maxIso(...values: (Iso | null | undefined)[]): Iso | null {
  let best: Iso | null = null;
  for (const v of values) if (v && (best === null || v > best)) best = v;
  return best;
}

export function minIso(...values: (Iso | null | undefined)[]): Iso | null {
  let best: Iso | null = null;
  for (const v of values) if (v && (best === null || v < best)) best = v;
  return best;
}
