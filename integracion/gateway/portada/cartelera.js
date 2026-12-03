(() => {
  const grid = document.getElementById('event-grid'), status = document.getElementById('catalog-status'), retry = document.getElementById('catalog-retry'), search = document.getElementById('event-search');
  let events = [];
  const text = (tag, value, css) => { const node = document.createElement(tag); node.textContent = value; if (css) node.className = css; return node; };
  const date = (event) => new Date(`${event.fecha}T12:00:00`).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' });
  function render() {
    grid.replaceChildren();
    const visible = events.filter((event) => event.nombre.toLocaleLowerCase('es').includes(search.value.trim().toLocaleLowerCase('es')));
    status.hidden = visible.length > 0; status.className = 'notice';
    status.textContent = events.length ? 'No encontramos eventos con ese nombre. Prueba otra búsqueda.' : 'Muy pronto anunciaremos nuevos eventos. Vuelve a consultar la cartelera.';
    for (const event of visible) {
      const card = text('article', '', 'event-card'); card.dataset.eventId = event.id;
      const art = text('div', '', 'event-art'); art.setAttribute('aria-hidden', 'true'); art.append(text('span', event.nombre.charAt(0), 'art-letter'));
      if (event.imagen_url) { try { const url = new URL(event.imagen_url); if (['https:', 'http:'].includes(url.protocol)) { const image = document.createElement('img'); image.alt = ''; image.src = url.href; image.loading = 'lazy'; image.referrerPolicy = 'no-referrer'; image.addEventListener('error', () => image.remove(), { once: true }); art.append(image); } } catch {} }
      art.append(text('span', date(event), 'date-badge'));
      const body = text('div', '', 'event-body'); body.append(text('p', `${event.hora_inicio} h · Auditorio`, 'event-meta'), text('h3', event.nombre), text('p', event.descripcion || 'Vive este evento en el auditorio. Elige tu lugar y prepárate para disfrutar.', 'event-description'));
      const bottom = text('div', '', 'event-bottom'), price = text('div', '', 'event-price'); price.append(text('small', 'Desde'), text('strong', new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN', maximumFractionDigits: 2 }).format((event.precio_desde || 0) / 100)));
      const buy = text('a', 'Elegir asientos ↗', 'button'); buy.href = `/checkout?event=${encodeURIComponent(event.id)}`;
      if (!event.disponibles) { buy.textContent = 'Sin lugares libres'; buy.classList.add('button-quiet'); }
      bottom.append(price, buy); body.append(bottom); card.append(art, body); grid.append(card);
    }
  }
  async function load() {
    status.hidden = false; status.className = 'notice'; status.textContent = 'Cargando próximos eventos…'; retry.hidden = true;
    try { const res = await fetch('/api/eventos', { headers: { Accept: 'application/json' }, cache: 'no-store' }); if (!res.ok) throw new Error(); events = await res.json(); if (!Array.isArray(events)) throw new Error(); events = events.filter((event) => event.estado === 'PUBLICADO'); render(); }
    catch { grid.replaceChildren(); status.hidden = false; status.className = 'notice error'; status.textContent = 'No pudimos cargar la cartelera. Intenta de nuevo en un momento.'; retry.hidden = false; }
  }
  search.addEventListener('input', render); retry.addEventListener('click', load); load();
})();
