(function initializeRendererNavigation(global) {
  "use strict";

  function moduleById(modules = [], id = "") {
    return modules.find((mod) => mod.id === id) || null;
  }

  function allowedModules({ modules = [], currentUser = null, permissions = new Set(), admin = false, onboardingAllowedIds = null } = {}) {
    if (!currentUser) return [];
    const allowed = modules.filter((mod) => mod.id !== "createOrder" && !mod.hidden
      && (!mod.adminOnly || admin)
      && (mod.alwaysAllowed || permissions.has(mod.permission || mod.id)));
    return onboardingAllowedIds instanceof Set
      ? allowed.filter((mod) => onboardingAllowedIds.has(mod.id))
      : allowed;
  }

  global.RendererNavigation = Object.freeze({ allowedModules, moduleById });
})(window);
