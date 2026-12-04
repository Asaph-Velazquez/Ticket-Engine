(() => {
  'use strict';
  const paths = {
    lock: ['M6 10V7a6 6 0 0 1 12 0v3', 'M4 10h16v11H4Z', 'M12 14v3'],
    scan: ['M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5', 'M7 12h10'],
    people: ['M3 20v-2a6 6 0 0 1 12 0v2', 'M12 8a3 3 0 1 1-6 0 3 3 0 0 1 6 0', 'M16 5a3 3 0 0 1 0 6m3 9v-2a6 6 0 0 0-2-4'],
    list: ['M4 5h2m-2 7h2m-2 7h2', 'M10 5h10m-10 7h10m-10 7h7'],
    camera: ['M3 7h5l2-3h4l2 3h5v14H3Z', 'M16 13a4 4 0 1 1-8 0 4 4 0 0 1 8 0'],
    stop: ['M6 6h12v12H6Z'], arrow: ['M4 12h16m-6-6 6 6-6 6'],
    exit: ['M10 3H3v18h7', 'M9 12h12m-5-5 5 5-5 5'],
    refresh: ['M20 6v6h-6', 'M4 18v-6h6', 'M6 6a8 8 0 0 1 14 6M4 12a8 8 0 0 0 14 6'],
    check: ['M4 12 10 18 21 5'], shield: ['M12 2 3 6v6c0 5 9 10 9 10s9-5 9-10V6Z', 'm8 12 3 3 5-6'],
  };
  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', `m6-icon m6-icon-${name}`);
    for (const [index, d] of paths[name].entries()) {
      const path = document.createElementNS(svg.namespaceURI, 'path'); path.setAttribute('d', d);
      if (name === 'scan' && index === 1) path.setAttribute('class', 'scan-line');
      svg.append(path);
    }
    return svg;
  }
  for (const [selector, name] of [
    ['#opLoginBtn', 'lock'], ['#opSessionBox button', 'exit'], ['#opRetry', 'refresh'],
    ['[data-tab=lector]', 'scan'], ['[data-tab=aforo]', 'people'], ['[data-tab=registro]', 'list'],
    ['#cameraStart', 'camera'], ['#cameraStop', 'stop'], ['#cameraNext', 'arrow'], ['#cameraRefresh', 'refresh'],
    ['#cameraTitle', 'scan'], ['#opEnrollBtn', 'shield'], ['#opForgetBtn', 'exit'], ['#opForceBtn', 'arrow'],
  ]) document.querySelector(selector)?.prepend(icon(name));
  document.querySelector('#cameraPlaceholder > span')?.replaceWith(icon('scan'));
  document.querySelector('.result-kicker')?.prepend(icon('shield'));

  const preference = matchMedia('(prefers-reduced-motion: reduce)');
  const active = new Map(), pending = new Set();
  let frame = 0;
  const visible = (node) => node.isConnected && !node.closest('[hidden]') && node.getClientRects().length > 0;
  function animate(node, delay = 0) {
    if (preference.matches || !visible(node) || !node.animate) return;
    active.get(node)?.cancel();
    const animation = node.animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'translateY(0)' }],
      { duration: 250, delay, easing: 'cubic-bezier(.2,.75,.25,1)', fill: 'backwards' });
    active.set(node, animation);
    const clean = () => { if (active.get(node) === animation) active.delete(node); };
    animation.onfinish = clean; animation.oncancel = clean;
  }
  function queue(node) {
    if (preference.matches) return;
    pending.add(node);
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0; const nodes = [...pending].filter(visible); pending.clear();
      nodes.filter((node) => !nodes.some((parent) => parent !== node && parent.contains(node))).slice(0, 10)
        .forEach((node, index) => animate(node, Math.min(index, 4) * 30));
    });
  }
  const observer = new MutationObserver((changes) => {
    for (const { target, type } of changes) {
      if (type === 'attributes') {
        if (target.id === 'protectedPanel' && !target.hidden) {
          document.querySelectorAll('.status-banner, .tabs, .tab-panel:not([hidden]) > .card').forEach(queue);
        } else if (target.matches('.tab-panel, #lastScanBanner, #opLoginForm, #opSessionBox, #verifyResult')) queue(target);
      } else if (target.id === 'ledgerTableBody') [...target.children].slice(0, 8).forEach(queue);
      else if (target.id === 'opMsg') queue(target);
    }
    for (const [node, animation] of active) if (!visible(node)) animation.cancel();
  });
  observer.observe(document.body, { attributes: true, attributeFilter: ['hidden', 'class'], childList: true, subtree: true });
  preference.addEventListener('change', () => {
    if (!preference.matches) return;
    cancelAnimationFrame(frame); frame = 0; pending.clear();
    for (const animation of active.values()) animation.cancel(); active.clear();
  });
  document.querySelectorAll('.scanner-intro, #opBar').forEach((node, index) => animate(node, index * 60));
})();
