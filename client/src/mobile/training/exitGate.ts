/**
 * Serializes local training persistence and freezes submission before exit
 * cleanup starts. Once frozen, queued/late writes are rejected so stale async
 * results can never resurrect a cleared training slot or override navigation.
 */
export class TrainingExitGate {
  private exited = false;
  private writes: Promise<void> = Promise.resolve();

  isExited(): boolean {
    return this.exited;
  }

  /** Synchronously freezes new writes and resolves after in-flight writes settle. */
  freeze(): Promise<void> {
    this.exited = true;
    return this.writes;
  }

  /** Re-opens writes only when exit cleanup failed and the page stays mounted. */
  unfreeze(): void {
    this.exited = false;
  }

  write(task: () => Promise<void>): Promise<void> {
    if (this.exited) {
      return Promise.reject(new Error('TRAINING_EXITED'));
    }
    const run = this.writes.then(async () => {
      if (this.exited) throw new Error('TRAINING_EXITED');
      await task();
    });
    this.writes = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

export function createTrainingExitGate(): TrainingExitGate {
  return new TrainingExitGate();
}
