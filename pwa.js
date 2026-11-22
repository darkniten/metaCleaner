"use strict";

// File previews still work; installation/offline support needs a secure origin.
if (window.isSecureContext && /^https?:$/.test(location.protocol) && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js", { scope: "./", updateViaCache: "none" })
      .catch(error => console.warn("Meta: offline support is unavailable", error));
  });
}
