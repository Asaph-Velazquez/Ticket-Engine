(() => {
  'use strict';
  const preference = matchMedia('(prefers-reduced-motion: reduce)');
  const main = document.querySelector('.admin-main');
  const pending = new Set();
  const active = new Map();
  let frame = 0;
  const visible = (node) => node.isConnected && !node.closest('[hidden], .hidden') && node.getClientRects().length > 0;

  function enter(node, delay = 0) {
    if (preference.matches || !visible(node) || typeof node.animate !== 'function') return;
    active.get(node)?.cancel();
    const animation = node.animate([
      { opacity: 0, transform: 'translateY(9px)' },
      { opacity: 1, transform: 'translateY(0)' },
    ], { duration: 260, delay, easing: 'cubic-bezier(.2,.75,.25,1)', fill: 'backwards' });
    active.set(node, animation);
    const cleanup = () => { if (active.get(node) === animation) active.delete(node); };
    animation.onfinish = cleanup;
    animation.oncancel = cleanup;
  }

  function queue(node) {
    if (preference.matches) return;
    pending.add(node);
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const nodes = [...pending].filter((node) => visible(node) &&
        (!node.matches('.admin-event, .zone-row, tbody > tr') || [...node.parentElement.children].indexOf(node) < 10));
      pending.clear();
      // A revealed panel animates as a whole; avoid moving its rows twice.
      nodes.filter((node) => !nodes.some((other) => other !== node && other.contains(node)))
        .forEach((node, index) => enter(node, Math.min(index, 5) * 25));
    });
  }

  const panels = '#admin-login, #event-editor, #admin-list, #m1-panel, #admin-empty, .tab, #toast, #confirm';
  const rows = '.admin-event, .zone-row, tbody > tr';
  const observer = new MutationObserver((changes) => {
    for (const change of changes) {
      const target = change.target;
      if (change.type === 'attributes') {
        if (target.matches(panels)) queue(target);
        if (target.id === 'admin-overview') target.querySelectorAll('.overview-item').forEach(queue);
      } else {
        if (target.closest('#admin-title')) queue(document.querySelector('.admin-intro > div'));
        // Limit row motion in long tables; data and controls remain immediately available.
        [...change.addedNodes].filter((node) => node.nodeType === Node.ELEMENT_NODE && node.matches(rows))
          .slice(0, 10).forEach(queue);
      }
    }
    for (const [node, animation] of active) if (!visible(node)) animation.cancel();
  });
  observer.observe(main, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class', 'open'] });
  preference.addEventListener('change', () => {
    if (!preference.matches) return;
    cancelAnimationFrame(frame); frame = 0; pending.clear();
    for (const animation of active.values()) animation.cancel();
    active.clear();
  });
  document.querySelectorAll('.admin-intro, #admin-login, .sidebar-link').forEach((node, index) => enter(node, index * 25));
})();
