export const SEPOLIA_HTTP_BATCH_CONFIG = {
  batchSize: 10,
  wait: 30,
} as const;

export interface VisibilityAwarePollerOptions {
  intervalMs: number;
  onPoll: () => Promise<void> | void;
  isHidden?: () => boolean;
  subscribeVisibility?: (onChange: () => void) => () => void;
  setIntervalFn?: (fn: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
  runImmediately?: boolean;
}

export interface VisibilityAwarePoller {
  trigger: () => Promise<void>;
  stop: () => void;
  isStopped: () => boolean;
}

function defaultIsHidden(): boolean {
  if (typeof document === "undefined") {
    return false;
  }
  return Boolean(document.hidden);
}

function defaultSubscribeVisibility(onChange: () => void): () => void {
  if (typeof document === "undefined") {
    return () => {};
  }
  document.addEventListener("visibilitychange", onChange);
  return () => {
    document.removeEventListener("visibilitychange", onChange);
  };
}

/**
 * Visibility-aware single-flight poller:
 * - Skips scheduled polls while the browser tab is hidden.
 * - Prevents overlapping in-flight RPC polls.
 * - Executes one immediate catch-up poll when the tab becomes visible again.
 * - Never interferes with pending transaction receipt tracking.
 */
export function createVisibilityAwarePoller(
  options: VisibilityAwarePollerOptions
): VisibilityAwarePoller {
  const isHidden = options.isHidden ?? defaultIsHidden;
  const subscribeVisibility =
    options.subscribeVisibility ?? defaultSubscribeVisibility;
  const setIntervalFn =
    options.setIntervalFn ??
    ((fn: () => void, ms: number) => globalThis.setInterval(fn, ms));
  const clearIntervalFn =
    options.clearIntervalFn ??
    ((handle: unknown) =>
      globalThis.clearInterval(handle as ReturnType<typeof setInterval>));

  let stopped = false;
  let inFlight = false;
  let timerHandle: unknown = null;

  const trigger = async (): Promise<void> => {
    if (stopped || inFlight || isHidden()) {
      return;
    }
    inFlight = true;
    try {
      await options.onPoll();
    } finally {
      inFlight = false;
    }
  };

  const stopTimer = () => {
    if (timerHandle !== null) {
      clearIntervalFn(timerHandle);
      timerHandle = null;
    }
  };

  const startTimer = () => {
    if (stopped || timerHandle !== null || isHidden()) {
      return;
    }
    timerHandle = setIntervalFn(() => {
      void trigger();
    }, options.intervalMs);
  };

  const handleVisibilityChange = () => {
    if (stopped) {
      return;
    }
    if (isHidden()) {
      stopTimer();
      return;
    }
    startTimer();
    void trigger();
  };

  const unsubscribeVisibility = subscribeVisibility(handleVisibilityChange);

  if (!isHidden()) {
    startTimer();
    if (options.runImmediately !== false) {
      void trigger();
    }
  }

  return {
    trigger,
    stop: () => {
      if (stopped) {
        return;
      }
      stopped = true;
      stopTimer();
      unsubscribeVisibility();
    },
    isStopped: () => stopped,
  };
}
