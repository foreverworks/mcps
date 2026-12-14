/**
 * Groups what a watcher prints. The first change after a quiet spell goes out at once, with whatever arrived with
 * it; changes that follow within `windowMs` wait and go out together when the window ends, which then opens
 * another. So an assistant told "something changed" is told within a moment, and a burst of writes costs one
 * more line batch per window, not one per write.
 */
export type Batcher<T> = {
  readonly add: (items: readonly T[]) => void;
  /** Prints what is held now, and ends the window. */
  readonly flush: () => void;
  readonly stop: () => void;
};

export type Timers = {
  readonly set: (run: () => void, ms: number) => unknown;
  readonly clear: (handle: unknown) => void;
};

export const makeBatcher = <T>(windowMs: number, emit: (items: readonly T[]) => void, timers: Timers): Batcher<T> => {
  let held: T[] = [];
  let timer: unknown;
  const close = (): void => {
    if (timer !== undefined) timers.clear(timer);
    timer = undefined;
  };
  const open = (): void => {
    timer = timers.set(() => {
      timer = undefined;
      if (held.length === 0) return;
      const batch = held;
      held = [];
      emit(batch);
      open();
    }, windowMs);
  };
  return {
    add: (items) => {
      if (items.length === 0) return;
      if (timer === undefined) {
        emit(items);
        if (windowMs > 0) open();
        return;
      }
      held.push(...items);
    },
    flush: () => {
      close();
      if (held.length === 0) return;
      const batch = held;
      held = [];
      emit(batch);
    },
    stop: () => {
      close();
      held = [];
    },
  };
};
