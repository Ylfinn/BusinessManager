(function initializeRendererDialogSystem(global) {
  "use strict";

  const DEFAULT_FOCUSABLE = "button:not([disabled]), input:not([type='hidden']):not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";

  function focusableElements(root, selector = DEFAULT_FOCUSABLE) {
    if (!root) return [];
    return [...root.querySelectorAll(selector)]
      .filter((node) => !node.classList.contains("hidden") && node.offsetParent !== null);
  }

  function wrapTabFocus(event, root, selector = DEFAULT_FOCUSABLE) {
    if (event?.key !== "Tab") return false;
    const focusable = focusableElements(root, selector);
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return false;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
      return true;
    }
    if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
      return true;
    }
    return false;
  }

  function focusFirstEditable(body, dialog, onFocused) {
    const first = body?.querySelector?.("input:not([type='checkbox']):not([type='hidden']), textarea");
    if (!first || dialog?.contains?.(document.activeElement)) return null;
    first.focus({ preventScroll: true });
    onFocused?.(first);
    return first;
  }

  function restoreFocus(node) {
    if (!node || !document.contains(node)) return false;
    node.focus({ preventScroll: true });
    return true;
  }

  global.RendererDialogSystem = Object.freeze({ focusFirstEditable, focusableElements, restoreFocus, wrapTabFocus });
})(window);
