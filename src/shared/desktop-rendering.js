'use strict';

// The Windows business UI uses CSS compositing. Software rendering avoids
// driver-dependent frame stalls while retaining the same controls and motion.
function useSoftwareRendering(platform, forcedDisableGpu) {
  return platform === 'win32' || forcedDisableGpu === '1';
}

module.exports = { useSoftwareRendering };
