(() => {
  "use strict";

  const nonce = new URLSearchParams(location.search).get("nonce") || "";
  if (/^[A-Za-z0-9_-]{16,128}$/.test(nonce) && window.opener) {
    window.opener.postMessage({ type: "seller-reauth-complete", nonce }, location.origin);
  }
  window.setTimeout(() => window.close(), 350);
})();
