/**
 * Control-code rules shared with the backend (`server/app/domain/codes.py`).
 *
 * 17 letters x 3 digits x 2 orders = 102 combinations.  Characters that are
 * easy to confuse (0/O, 1/I/L, 2/Z, 5/S, 6/9, 8/B, Q/W/M) are excluded.
 * The backend remains the single source of truth when a course is saved.
 */

export const CODE_LETTERS = 'ACDEFGHJKNPRTUVXY';
export const CODE_DIGITS = '347';

// Keep this order identical to the Python tuple: letter-first, then digit-first.
export const ALL_CODES: readonly string[] = Object.freeze([
  ...Array.from(CODE_LETTERS).flatMap((letter) =>
    Array.from(CODE_DIGITS).map((digit) => `${letter}${digit}`),
  ),
  ...Array.from(CODE_LETTERS).flatMap((letter) =>
    Array.from(CODE_DIGITS).map((digit) => `${digit}${letter}`),
  ),
]);

export const CODE_COUNT = ALL_CODES.length; // 102

const CODE_SET: ReadonlySet<string> = new Set(ALL_CODES);

/** True only for an exact `letter+digit` or `digit+letter` code from the set. */
export function isValidCode(code: unknown): code is string {
  return typeof code === 'string' && CODE_SET.has(code);
}

/**
 * Draw `count` distinct legal codes.
 *
 * `random` defaults to Math.random and can be replaced in tests or when a
 * deterministic sequence is desired.  The backend re-validates and assigns the
 * authoritative codes.
 */
export function generateCodes(count: number, random: () => number = Math.random): string[] {
  if (!Number.isInteger(count) || count < 0 || count > CODE_COUNT) {
    throw new RangeError(`count must be an integer between 0 and ${CODE_COUNT}`);
  }

  const pool = [...ALL_CODES];
  for (let i = 0; i < count; i += 1) {
    const j = i + Math.floor(random() * (pool.length - i));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, count);
}
