(function installBusinessUIMotion(global) {
  "use strict";

  const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
  const presets = Object.freeze({
    instant: 90,
    fast: 120,
    popover: 140,
    exit: 160,
    page: 180,
    rootPage: 200,
    layer: 220,
    rootStructural: 240,
    sheet: 260,
    summary: 260,
    feedback: 220,
    ease: [0.22, 1, 0.36, 1],
    easeIn: [0.4, 0, 1, 1],
    easeSpring: [0.2, 1.08, 0.3, 1]
  });
  const activeAnimations = new WeakMap();

  const cssTokens = Object.freeze({
    "--motion-instant": `${presets.instant}ms`,
    "--motion-fast": `${presets.fast}ms`,
    "--motion-popover": `${presets.popover}ms`,
    "--motion-exit": `${presets.exit}ms`,
    "--motion-page": `${presets.page}ms`,
    "--motion-root-page": `${presets.rootPage}ms`,
    "--motion-layer": `${presets.layer}ms`,
    "--motion-root-structural": `${presets.rootStructural}ms`,
    "--motion-sheet": `${presets.sheet}ms`,
    "--motion-summary": `${presets.summary}ms`,
    "--motion-normal": `${presets.layer}ms`,
    "--motion-slow": `${presets.sheet}ms`,
    "--motion-ease-enter": `cubic-bezier(${presets.ease.join(",")})`,
    "--motion-ease-exit": `cubic-bezier(${presets.easeIn.join(",")})`,
    "--motion-ease-spring": `cubic-bezier(${presets.easeSpring.join(",")})`,
    "--ease-ios": `cubic-bezier(${presets.ease.join(",")})`,
    "--ease-ios-spring": `cubic-bezier(${presets.easeSpring.join(",")})`
  });

  function enabled() {
    return !global.matchMedia?.(REDUCED_MOTION_QUERY)?.matches;
  }

  function shouldAnimate() {
    return enabled() && global.document?.visibilityState !== "hidden";
  }

  function elements(target) {
    if (!target) return [];
    if (target instanceof Element) return [target];
    if (typeof target === "string") return [...document.querySelectorAll(target)];
    return [...target].filter((node) => node instanceof Element);
  }

  function resolvedMotion() {
    return { finished: Promise.resolve(), cancel() {}, release() {} };
  }

  function easingValue(value) {
    return Array.isArray(value) ? `cubic-bezier(${value.join(",")})` : value;
  }

  function clearSummaryState(node) {
    if (!node?.classList?.contains("motion-summary-group")) return;
    node.classList.remove("motion-summary-pending", "motion-summary-revealing");
    node.style.removeProperty("transform");
    node.style.removeProperty("opacity");
    node.style.removeProperty("will-change");
  }

  function cancel(target) {
    elements(target).forEach((node) => {
      const active = activeAnimations.get(node);
      if (active) {
        active.animation?.cancel();
        activeAnimations.delete(node);
        node.style.willChange = active.previousWillChange;
      }
      clearSummaryState(node);
    });
  }

  function animatedProperties(keyframes) {
    const frames = Array.isArray(keyframes) ? keyframes : [keyframes];
    const properties = new Set();
    frames.forEach((frame) => {
      if (Object.hasOwn(frame || {}, "transform")) properties.add("transform");
      if (Object.hasOwn(frame || {}, "opacity")) properties.add("opacity");
    });
    return [...properties].join(", ");
  }

  function animate(target, keyframes, options = {}) {
    const nodes = elements(target);
    if (!nodes.length) return resolvedMotion();
    cancel(nodes);
    // Reduced-motion, hidden-page, and non-WAAPI fallbacks are intentionally
    // synchronous.  The surrounding render path already writes the target
    // DOM state, so applying a final frame here would leave permanent inline
    // transform/opacity styles behind (and would make the next transition
    // start from the wrong computed style).
    if (!shouldAnimate() && options.essential !== true) return resolvedMotion();
    const duration = Number(options.duration ?? presets.fast);
    const easing = easingValue(options.easing || presets.ease);
    const retain = options.retain === true;
    const willChange = animatedProperties(keyframes);
    const records = nodes.map((node, index) => {
      const previousWillChange = node.style.willChange;
      if (willChange) node.style.willChange = willChange;
      if (typeof node.animate !== "function") {
        return { node, animation: null, previousWillChange };
      }
      const animation = node.animate(keyframes, {
        duration,
        easing,
        fill: options.fill || "both",
        delay: typeof options.delay === "function" ? options.delay(index) : Number(options.delay || 0)
      });
      activeAnimations.set(node, { animation, previousWillChange });
      return { node, animation, previousWillChange };
    });
    let released = false;
    const restoreWillChange = () => {
      records.forEach(({ node, animation, previousWillChange }) => {
        const active = activeAnimations.get(node);
        if (!animation) node.style.willChange = previousWillChange;
        if (active?.animation === animation) {
          node.style.willChange = previousWillChange;
        }
      });
    };
    const release = () => {
      if (released) return;
      released = true;
      records.forEach(({ node, animation, previousWillChange }) => {
        const active = activeAnimations.get(node);
        if (!animation) node.style.willChange = previousWillChange;
        if (active?.animation === animation) {
          activeAnimations.delete(node);
          node.style.willChange = previousWillChange;
        }
        animation?.cancel();
      });
    };
    const finished = Promise.all(records.map(({ animation }) => animation?.finished?.catch(() => undefined) || Promise.resolve()))
      .then(() => {
        if (released) return;
        restoreWillChange();
        if (!retain) release();
      });
    return {
      finished,
      cancel() {
        release();
      },
      release
    };
  }

  function pageMotionSpec(kind = "peer", direction = 1) {
    if (kind === "forward") return { x: 10, opacity: 0.92, duration: presets.layer };
    if (kind === "back") return { x: -8, opacity: 0.94, duration: presets.page };
    if (kind === "structural") return { x: 4, opacity: 0.88, duration: presets.rootStructural };
    if (kind === "neutral") return { x: 0, opacity: 0.94, duration: presets.exit };
    return { x: direction < 0 ? -6 : 6, opacity: 0.94, duration: presets.rootPage };
  }

  function enterPage(node, options = {}) {
    if (!node) return resolvedMotion();
    cancel(node);
    node.style.removeProperty("transform");
    node.style.removeProperty("opacity");
    if (!shouldAnimate()) return resolvedMotion();
    const spec = pageMotionSpec(options.kind, Number(options.direction || 1));
    if (Number.isFinite(Number(options.distance))) {
      spec.x = Number(options.direction || 1) < 0 ? -Math.abs(Number(options.distance)) : Math.abs(Number(options.distance));
    }
    const from = { opacity: spec.opacity };
    if (spec.x) from.transform = `translate3d(${spec.x}px, 0, 0)`;
    const to = { opacity: 1 };
    if (spec.x) to.transform = "translate3d(0, 0, 0)";
    return animate(node, [from, to], { duration: Number(options.duration || spec.duration), easing: presets.ease });
  }

  function enterSummary(node, options = {}) {
    if (!node) return resolvedMotion();
    cancel(node);
    clearSummaryState(node);
    if (!shouldAnimate()) return resolvedMotion();
    const distance = Number.isFinite(Number(options.distance)) ? Number(options.distance) : 3;
    const motion = animate(node, [
      { opacity: 0, transform: `translate3d(0, ${distance}px, 0)` },
      { opacity: 1, transform: "translate3d(0, 0, 0)" }
    ], {
      duration: Number(options.duration ?? presets.summary),
      delay: Number(options.delay ?? 16),
      easing: options.easing || presets.ease
    });
    node.classList.add("motion-summary-revealing");
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearSummaryState(node);
    };
    const finished = Promise.resolve(motion.finished).finally(cleanup);
    return {
      finished,
      cancel() {
        motion.cancel();
        cleanup();
      }
    };
  }

  function enterLayer(node, options = {}) {
    const type = options.type || "dialog";
    if (type === 'confirmation') return animate(node, [{ opacity: 0 }, { opacity: 1 }], { duration: presets.fast, easing: presets.ease });
    const from = type === "bottom-sheet"
      ? { transform: "translate3d(0, 100%, 0)" }
      : type === "sheet"
        ? { opacity: 0.96, transform: "translate3d(0, 18px, 0)" }
        : type === "detail"
          ? { opacity: 0.92, transform: "translate3d(10px, 0, 0)" }
          : type === "work"
            ? { opacity: 0, transform: "translate3d(0, 4px, 0)" }
          : type === "popover"
            ? { opacity: 0, transform: "translate3d(0, -4px, 0) scale(0.985)" }
            : { opacity: 0, transform: "translate3d(0, 4px, 0) scale(0.985)" };
    const to = type === "dialog" || type === "popover"
      ? { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" }
      : type === "bottom-sheet"
        ? { transform: "translate3d(0, 0, 0)" }
        : { opacity: 1, transform: "translate3d(0, 0, 0)" };
    return animate(node, [from, to], {
      duration: type === "popover" ? presets.popover : type === "sheet" || type === "bottom-sheet" ? presets.sheet : presets.layer,
      easing: presets.ease
    });
  }

  function leaveLayer(node, options = {}) {
    const type = options.type || "dialog";
    if (type === 'confirmation') return animate(node, [{ opacity: 1 }, { opacity: 0 }], { duration: presets.instant, easing: presets.easeIn, retain: options.retain === true });
    const to = type === "bottom-sheet"
      ? { transform: "translate3d(0, 100%, 0)" }
      : type === "sheet"
        ? { opacity: 0, transform: "translate3d(0, 18px, 0)" }
        : type === "detail"
          ? { opacity: 0, transform: "translate3d(-8px, 0, 0)" }
          : type === "work"
            ? { opacity: 0, transform: "translate3d(0, 4px, 0)" }
          : type === "popover"
            ? { opacity: 0, transform: "translate3d(0, -2px, 0) scale(0.99)" }
            : { opacity: 0, transform: "translate3d(0, 4px, 0) scale(0.99)" };
    const from = type === "dialog" || type === "popover"
      ? { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" }
      : { opacity: 1, transform: "translate3d(0, 0, 0)" };
    return animate(node, [from, to], {
      duration: type === "detail" || type === "sheet" || type === "bottom-sheet" ? presets.page : type === "popover" ? presets.fast : presets.exit,
      easing: presets.easeIn,
      retain: options.retain === true
    });
  }

  function enterBackdrop(node) {
    return animate(node, [{ opacity: 0 }, { opacity: 1 }], { duration: presets.exit, easing: presets.ease });
  }

  function leaveBackdrop(node, options = {}) {
    return animate(node, [{ opacity: 1 }, { opacity: 0 }], {
      duration: presets.exit,
      easing: presets.easeIn,
      retain: options.retain === true
    });
  }

  function feedback(node, tone = "success") {
    if (!node) return resolvedMotion();
    node.dataset.motionTone = tone;
    const animation = animate(node, [
      { transform: "translate3d(0, 0, 0) scale(1)" },
      { transform: "translate3d(0, -1px, 0) scale(1.04)", offset: 0.45 },
      { transform: "translate3d(0, 0, 0) scale(1)" }
    ], { duration: presets.feedback, easing: presets.easeSpring });
    Promise.resolve(animation.finished).finally(() => delete node.dataset.motionTone);
    return animation;
  }

  function captureLayout(container, selector = "[data-motion-key]") {
    const rects = new Map();
    if (!container || !enabled()) return rects;
    container.querySelectorAll(selector).forEach((node) => {
      const key = node.dataset.motionKey;
      if (key) rects.set(key, node.getBoundingClientRect());
    });
    return rects;
  }

  function animateLayout(container, before, selector = "[data-motion-key]") {
    if (!container || !before?.size || !enabled()) return;
    requestAnimationFrame(() => {
      const nodes = [...container.querySelectorAll(selector)];
      if (nodes.length > 40) {
        animate(container, [{ opacity: 0.97 }, { opacity: 1 }], { duration: presets.fast, easing: presets.ease });
        return;
      }
      nodes.forEach((node) => {
        const first = before.get(node.dataset.motionKey);
        if (!first) return;
        const last = node.getBoundingClientRect();
        const x = first.left - last.left;
        const y = first.top - last.top;
        if (Math.abs(x) < 1 && Math.abs(y) < 1) return;
        animate(node, [
          { transform: `translate3d(${x}px, ${y}px, 0)` },
          { transform: "translate3d(0, 0, 0)" }
        ], { duration: presets.page, easing: presets.ease });
      });
    });
  }

  function transitionView(update, options = {}) {
    if (typeof update !== "function") return Promise.resolve();
    const direction = Number(options.direction || 1) < 0 ? "back" : "forward";
    const kind = options.kind || (direction === "back" ? "back" : "peer");
    document.documentElement.dataset.viewTransitionDirection = direction;
    document.documentElement.dataset.viewTransitionKind = kind;
    const cleanup = () => {
      delete document.documentElement.dataset.viewTransitionDirection;
      delete document.documentElement.dataset.viewTransitionKind;
    };
    let readyCalled = false;
    let readyError = null;
    const onReady = () => {
      if (readyCalled) return;
      readyCalled = true;
      try {
        options.onReady?.();
      } catch (error) {
        readyError = error;
      }
    };
    const finishFallback = (result) => Promise.resolve(result).then(
      (value) => {
        onReady();
        if (readyError) throw readyError;
        return value;
      },
      (error) => {
        onReady();
        throw error;
      }
    ).finally(cleanup);
    if (!shouldAnimate() || typeof document.startViewTransition !== "function") {
      try {
        return finishFallback(update());
      } catch (error) {
        onReady();
        cleanup();
        return Promise.reject(error);
      }
    }
    try {
      const transition = document.startViewTransition(update);
      Promise.resolve(transition.ready).then(onReady, onReady);
      return Promise.resolve(transition.finished).then(
        (value) => {
          onReady();
          if (readyError) throw readyError;
          return value;
        },
        (error) => {
          onReady();
          throw error;
        }
      ).finally(cleanup);
    } catch (error) {
      try {
        return finishFallback(update());
      } catch (fallbackError) {
        onReady();
        cleanup();
        return Promise.reject(fallbackError || error);
      }
    }
  }

  Object.entries(cssTokens).forEach(([name, value]) => global.document?.documentElement?.style.setProperty(name, value));

  global.BusinessUIMotion = Object.freeze({
    presets,
    enabled,
    shouldAnimate,
    animate,
    cancel,
    enterPage,
    enterSummary,
    enterLayer,
    leaveLayer,
    enterBackdrop,
    leaveBackdrop,
    feedback,
    captureLayout,
    animateLayout,
    transitionView
  });
})(window);
