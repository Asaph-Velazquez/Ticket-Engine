(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let accessToken = null, refreshToken = null, editing = null, events = [], busy = false, dirty = false;
  let adminProfile = null, section = 'events', panelLoading = null, sessionVersion = 0, navigationVersion = 0, renewal = null;
  const sections = {
    events: ['eventos', 'Eventos', 'PROGRAMACIÓN DEL AUDITORIO', 'De un primer borrador a una sala llena. Toda la programación en un lugar.'],
    users: ['usuarios', 'Usuarios', 'CUENTAS Y PERMISOS', 'Crea cuentas, asigna roles y controla quién puede acceder al sistema.'],
    devices: ['escaneres', 'Escáneres', 'CONTROL DE ACCESO', 'Gestiona los dispositivos que validan boletos en las puertas del auditorio.'],
    enroll: ['agregar-escaner', 'Agregar escáner', 'CONTROL DE ACCESO', 'Conecta un nuevo dispositivo mediante un código de un solo uso.'],
    certs: ['certificados', 'Certificados', 'SEGURIDAD DEL SISTEMA', 'Consulta la vigencia de las firmas de boletos, servicios y escáneres.'],
    audit: ['actividad', 'Actividad', 'TRAZABILIDAD', 'Consulta los accesos y los cambios de seguridad de todo el sistema.'],
  };
  const notice = (message, error = false) => { $('admin-status').textContent = message; $('admin-status').className = `notice${error ? ' error' : ''}`; if (error && $('admin-status').getBoundingClientRect().top < 0) $('admin-status').scrollIntoView({ block: 'start' }); };
  const node = (tag, text, css) => { const el = document.createElement(tag); el.textContent = text; if (css) el.className = css; return el; };
  function errorText(data) {
    const detail = data?.detail;
    if (typeof detail === 'string') return detail;
    if (Array.isArray(detail)) return detail.map((item) => `${item.loc?.slice(1).join(' · ') || 'Datos'}: ${item.msg}`).join('. ');
    return data?.title || data?.message || 'No se pudo completar la operación. Revisa los datos e intenta de nuevo.';
  }
  async function api(path, { method = 'GET', body } = {}, retry = true) {
    const version = sessionVersion;
    const res = await fetch(path, { method, headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), cache: 'no-store' });
    const data = res.status === 204 ? null : await res.json().catch(() => null);
    if (version !== sessionVersion) throw new Error('La sesión terminó. Vuelve a iniciar sesión.');
    if (res.status === 401 && accessToken && refreshToken && retry) {
      if (!renewal) renewal = (async () => {
        const renewed = await fetch('/auth/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: refreshToken }) });
        if (!renewed.ok) return false;
        const pair = await renewed.json();
        if (version !== sessionVersion) return false;
        accessToken = pair.access_token; refreshToken = pair.refresh_token; return true;
      })().finally(() => { renewal = null; });
      if (await renewal) return api(path, { method, body }, false);
    }
    if (!res.ok) { if (res.status === 401 && accessToken) { clearSession(); notice('Tu sesión terminó. Vuelve a iniciar sesión.', true); } throw new Error(errorText(data)); }
    return data;
  }
  function clearSession() {
    sessionVersion++; navigationVersion++; adminProfile = null;
    window.M1AdminPanel?.stop(); $('m1-panel').hidden = true;
    accessToken = null; refreshToken = null; editing = null; events = []; dirty = false;
    $('admin-overview').hidden = true; $('admin-user').hidden = true;
    $('admin-login').hidden = false; $('admin-list').hidden = true; $('event-editor').hidden = true; $('new-event').hidden = true; $('admin-logout').hidden = true; $('admin-events').replaceChildren(); $('admin-password').value = '';
  }
  $('admin-login-form').addEventListener('submit', async (event) => {
    event.preventDefault(); $('admin-login-submit').disabled = true; notice('Comprobando tu acceso…');
    try {
      const pair = await api('/auth/login', { method: 'POST', body: { email: $('admin-email').value.trim(), password: $('admin-password').value } });
      accessToken = pair.access_token; refreshToken = pair.refresh_token;
      const me = await api('/auth/me');
      if (me.role !== 'admin') { await api('/auth/logout', { method: 'POST', body: { refresh_token: refreshToken } }).catch(() => {}); clearSession(); throw new Error('Esta sección requiere una cuenta con rol de administrador.'); }
      adminProfile = me;
      $('admin-password').value = ''; $('admin-login').hidden = true; $('new-event').hidden = false; $('admin-logout').hidden = false; $('admin-list').hidden = false;
      $('admin-overview').hidden = false; $('admin-user').textContent = me.email; $('admin-user').hidden = false;
      await loadEvents(); notice('Sesión iniciada. Los eventos publicados aparecen en la cartelera.');
      await navigate(sectionFromHash(), false);
    } catch (error) { notice(error.message || 'No se pudo iniciar sesión.', true); }
    finally { $('admin-login-submit').disabled = false; }
  });
  $('admin-logout').addEventListener('click', async () => { if (!mayDiscard()) return; try { if (refreshToken) await api('/auth/logout', { method: 'POST', body: { refresh_token: refreshToken } }); } catch { /* Se elimina siempre la sesión local. */ } finally { clearSession(); notice('Sesión cerrada.'); } });
  function sectionFromHash() { return Object.keys(sections).find((key) => sections[key][0] === location.hash.slice(1)) || 'events'; }
  function setSection(next) {
    section = next;
    const [hash, title, eyebrow, description] = sections[next];
    history.replaceState(null, '', `#${hash}`);
    $('admin-section-name').textContent = title; $('admin-title').textContent = title;
    $('admin-eyebrow').textContent = eyebrow; $('admin-description').textContent = description;
    document.title = `${title} · Administración · Auditorio`;
    document.querySelectorAll('[data-section]').forEach((link) => {
      const current = link.dataset.section === (next === 'enroll' ? 'devices' : next);
      link.classList.toggle('current', current);
      if (current) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
    });
  }
  window.M1AdminIntegration = {
    async request(path, { query, ...options } = {}) {
      if (!adminProfile) throw new Error('Inicia sesión para continuar.');
      const url = new URL(`/m1${path}`, location.origin);
      if (query) for (const [key, value] of Object.entries(query)) if (value !== '' && value != null) url.searchParams.set(key, value);
      return api(url.pathname + url.search, options);
    },
    logout() { $('admin-logout').click(); },
    onSectionChange(next) { setSection(next); },
  };
  async function loadM1Panel() {
    if (window.M1AdminPanel) return;
    if (panelLoading) return panelLoading;
    panelLoading = (async () => {
      const response = await fetch('/m1/ui/', { cache: 'no-store' });
      if (!response.ok) throw new Error('No se pudo abrir el panel de seguridad. Intenta de nuevo.');
      const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
      const fragment = document.createDocumentFragment();
      for (const selector of ['svg.sprite', '#app-view', '#confirm', '#toast']) {
        const element = doc.querySelector(selector);
        if (!element) throw new Error('El panel de seguridad no está disponible. Intenta de nuevo.');
        fragment.append(document.importNode(element, true));
      }
      fragment.querySelectorAll('a[href^="/pki/"]').forEach((link) => link.setAttribute('href', `/m1${link.getAttribute('href')}`));
      fragment.querySelector('.tabs').removeAttribute('role');
      fragment.querySelector('.tabs').setAttribute('aria-label', 'Cuentas y seguridad');
      $('m1-panel').replaceChildren(fragment);
      await new Promise((resolve, reject) => {
        const script = document.createElement('script'); script.src = '/m1/ui/app.js';
        script.onload = resolve; script.onerror = () => { script.remove(); reject(new Error('No se pudo cargar el panel de seguridad. Intenta de nuevo.')); };
        document.head.append(script);
      });
      if (!window.M1AdminPanel) throw new Error('El panel de seguridad requiere una actualización. Recarga la página.');
    })().finally(() => { panelLoading = null; });
    return panelLoading;
  }
  async function navigate(next, guard = true) {
    if (!Object.hasOwn(sections, next)) return;
    if (guard && !mayDiscard()) { setSection(section); return; }
    if (busy) { notice('Espera a que termine la operación actual.', true); return; }
    dirty = false; $('event-editor').hidden = true;
    const version = ++navigationVersion;
    setSection(next);
    const isEvents = next === 'events';
    for (const id of ['admin-overview', 'admin-list', 'new-event']) $(id).hidden = !adminProfile || !isEvents;
    $('m1-panel').hidden = true;
    if (!adminProfile) { notice('Inicia sesión con tu cuenta de administrador.'); return; }
    if (isEvents) { notice('Los eventos publicados aparecen en la cartelera.'); return; }
    notice('Cargando cuentas y seguridad…');
    try {
      await loadM1Panel();
      if (version !== navigationVersion || !adminProfile) return;
      window.M1AdminPanel.start(adminProfile); $('m1-panel').hidden = false;
      await window.M1AdminPanel.activate(next);
      if (version === navigationVersion && adminProfile) notice('Sesión de administración compartida · Cuentas y seguridad.');
    } catch (error) { if (version === navigationVersion) notice(error.message, true); }
  }
  document.querySelectorAll('[data-section]').forEach((link) => link.addEventListener('click', (event) => { event.preventDefault(); navigate(link.dataset.section); }));
  window.addEventListener('hashchange', () => navigate(sectionFromHash()));
  setSection(sectionFromHash());
  async function loadEvents() {
    const loaded = await api('/api/eventos?todos=1');
    if (!Array.isArray(loaded)) throw new Error('No se pudo leer la programación. Intenta actualizar de nuevo.');
    events = loaded;
    for (const [id, state] of [['count-published', 'PUBLICADO'], ['count-drafts', 'BORRADOR'], ['count-canceled', 'CANCELADO']]) $(id).textContent = events.filter((event) => event.estado === state).length;
    $('count-total').textContent = events.length;
    $('updated-at').textContent = `Actualizado ${new Date().toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })}`;
    renderEvents();
  }
  function renderEvents() {
    const state = $('admin-state').value, query = $('admin-search').value.trim().toLocaleLowerCase('es'), sort = $('admin-sort').value;
    const filtered = events.filter((event) => (state === 'TODOS' || event.estado === state) && event.nombre.toLocaleLowerCase('es').includes(query));
    filtered.sort((a, b) => {
      if (sort === 'nombre') return a.nombre.localeCompare(b.nombre, 'es');
      if (sort === 'disponibles') return a.disponibles - b.disponibles || a.nombre.localeCompare(b.nombre, 'es');
      return Number(a.estado === 'CANCELADO') - Number(b.estado === 'CANCELADO') || `${a.fecha} ${a.hora_inicio}`.localeCompare(`${b.fecha} ${b.hora_inicio}`) || a.nombre.localeCompare(b.nombre, 'es');
    });
    $('admin-events').replaceChildren(); $('admin-empty').hidden = filtered.length > 0;
    $('admin-empty').textContent = events.length ? 'No hay eventos que coincidan. Cambia la búsqueda o limpia los filtros.' : 'Todavía no hay eventos. Crea el primero para preparar tu cartelera.';
    $('admin-results').textContent = `${filtered.length} de ${events.length} eventos`;
    $('clear-filters').hidden = state === 'TODOS' && !query && sort === 'fecha';
    document.querySelectorAll('.overview-item').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.state === state)));
    for (const event of filtered) {
      const card = node('article', '', 'admin-event'); card.dataset.eventId = event.id;
      const info = node('div', '', 'event-info'); info.append(node('span', event.estado, `badge ${event.estado}`), node('h3', event.nombre));
      const schedule = node('div', '', 'event-schedule'); schedule.append(node('strong', new Date(`${event.fecha}T12:00:00`).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' })), node('span', `${event.hora_inicio}–${event.hora_fin} h`));
      const capacity = node('div', '', 'event-capacity'); capacity.append(node('strong', `${event.disponibles} / ${event.capacidad}`), node('span', 'Lugares libres / aforo'));
      const actions = node('div', '', 'actions');
      const button = (label, action, css = 'button button-small button-quiet') => { const b = node('button', label, css); b.type = 'button'; b.addEventListener('click', action); actions.append(b); };
      if (event.estado !== 'CANCELADO') {
        button('Editar', () => editEvent(event));
        if (event.estado === 'BORRADOR') button('Publicar', () => changeState(event, 'publicar'), 'button button-small');
        button('Cancelar evento', () => changeState(event, 'cancelar'), 'button button-small button-danger');
      } else {
        actions.append(node('span', 'Sin acciones disponibles', 'inactive-label'));
      }
      card.append(info, schedule, capacity, actions); $('admin-events').append(card);
    }
  }
  $('admin-search').addEventListener('input', renderEvents);
  $('admin-state').addEventListener('change', renderEvents);
  $('admin-sort').addEventListener('change', renderEvents);
  document.querySelectorAll('.overview-item').forEach((button) => button.addEventListener('click', () => { $('admin-state').value = button.dataset.state; renderEvents(); }));
  $('clear-filters').addEventListener('click', () => { $('admin-state').value = 'TODOS'; $('admin-search').value = ''; $('admin-sort').value = 'fecha'; renderEvents(); });
  $('refresh-events').addEventListener('click', async () => { if (busy) return; $('refresh-events').disabled = true; try { await loadEvents(); notice('Programación actualizada.'); } catch { notice('No se pudo actualizar. Se conserva la última programación cargada.', true); } finally { $('refresh-events').disabled = false; } });
  function mayDiscard() { return !dirty || confirm('Tienes cambios sin guardar. ¿Quieres descartarlos y continuar?'); }
  $('event-form').addEventListener('input', () => { dirty = true; previewCapacity(); });
  window.addEventListener('beforeunload', (event) => { if (dirty) { event.preventDefault(); event.returnValue = ''; } });
  function previewCapacity() {
    let total = 0;
    for (const row of $('zones').children) { const rows = row.querySelector('[data-field="filas"]').value.split(',').map((value) => value.trim()).filter(Boolean); const count = Number(row.querySelector('[data-field="asientos"]').value); if (Number.isInteger(count) && count > 0) total += rows.length * count; }
    $('capacity-preview').textContent = `${$('zones').children.length} zona(s) · ${total.toLocaleString('es-MX')} lugares por generar · máximo 5,000`;
    $('capacity-preview').classList.toggle('invalid', total > 5000);
  }
  function addZone() {
    if ($('zones').children.length >= 20) { notice('Puedes crear hasta 20 zonas por evento.', true); return; }
    const usedRows = new Set([...$('zones').querySelectorAll('[data-field="filas"]')].flatMap((input) => input.value.toUpperCase().split(',').map((row) => row.trim())));
    const availableRows = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ', ...'ABCDEFGHIJKLMN'].map((row, index) => index < 26 ? row : `A${row}`).filter((row) => !usedRows.has(row)).slice(0, 2).join(', ');
    const names = new Set([...$('zones').querySelectorAll('[data-field="nombre"]')].map((input) => input.value));
    let number = 2; while (names.has(`Zona ${number}`)) number++;
    const row = node('div', '', 'zone-row');
    const fields = [['nombre', 'Nombre de zona', 'text', names.size ? `Zona ${number}` : 'General'], ['precio', 'Precio (MXN)', 'number', '250'], ['color', 'Color', 'color', '#2b54d9'], ['filas', 'Filas (A, B, C)', 'text', availableRows], ['asientos', 'Lugares por fila', 'number', '10']];
    for (const [name, label, type, value] of fields) {
      const field = node('label', label, 'field'); const input = document.createElement('input'); input.dataset.field = name; input.type = type; input.value = value; input.required = true;
      if (type === 'number') { input.min = name === 'precio' ? '0.01' : '1'; input.max = name === 'precio' ? '100000' : '100'; input.step = name === 'precio' ? '.01' : '1'; }
      if (name === 'nombre') input.maxLength = 60;
      field.append(input); row.append(field);
    }
    const remove = node('button', 'Quitar', 'remove-zone'); remove.type = 'button'; remove.addEventListener('click', () => { if ($('zones').children.length > 1) { row.remove(); dirty = true; previewCapacity(); } else notice('El evento necesita al menos una zona.', true); }); row.append(remove); $('zones').append(row); previewCapacity();
  }
  function showEditor() { $('event-editor').hidden = false; $('event-editor').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' }); $('event-name').focus({ preventScroll: true }); }
  function newEvent() { if (!mayDiscard()) return; editing = null; dirty = false; $('event-form').reset(); $('zones').replaceChildren(); addZone(); $('editor-title').textContent = 'Crear evento'; $('save-event').textContent = 'Guardar borrador'; $('zone-editor').hidden = false; $('edit-note').hidden = true; showEditor(); }
  function editEvent(event) { if (!mayDiscard()) return; editing = event; dirty = false; for (const [field, id] of Object.entries({ nombre: 'event-name', descripcion: 'event-description', fecha: 'event-date', hora_inicio: 'event-start', hora_fin: 'event-end', imagen_url: 'event-image' })) $(id).value = event[field] || ''; $('zones').querySelectorAll('input').forEach((input) => { input.disabled = true; }); $('editor-title').textContent = 'Editar evento'; $('save-event').textContent = 'Guardar cambios'; $('zone-editor').hidden = true; $('edit-note').hidden = false; showEditor(); }
  $('new-event').addEventListener('click', newEvent); $('add-zone').addEventListener('click', () => { addZone(); dirty = true; }); $('close-editor').addEventListener('click', () => { if (mayDiscard()) { dirty = false; $('event-editor').hidden = true; } });
  $('event-form').addEventListener('submit', async (event) => {
    event.preventDefault(); if (busy) return;
    if ($('event-end').value <= $('event-start').value) { notice('La hora de término debe ser posterior a la de inicio.', true); return; }
    const body = Object.fromEntries(new FormData(event.target)); body.imagen_url = body.imagen_url || null;
    if (!editing) body.zonas = [...$('zones').children].map((row) => { const value = (name) => row.querySelector(`[data-field="${name}"]`).value; return { nombre: value('nombre'), precio_centavos: Math.round(Number(value('precio')) * 100), color: value('color'), filas: value('filas').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean), asientos_por_fila: Number(value('asientos')) }; });
    if (!editing) {
      const rows = body.zonas.flatMap((zone) => zone.filas), names = body.zonas.map((zone) => zone.nombre.trim().toLocaleLowerCase('es'));
      if (new Set(rows).size !== rows.length || new Set(names).size !== names.length) { notice('Cada zona y cada fila debe tener un nombre único. Revisa las zonas antes de guardar.', true); return; }
      if (body.zonas.some((zone) => !zone.filas.length || zone.filas.length > 40 || zone.filas.some((row) => !/^[A-Z]{1,2}$/.test(row))) || body.zonas.reduce((sum, zone) => sum + zone.filas.length * zone.asientos_por_fila, 0) > 5000) { notice('Revisa las filas (A a ZZ, hasta 40 por zona) y el límite de 5,000 lugares por evento.', true); return; }
    }
    // La fecha firmada en boletos vendidos se conserva si el administrador no la cambió.
    if (editing) for (const key of ['fecha', 'hora_inicio', 'hora_fin']) if (body[key] === editing[key]) delete body[key];
    busy = true; $('save-event').disabled = true;
    try { const id = editing?.id; await api(id ? `/api/eventos/${id}` : '/api/eventos', { method: id ? 'PUT' : 'POST', body }); dirty = false; $('event-editor').hidden = true; await loadEvents(); notice(id ? 'Los cambios del evento se guardaron.' : 'Borrador creado. Publícalo cuando quieras mostrarlo en la cartelera.'); }
    catch (error) { notice(error.message || 'No se pudo guardar el evento.', true); }
    finally { busy = false; $('save-event').disabled = false; }
  });
  async function changeState(event, action) {
    if (busy) return;
    if (action === 'cancelar' && !confirm(`¿Cancelar «${event.nombre}»? Se retirará de la cartelera y se liberarán sus reservas. Los boletos vendidos requieren gestionar su reembolso por separado.`)) return;
    busy = true;
    try { await api(`/api/eventos/${event.id}/${action}`, { method: 'POST' }); if (action === 'cancelar' && editing?.id === event.id) { dirty = false; $('event-editor').hidden = true; editing = null; } await loadEvents(); notice(action === 'publicar' ? 'Evento publicado. Ya se puede elegir en la cartelera.' : 'Evento cancelado y retirado de la cartelera.'); }
    catch (error) { notice(error.message || 'No se pudo cambiar el estado del evento.', true); }
    finally { busy = false; }
  }
})();
