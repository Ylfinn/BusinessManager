(async function installPerformanceObservation() {
  'use strict';
  const api = window.nativeDesktopAPI;
  if (!api || !(await api.getPerformanceStatus()).enabled) return;
  const report = (kind, started, duration, interaction = '') => api.reportPerformanceObservation({
    kind, startedAt: performance.timeOrigin + started, durationMs: duration, interaction, success: true
  });
  // Event-to-next-frame measures response opportunity, not business success.
  // Acceptance still checks the resulting screen and SQL ledger separately.
  for (const type of ['pointerdown', 'keydown']) document.addEventListener(type, event => {
    if (!event.isTrusted || document.visibilityState !== 'visible') return;
    const started = performance.now();
    requestAnimationFrame(() => report('input-feedback', started, performance.now() - started, type));
  }, { capture: true, passive: true });
  if (typeof PerformanceObserver !== 'function') return;
  try {
    const observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) report('longtask', entry.startTime, entry.duration);
    });
    observer.observe({ type: 'longtask', buffered: true });
  } catch { /* The active Chromium may not expose the optional timing source. */ }
  try {
    const observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) report('event-timing', entry.startTime, entry.duration, entry.name);
    });
    observer.observe({ type: 'event', buffered: true, durationThreshold: 16 });
  } catch { /* Keep deterministic frame observations on older Chromium. */ }
})().catch(() => {});
