window.ocrServiceWorkerReady = ("serviceWorker" in navigator)
  ? navigator.serviceWorker.register("sw.js").then(function () {
      return navigator.serviceWorker.ready;
    }).then(function () {
      if (navigator.serviceWorker.controller) return;
      return new Promise(function (resolve) {
        navigator.serviceWorker.addEventListener("controllerchange", function () { resolve(); }, { once: true });
      });
    })
  : Promise.reject(new Error("呢個瀏覽器未能喺本機組合辨識資料。"));
