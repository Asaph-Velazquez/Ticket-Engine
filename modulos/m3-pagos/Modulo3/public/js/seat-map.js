document.addEventListener('DOMContentLoaded', () => {
  const grid = document.getElementById('seat-grid');
  const rows = new Map();
  grid.querySelectorAll('button.seat').forEach((seat) => {
    const match = /^([A-Z]+)-(\d+)$/.exec(seat.dataset.label || '');
    const row = match?.[1] || 'General';
    if (!rows.has(row)) rows.set(row, []);
    rows.get(row).push(seat);
  });
  for (const [label, seats] of rows) {
    const row = document.createElement('div'); row.className = 'map-row'; row.setAttribute('role', 'group'); row.setAttribute('aria-label', `Fila ${label}`);
    const name = document.createElement('span'); name.className = 'row-label'; name.textContent = label; name.setAttribute('aria-hidden', 'true');
    row.append(name, ...seats, name.cloneNode(true)); grid.append(row);
  }
  const statusText = { FREE: 'libre', LOCKED: 'apartado', SOLD: 'vendido' };
  function labelSeats() { grid.querySelectorAll('.seat').forEach((seat) => seat.setAttribute('aria-label', `Asiento ${seat.dataset.label}, ${seat.getAttribute('aria-pressed') === 'true' ? 'elegido' : statusText[seat.dataset.status] || 'no disponible'}, ${seat.dataset.priceLabel || 'precio por confirmar'}`)); }
  labelSeats(); new MutationObserver(labelSeats).observe(grid, { subtree: true, attributes: true, attributeFilter: ['data-status', 'aria-pressed'] });
  grid.addEventListener('keydown', (event) => {
    const seat = event.target.closest('button.seat'); if (!seat) return;
    const row = seat.closest('.map-row'); const allRows = [...grid.querySelectorAll('.map-row')]; const siblings = [...row.querySelectorAll('button.seat')]; const index = siblings.indexOf(seat);
    let next;
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') { const direction = event.key === 'ArrowRight' ? 1 : -1; for (let i = index + direction; i >= 0 && i < siblings.length; i += direction) if (!siblings[i].disabled) { next = siblings[i]; break; } }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') { const direction = event.key === 'ArrowDown' ? 1 : -1; for (let i = allRows.indexOf(row) + direction; i >= 0 && i < allRows.length; i += direction) { const candidates = [...allRows[i].querySelectorAll('button.seat')]; next = candidates[index]; if (next && !next.disabled) break; next = null; } }
    if (next) { event.preventDefault(); next.focus({ preventScroll: true }); next.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
  });
  const gsap = window.gsap;
  if (!gsap) return;
  gsap.matchMedia().add('(prefers-reduced-motion: no-preference)', () => {
    gsap.from('.checkout-intro, .stepper, .checkout-grid', { opacity: 0, y: 20, duration: .65, stagger: .1, clearProps: 'opacity,transform' });
    gsap.from(grid.querySelectorAll('.seat'), { opacity: 0, y: 10, duration: .4, stagger: { amount: .6 }, clearProps: 'opacity,transform' });
    const animate = (event) => { const seat = event.target.closest('button.seat'); if (seat && !seat.disabled) gsap.fromTo(seat, { scale: .86 }, { scale: 1, duration: .4, ease: 'back.out(3)', clearProps: 'transform' }); };
    grid.addEventListener('click', animate);
    const steps = document.querySelectorAll('.step'); const observers = [...steps].map((step) => { const observer = new MutationObserver(() => { if (!step.classList.contains('hidden')) gsap.fromTo(step, { opacity: 0, y: 14 }, { opacity: 1, y: 0, duration: .4, clearProps: 'opacity,transform' }); }); observer.observe(step, { attributes: true, attributeFilter: ['class'] }); return observer; });
    return () => { grid.removeEventListener('click', animate); observers.forEach((observer) => observer.disconnect()); };
  });
});
