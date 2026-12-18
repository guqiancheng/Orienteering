import { describe, expect, it, vi } from 'vitest';
import { createTrainingExitGate } from '../../../src/mobile/training';

describe('training exit gate', () => {
  it('serializes persistence and waits for in-flight writes before cleanup', async () => {
    const gate = createTrainingExitGate();
    const order: string[] = [];
    let releaseWrite: () => void = () => undefined;
    const firstWrite = gate.write(
      () =>
        new Promise<void>((resolve) => {
          releaseWrite = () => {
            order.push('save-done');
            resolve();
          };
        }),
    );
    await Promise.resolve();
    const queuedWrite = gate.write(async () => {
      order.push('queued-save');
    });
    const queuedOutcome = queuedWrite.then(
      () => 'saved',
      (error: Error) => error.message,
    );
    const frozen = gate.freeze().then(() => {
      order.push('cleanup-start');
    });
    expect(gate.isExited()).toBe(true);

    await expect(gate.write(async () => undefined)).rejects.toThrow('TRAINING_EXITED');
    await Promise.resolve();
    expect(order).toEqual([]);

    releaseWrite();
    await firstWrite;
    expect(await queuedOutcome).toBe('TRAINING_EXITED');
    await frozen;
    expect(order).toEqual(['save-done', 'cleanup-start']);
  });

  it('rejects a delayed writer once frozen and allows retry after unfreeze', async () => {
    const gate = createTrainingExitGate();
    const write = vi.fn(async () => undefined);
    await gate.write(write);
    await gate.freeze();
    await expect(gate.write(write)).rejects.toThrow('TRAINING_EXITED');
    expect(write).toHaveBeenCalledTimes(1);

    gate.unfreeze();
    await gate.write(write);
    expect(write).toHaveBeenCalledTimes(2);
  });
});
