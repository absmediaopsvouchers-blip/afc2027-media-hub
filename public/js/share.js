/* Share page — renders the QR code and deep link. External (not inline) so the
   Content-Security-Policy in server.js can stay script-src 'self' with no
   'unsafe-inline' and no hash. Depends on /js/common.js (ICONS, API, esc). */
document.getElementById('brand-mark').innerHTML = ICONS.ticket;
document.getElementById('back-link').innerHTML = ICONS.back + '<span>Back to app</span>';
document.getElementById('print-btn').addEventListener('click', () => window.print());

(async function () {
  try {
    const [meta, share] = await Promise.all([
      API.get('/meta').catch(() => null),
      API.get('/share'),
    ]);
    if (meta && meta.event) {
      document.getElementById('brand-sub').textContent = meta.event;
      document.getElementById('title').textContent = 'Scan to open the ' + (meta.subtitle ? 'Media Hub' : 'app');
    }
    const box = document.getElementById('qr-box');
    box.innerHTML = share.qr
      ? '<img src="' + share.qr + '" alt="QR code to open the Media Hub client app">'
      : '<div class="muted center">QR unavailable</div>';
    document.getElementById('url').textContent = share.url;
  } catch (e) {
    document.getElementById('qr-box').innerHTML = '<div class="muted center" style="padding:20px">' + esc(e.message) + '</div>';
  }
})();
