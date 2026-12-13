import { describe, expect, it } from 'vitest';
import {
  ALL_CODES,
  CODE_COUNT,
  CODE_DIGITS,
  CODE_LETTERS,
  generateCodes,
  isValidCode,
} from '../../../src/shared/codes';

const FORBIDDEN = new Set('01IL2Z5689OBQWM'.split(''));

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

describe('control codes', () => {
  it('contains exactly the frozen 102 combinations without confusables', () => {
    expect(CODE_LETTERS).toBe('ACDEFGHJKNPRTUVXY');
    expect(CODE_DIGITS).toBe('347');
    expect(CODE_COUNT).toBe(102);
    expect(new Set(ALL_CODES).size).toBe(102);

    for (const code of ALL_CODES) {
      expect(code).toMatch(/^(?:[A-Z][0-9]|[0-9][A-Z])$/);
      expect([...code].some((char) => FORBIDDEN.has(char)), code).toBe(false);
      expect(isValidCode(code)).toBe(true);
    }
  });

  it('generates distinct valid codes deterministically with a seeded random', () => {
    const first = generateCodes(30, seededRandom(20261211));
    const second = generateCodes(30, seededRandom(20261211));

    expect(first).toEqual(second);
    expect(new Set(first).size).toBe(30);
    expect(first.every(isValidCode)).toBe(true);

    const everything = generateCodes(CODE_COUNT, seededRandom(7));
    expect(new Set(everything)).toEqual(new Set(ALL_CODES));
  });

  it('rejects malformed and confusable codes', () => {
    const invalid = ['A1', 'G0', 'O3', '3O', 'Q3', 'W3', 'M3', 'S3', 'B3', 'Z2', 'a3', 'A 3', '', 'A34'];
    for (const code of invalid) {
      expect(isValidCode(code), code).toBe(false);
    }

    expect(isValidCode('A3')).toBe(true);
    expect(isValidCode('3A')).toBe(true);
    expect(isValidCode(7)).toBe(false);
    expect(isValidCode(undefined)).toBe(false);
  });

  it('rejects out-of-range generation counts', () => {
    expect(() => generateCodes(-1)).toThrow(RangeError);
    expect(() => generateCodes(103)).toThrow(RangeError);
    expect(() => generateCodes(1.5)).toThrow(RangeError);
  });
});
