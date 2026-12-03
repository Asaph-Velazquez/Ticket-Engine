(() => {
  const gsap = window.gsap;
  if (!gsap) return;
  gsap.registerPlugin(window.ScrollTrigger);
  const media = gsap.matchMedia();
  media.add('(prefers-reduced-motion: no-preference)', () => {
    gsap.timeline({ defaults: { ease: 'power3.out' } })
      .from('.site-header', { y: -15, opacity: 0, duration: .6 })
      .from('.hero-topline', { opacity: 0, duration: .5 }, '-=.2')
      .from('.title-line', { y: 75, opacity: 0, duration: 1.1, stagger: .14 }, '-=.3')
      .from('.hero-bottom > *', { y: 25, opacity: 0, duration: .7, stagger: .12 }, '-=.55');
    gsap.to('.title-star', { rotation: 90, duration: 18, repeat: -1, ease: 'none' });
    gsap.to('.ticker-track', { xPercent: -50, duration: 28, repeat: -1, ease: 'none' });
    document.querySelectorAll('.section-heading, .how-section, .wallet-callout').forEach((el) => {
      gsap.from(el, { y: 40, opacity: 0, duration: .9, ease: 'power2.out', scrollTrigger: { trigger: el, start: 'top 92%', once: true } });
    });
    const seen = new WeakSet();
    const cards = new IntersectionObserver((entries) => entries.forEach(({ isIntersecting, target }) => {
      if (!isIntersecting) return;
      gsap.fromTo(target, { y: 35, opacity: 0 }, { y: 0, opacity: 1, duration: .8, ease: 'power2.out' }); cards.unobserve(target);
    }), { threshold: .08 });
    function observeCards() { document.querySelectorAll('.event-card').forEach((card) => { if (!seen.has(card)) { seen.add(card); cards.observe(card); } }); }
    observeCards(); const mutations = new MutationObserver(observeCards); mutations.observe(document.getElementById('event-grid'), { childList: true });
    document.addEventListener('visibilitychange', visibility);
    function visibility() { gsap.globalTimeline.paused(document.hidden); }
    return () => { cards.disconnect(); mutations.disconnect(); document.removeEventListener('visibilitychange', visibility); gsap.globalTimeline.paused(false); };
  });
})();
