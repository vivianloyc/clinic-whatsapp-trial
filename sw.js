/* Join the split Traditional Chinese OCR data in the browser.
   The original file is larger than GitHub's web upload limit, so it is stored in parts. */
self.addEventListener("install", function (event) {
  self.skipWaiting();
});
self.addEventListener("activate", function (event) {
  event.waitUntil(self.clients.claim());
});
self.addEventListener("fetch", function (event) {
  var url = new URL(event.request.url);
  if (event.request.method !== "GET") return;
  if (!url.pathname.endsWith("/tesseract/lang/chi_tra.traineddata.gz")) return;
  event.respondWith(joinParts(url));
});
function joinParts(url) {
  var base = url.pathname + ".part";
  return Promise.all([
    fetch(base + "0"),
    fetch(base + "1")
  ]).then(function (responses) {
    if (!responses[0].ok || !responses[1].ok) {
      return new Response("OCR data missing", { status: 404 });
    }
    return Promise.all(responses.map(function (r) { return r.arrayBuffer(); }));
  }).then(function (buffers) {
    if (buffers instanceof Response) return buffers;
    var total = buffers[0].byteLength + buffers[1].byteLength;
    var joined = new Uint8Array(total);
    joined.set(new Uint8Array(buffers[0]), 0);
    joined.set(new Uint8Array(buffers[1]), buffers[0].byteLength);
    return new Response(joined, {
      status: 200,
      headers: { "Content-Type": "application/gzip" }
    });
  });
}
