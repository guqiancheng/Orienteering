import { describe, expect, it } from 'vitest';
import { parseEventRef } from './paths';

describe('parseEventRef', () => {
  it('accepts numeric event ids up to ten digits', () => {
    expect(parseEventRef('12')).toEqual({ kind: 'id', value: '12', eventId: 12 });
    expect(parseEventRef('20261214')).toEqual({
      kind: 'id',
      value: '20261214',
      eventId: 20261214,
    });
    expect(parseEventRef('1234567890')).toMatchObject({ kind: 'id', eventId: 1234567890 });
  });

  it('keeps six-character references as codes first', () => {
    expect(parseEventRef('a7c3k4')).toEqual({ kind: 'code', value: 'A7C3K4' });
    expect(parseEventRef('123456')).toEqual({ kind: 'code', value: '123456' });
  });

  it('rejects empty, zero, overlong and non-alphanumeric input', () => {
    expect(parseEventRef('')).toBeNull();
    expect(parseEventRef('0')).toBeNull();
    expect(parseEventRef('12345678901')).toBeNull();
    expect(parseEventRef('12-34')).toBeNull();
  });
});
