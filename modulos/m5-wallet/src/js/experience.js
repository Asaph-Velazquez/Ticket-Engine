(() => {
  const views = [...document.querySelectorAll('#view-login, #view-list, #view-detail')];
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let current;
  function changed() {
    const next = views.find((view) => view.style.display !== 'none');
    if (!next || current === next) return;
    current = next; document.body.dataset.walletView = next.id;
    // El QR debe conservar contraste completo desde el primer fotograma: solo animamos su cabecera.
    if (window.gsap && !reduced.matches) {
      const target = next.id === 'view-detail' ? next.querySelector('.ticket-head') : next;
      window.gsap.fromTo(target, { opacity: 0, y: 16 }, { opacity: 1, y: 0, duration: .45, clearProps: 'opacity,transform' });
    }
  }
  const observer = new MutationObserver(changed); views.forEach((view) => observer.observe(view, { attributes: true, attributeFilter: ['style'] })); changed();
  const seen = new WeakSet();
  const cards = new MutationObserver(() => document.querySelectorAll('.ticket-item').forEach((card, i) => { if (seen.has(card)) return; seen.add(card); if (window.gsap && !reduced.matches) window.gsap.from(card, { y: 20, opacity: 0, duration: .5, delay: Math.min(i * .06, .3), clearProps: 'opacity,transform' }); }));
  for (const id of ['ticket-list', 'ticket-list-used']) cards.observe(document.getElementById(id), { childList: true });
  if (window.gsap) window.gsap.matchMedia().add('(prefers-reduced-motion: no-preference)', () => { window.gsap.from('.wallet-nav, .wallet-intro', { y: 18, opacity: 0, duration: .7, stagger: .1, clearProps: 'opacity,transform' }); window.gsap.from('.app-container', { y: 18, duration: .7, clearProps: 'transform' }); });
})();
