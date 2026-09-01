/* Hide the fixed bottom nav while the on-screen keyboard is open. iOS floats
   a position:fixed bottom bar up over the form when the keyboard appears;
   hiding it (native tab-bar behaviour) avoids that. Two signals:
     • focusin/out on form fields — immediate, and covers iOS <select> pickers
     • visualViewport resize — authoritative keyboard-open detection

   Kept in its own file (not inline in index.html) so the Content-Security-Policy
   in server.js can stay script-src 'self' with no 'unsafe-inline' and no hash. */
(function () {
  var body = document.body;
  var isField = function (el) { return el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName); };
  var vv = window.visualViewport;
  var vvOpen = function () { return vv ? (window.innerHeight - vv.height > 120) : false; };
  var open = false;

  // After the keyboard closes, iOS can leave the re-shown fixed bottom nav
  // painted at a stale position until the next scroll. Force a reflow + a 1px
  // scroll nudge so it snaps back to the viewport bottom immediately, without
  // the user having to drag the page.
  function snapNav() {
    var nav = document.querySelector('.bottomnav');
    if (nav) { nav.style.transform = 'translateZ(0)'; void nav.offsetHeight; nav.style.transform = ''; }
    var y = window.pageYOffset || 0;
    window.scrollTo(0, y + 1);
    window.scrollTo(0, y);
  }

  function set(next) {
    next = !!next;
    if (next === open) return;   // only act on real open/close transitions
    open = next;
    body.classList.toggle('keyboard-open', open);
    if (!open) {
      // Snap the nav across the keyboard's close animation (~250ms) so it
      // never sticks mid-screen waiting for a scroll.
      requestAnimationFrame(snapNav);
      setTimeout(snapNav, 120);
      setTimeout(snapNav, 350);
    }
  }

  document.addEventListener('focusin', function (e) { if (isField(e.target)) set(true); });
  document.addEventListener('focusout', function () {
    // Defer so moving focus between fields doesn't flicker the nav.
    setTimeout(function () { set(vvOpen() || isField(document.activeElement)); }, 100);
  });
  if (vv) {
    var onVV = function () { set(vvOpen() || isField(document.activeElement)); };
    vv.addEventListener('resize', onVV);
    vv.addEventListener('scroll', onVV);
  }
})();
