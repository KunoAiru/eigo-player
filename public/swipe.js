// Card swiping shared by the word cards and シャドーイング: the card follows the finger, a swipe to the
// left slides it out and brings in the next card, a swipe to the right the previous one. Taps are left
// to the page (they flip the card); a click that ends a drag is swallowed.
const reduced = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/**
 * stage: the element that receives the touches. slide: the element moved sideways (a wrapper around the
 * card, so the card's own flip transform stays untouched). next/prev: change the card; return false
 * when there is nothing to move to, and the card springs back.
 */
export function cardSwipe(stage, slide, { next, prev }) {
  let start = null;          // {x, y, t, id, drag}
  let busy = false;          // sliding out / in
  let swallowClick = false;

  const place = (x, ms = 0) => {
    slide.style.transition = ms ? `transform ${ms}ms cubic-bezier(.2,.7,.3,1)` : 'none';
    slide.style.transform = x ? `translateX(${x}px) rotate(${x / 40}deg)` : '';
  };

  stage.addEventListener('pointerdown', (e) => {
    if (busy || !e.isPrimary || e.button > 0) return;
    start = { x: e.clientX, y: e.clientY, t: e.timeStamp, id: e.pointerId, drag: false };
    swallowClick = false;
  });

  stage.addEventListener('pointermove', (e) => {
    if (!start || e.pointerId !== start.id) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (!start.drag) {
      // Mostly-vertical moves are page scrolls (touch-action: pan-y hands those to the browser).
      if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy)) return;
      start.drag = true;
      // Captured only once dragging, so a plain tap still reaches the word under the finger.
      try { stage.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
    }
    place(dx);
  });

  const end = (e) => {
    if (!start || e.pointerId !== start.id) return;
    const s = start;
    start = null;
    if (!s.drag) return;
    swallowClick = true;
    const dx = e.clientX - s.x;
    const width = stage.clientWidth || window.innerWidth;
    const fast = Math.abs(dx) > 40 && e.timeStamp - s.t < 300;
    const far = Math.abs(dx) > Math.min(90, width * 0.25);
    const dir = dx < 0 ? -1 : 1;
    if (e.type !== 'pointerup' || !(far || fast)) { place(0, 200); return; }
    const move = dir < 0 ? next : prev;
    if (reduced()) { place(0); move(); return; }
    busy = true;
    place(dir * width * 1.15, 160);
    setTimeout(() => {
      if (move() === false) { place(0, 200); busy = false; return; }
      // The new card comes in from the opposite side.
      place(-dir * width * 0.6);
      void slide.offsetWidth;
      place(0, 200);
      setTimeout(() => { busy = false; }, 200);
    }, 160);
  };
  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);

  stage.addEventListener('click', (e) => {
    if (!swallowClick && !busy) return;
    swallowClick = false;
    e.stopImmediatePropagation();
    e.preventDefault();
  }, true);
}
