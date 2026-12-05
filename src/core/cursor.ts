/**
 * A visible cursor for headed runs.
 *
 * Playwright sends its input straight to the page and never moves the real
 * mouse, so in a headed window nothing shows where a click lands. This draws a
 * dot that follows the page's mouse events, with a ring that pulses on each
 * click. (Playwright's own `screencast.showActions` was tried first: it only
 * draws into screencast recordings, and leaves a live window empty.)
 *
 * It is a STRING, not a function: a function passed to `addInitScript` is
 * serialized after tsx has rewritten it with a `__name()` helper that does not
 * exist in the page (see adapters/recorder/injected.ts).
 *
 * It touches the page as little as it can, because the page is what is being
 * tested: one closed shadow root on an `aria-hidden` element on the document
 * element (outside `<body>`, so the aria snapshot a step signature is built
 * from does not see it), `pointer-events: none`, and styles set through the
 * CSSOM so a strict Content-Security-Policy cannot block them. It sits in the
 * top layer, so a modal `<dialog>` does not cover it.
 */

export const CURSOR_SCRIPT = `(() => {
  if (window.__understudyCursor) return;
  window.__understudyCursor = true;
  const SIZE = 18;
  let host, dot;

  const make = () => {
    if (host && host.isConnected) return true;
    const root = document.documentElement;
    if (!root) return false;
    host = document.createElement('understudy-cursor');
    host.setAttribute('aria-hidden', 'true');
    host.setAttribute('popover', 'manual');
    Object.assign(host.style, {
      position: 'fixed', inset: '0', width: '100%', height: '100%', margin: '0', padding: '0',
      border: 'none', background: 'transparent', overflow: 'visible', pointerEvents: 'none',
    });
    const shadow = host.attachShadow({ mode: 'closed' });
    dot = document.createElement('div');
    Object.assign(dot.style, {
      position: 'fixed', left: '0', top: '0', width: SIZE + 'px', height: SIZE + 'px',
      marginLeft: -SIZE / 2 + 'px', marginTop: -SIZE / 2 + 'px', borderRadius: '50%',
      background: 'rgba(235, 64, 52, 0.85)', border: '2px solid #fff', boxSizing: 'border-box',
      boxShadow: '0 0 0 1px rgba(0, 0, 0, 0.45)', pointerEvents: 'none', display: 'none',
    });
    shadow.appendChild(dot);
    root.appendChild(host);
    try { host.showPopover(); } catch (e) { /* no top layer: the fixed position still shows it */ }
    return true;
  };

  const move = (x, y) => {
    if (!make()) return;
    dot.style.display = 'block';
    dot.style.transform = 'translate(' + x + 'px, ' + y + 'px)';
  };

  const ring = (x, y) => {
    if (!make()) return;
    const r = document.createElement('div');
    Object.assign(r.style, {
      position: 'fixed', left: x - 20 + 'px', top: y - 20 + 'px', width: '40px', height: '40px',
      borderRadius: '50%', border: '3px solid rgba(235, 64, 52, 0.9)', boxSizing: 'border-box', pointerEvents: 'none',
    });
    dot.parentNode.appendChild(r);
    const done = () => r.remove();
    try {
      r.animate([{ transform: 'scale(0.3)', opacity: 1 }, { transform: 'scale(1.4)', opacity: 0 }], { duration: 450, easing: 'ease-out' }).onfinish = done;
    } catch (e) { setTimeout(done, 450); }
  };

  const opts = { capture: true, passive: true };
  window.addEventListener('mousemove', (e) => move(e.clientX, e.clientY), opts);
  window.addEventListener('mousedown', (e) => { move(e.clientX, e.clientY); ring(e.clientX, e.clientY); }, opts);
})();`;
