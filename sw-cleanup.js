/* Remove the service worker registered by the previous (Tesseract) version of this page.
   That worker only joined tesseract/lang/chi_tra.traineddata.gz parts, which this version
   never requests, but unregistering it keeps returning visitors on plain network loads. */
(function () {
  if (!("serviceWorker" in navigator) || !navigator.serviceWorker.getRegistrations) return;
  var scopeDir = new URL("./", location.href).pathname;
  navigator.serviceWorker.getRegistrations().then(function (regs) {
    regs.forEach(function (reg) {
      var sw = reg.active || reg.waiting || reg.installing;
      var scriptPath = sw ? new URL(sw.scriptURL).pathname : "";
      var regPath = new URL(reg.scope).pathname;
      if (regPath === scopeDir && /(^|\/)sw\.js$/.test(scriptPath)) {
        reg.unregister();
      }
    });
  }).catch(function () {});
})();
