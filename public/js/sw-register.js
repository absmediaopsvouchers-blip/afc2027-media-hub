/* Service-worker registration, shared by index.html and admin.html. External
   (not inline) so the Content-Security-Policy in server.js can stay
   script-src 'self' with no 'unsafe-inline' and no hash. */
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}
