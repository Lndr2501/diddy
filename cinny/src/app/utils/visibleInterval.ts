type WindowVisibilityBridge = {
  isVisible?: () => boolean;
  subscribe?: (listener: (visible: boolean) => void) => () => void;
};

const getVisibilityBridge = (): WindowVisibilityBridge | undefined =>
  (window as unknown as { __DIDDY_WINDOW_VISIBILITY__?: WindowVisibilityBridge })
    .__DIDDY_WINDOW_VISIBILITY__;

/**
 * True when both the document and (under Electron, where backgroundThrottling is disabled so
 * calls keep running) the native window are visible.
 */
export const isPageVisible = (): boolean => {
  if (document.visibilityState !== 'visible') return false;
  const bridge = getVisibilityBridge();
  return typeof bridge?.isVisible === 'function' ? bridge.isVisible() : true;
};

/** Subscribes to changes in combined document and native window visibility. */
export const subscribePageVisibility = (onChange: () => void): (() => void) => {
  let visible = isPageVisible();
  const handle = () => {
    const next = isPageVisible();
    if (next === visible) return;
    visible = next;
    onChange();
  };
  document.addEventListener('visibilitychange', handle);
  const bridge = getVisibilityBridge();
  const unsubscribeBridge =
    typeof bridge?.subscribe === 'function' ? bridge.subscribe(handle) : undefined;
  return () => {
    document.removeEventListener('visibilitychange', handle);
    unsubscribeBridge?.();
  };
};

/**
 * Like setInterval, but only while the window is visible: a hidden Diddy (minimised, other app in
 * front) no longer wakes up at all for background timers. Background throttling is off in both
 * desktop shells so calls keep running; these timers would otherwise run at full rate too.
 * While hidden the interval is cleared; when the window becomes visible again an overdue (or
 * `fireOnVisible`) run happens first and the interval restarts afterwards.
 */
export const setVisibleInterval = (
  run: () => void,
  ms: number,
  /** run on every return to visible, overdue or not (clocks that must be current when seen) */
  { fireOnVisible = false }: { fireOnVisible?: boolean } = {}
): (() => void) => {
  let last = Date.now();
  let timer: number | undefined;
  let stopped = false;

  const stopTimer = () => {
    if (timer !== undefined) {
      window.clearInterval(timer);
      timer = undefined;
    }
  };
  const fire = () => {
    last = Date.now();
    run();
  };
  const startTimer = () => {
    if (stopped || timer !== undefined || !isPageVisible()) return;
    timer = window.setInterval(() => {
      if (isPageVisible()) fire();
      else stopTimer();
    }, ms);
  };

  if (isPageVisible()) startTimer();

  const unsubscribe = subscribePageVisibility(() => {
    stopTimer();
    if (!isPageVisible()) return;
    if (fireOnVisible || Date.now() - last >= ms) {
      try {
        fire();
      } finally {
        startTimer();
      }
      return;
    }
    startTimer();
  });

  return () => {
    stopped = true;
    stopTimer();
    unsubscribe();
  };
};
