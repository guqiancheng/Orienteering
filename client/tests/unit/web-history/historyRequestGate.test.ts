import { describe, expect, it } from 'vitest';
import { createHistoryRequestGate } from '../../../src/web/pages/HistoryPage';

describe('history request gate', () => {
  it('invalidates an in-flight refresh once a write begins and after it ends', () => {
    const gate = createHistoryRequestGate();
    const staleRefresh = gate.beginLoad();
    expect(gate.isCurrent(staleRefresh)).toBe(true);

    gate.beginWrite();
    expect(gate.isCurrent(staleRefresh)).toBe(false);

    gate.endWrite();
    expect(gate.isCurrent(staleRefresh)).toBe(false);
  });

  it('rejects a refresh started while a write is still in flight', () => {
    const gate = createHistoryRequestGate();
    gate.beginWrite();
    const refreshDuringWrite = gate.beginLoad();

    expect(gate.isCurrent(refreshDuringWrite)).toBe(false);

    gate.endWrite();
    expect(gate.isCurrent(refreshDuringWrite)).toBe(false);
  });

  it('accepts a fresh refresh only after the write has finished', () => {
    const gate = createHistoryRequestGate();
    gate.beginWrite();
    gate.endWrite();

    const freshRefresh = gate.beginLoad();
    expect(gate.isCurrent(freshRefresh)).toBe(true);
  });

  it('keeps only the latest of consecutive refreshes current', () => {
    const gate = createHistoryRequestGate();
    const first = gate.beginLoad();
    const second = gate.beginLoad();

    expect(gate.isCurrent(first)).toBe(false);
    expect(gate.isCurrent(second)).toBe(true);
  });

  it('keeps writes mutually exclusive for nested tickets', () => {
    const gate = createHistoryRequestGate();
    gate.beginWrite();
    gate.beginWrite();
    const refresh = gate.beginLoad();
    expect(gate.isCurrent(refresh)).toBe(false);

    gate.endWrite();
    expect(gate.isCurrent(refresh)).toBe(false);

    gate.endWrite();
    const afterWrites = gate.beginLoad();
    expect(gate.isCurrent(afterWrites)).toBe(true);
  });
});
