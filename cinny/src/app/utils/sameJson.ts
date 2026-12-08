/**
 * Deep equality for JSON-like data (plain objects, arrays, primitives), as read from Matrix events
 * after sanitizing. Keys holding `undefined` count as missing. Used to keep the previous object
 * when a re-read gives the same data, so views that compare by reference do not draw again.
 */
export const sameJson = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => sameJson(item, b[i]));
  }
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const ka = Object.keys(ra).filter((k) => ra[k] !== undefined);
  const kb = Object.keys(rb).filter((k) => rb[k] !== undefined);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(rb, k) && sameJson(ra[k], rb[k]));
};

/** `next`, or `prev` when both hold the same data (keeps the reference stable). */
export const keepSame = <T>(prev: T | undefined, next: T): T =>
  prev !== undefined && sameJson(prev, next) ? prev : next;
