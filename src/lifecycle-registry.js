function createLifecycleRegistry(options = {}) {
  const onCleanupError = typeof options.onCleanupError === "function" ? options.onCleanupError : () => {};
  const timers = new Map();
  const cleanups = [];
  let disposed = false;
  let disposePromise = null;

  function trackTimer(timer, clear, label = "timer") {
    if (!timer) return timer;
    if (disposed) {
      clear(timer);
      return timer;
    }
    timer.unref?.();
    timers.set(timer, { clear, label: String(label || "timer") });
    return timer;
  }

  function setTrackedTimeout(callback, delay, label) {
    let timer = null;
    timer = setTimeout(() => {
      timers.delete(timer);
      callback();
    }, delay);
    return trackTimer(timer, clearTimeout, label || "timeout");
  }

  function setTrackedInterval(callback, delay, label) {
    return trackTimer(setInterval(callback, delay), clearInterval, label || "interval");
  }

  function clearTimer(timer) {
    const record = timers.get(timer);
    if (!record) return false;
    timers.delete(timer);
    record.clear(timer);
    return true;
  }

  function registerCleanup(label, callback) {
    if (typeof callback !== "function") throw new TypeError("Lifecycle cleanup must be a function.");
    if (disposed) throw new Error("Lifecycle registry is already disposed.");
    const record = { label: String(label || "cleanup"), callback, active: true };
    cleanups.push(record);
    return () => { record.active = false; };
  }

  async function dispose() {
    if (disposePromise) return disposePromise;
    disposed = true;
    disposePromise = (async () => {
      const timerRecords = [...timers.entries()];
      timers.clear();
      for (const [timer, record] of timerRecords) record.clear(timer);

      const errors = [];
      const activeCleanups = cleanups.filter((record) => record.active).reverse();
      for (const record of activeCleanups) {
        record.active = false;
        try {
          await record.callback();
        } catch (error) {
          errors.push({ label: record.label, error });
          try { onCleanupError(error, record.label); } catch (_error) {}
        }
      }
      return {
        clearedTimers: timerRecords.length,
        completedCleanups: activeCleanups.length - errors.length,
        errors
      };
    })();
    return disposePromise;
  }

  return {
    clearTimer,
    dispose,
    registerCleanup,
    setInterval: setTrackedInterval,
    setTimeout: setTrackedTimeout,
    stats: () => ({ disposed, timerCount: timers.size, cleanupCount: cleanups.filter((record) => record.active).length })
  };
}

module.exports = { createLifecycleRegistry };
