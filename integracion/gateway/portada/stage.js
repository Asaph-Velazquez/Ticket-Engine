import * as THREE from './vendor/three.module.js';

const host = document.getElementById('stage');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const lightTheme = matchMedia('(prefers-color-scheme: light)');
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ alpha: true, antialias: devicePixelRatio < 2, powerPreference: 'low-power' });
} catch { /* La figura CSS conserva la composición cuando WebGL no está disponible. */ }
if (renderer) {
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
  host.prepend(renderer.domElement); host.classList.add('has-webgl');
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1, .1, 50); camera.position.z = 6.2;
  // Entorno de estudio generado localmente: reflejos sin imágenes ni peticiones externas.
  const environment = document.createElement('canvas'); environment.width = 512; environment.height = 256;
  const ctx = environment.getContext('2d'); const gradient = ctx.createLinearGradient(0, 0, 512, 0);
  [[0,'#151b10'],[.18,'#eff9d0'],[.27,'#ffffff'],[.38,'#39432b'],[.58,'#1a2112'],[.72,'#dbff73'],[.82,'#ffffff'],[1,'#202419']].forEach(([at, color]) => gradient.addColorStop(at, color));
  ctx.fillStyle = gradient; ctx.fillRect(0, 0, 512, 256);
  const texture = new THREE.CanvasTexture(environment); texture.mapping = THREE.EquirectangularReflectionMapping; scene.environment = texture;
  const group = new THREE.Group(); scene.add(group);
  const geometry = new THREE.TorusKnotGeometry(1.02, .27, 150, 24, 2, 3);
  const material = new THREE.MeshStandardMaterial({ color: 0xd9e4b8, metalness: .95, roughness: .16, envMapIntensity: 1.6 });
  const knot = new THREE.Mesh(geometry, material); group.add(knot);
  const ringGeometry = new THREE.TorusGeometry(1.8, .009, 8, 120);
  const ringMaterial = new THREE.MeshBasicMaterial({ color: 0xa4b676, transparent: true, opacity: .4 });
  const ring = new THREE.Mesh(ringGeometry, ringMaterial); ring.rotation.x = 1.15; ring.rotation.y = .3; group.add(ring);
  function applyTheme() {
    material.color.setHex(lightTheme.matches ? 0x78914e : 0xd9e4b8);
    material.envMapIntensity = lightTheme.matches ? 1.2 : 1.6;
    ringMaterial.color.setHex(lightTheme.matches ? 0x567231 : 0xa4b676);
    ringMaterial.opacity = lightTheme.matches ? .65 : .4;
    renderer.render(scene, camera);
  }
  applyTheme(); lightTheme.addEventListener('change', applyTheme);
  group.rotation.set(.3, -.45, -.35);
  scene.add(new THREE.AmbientLight(0xffffff, 1));
  const light = new THREE.DirectionalLight(0xf6ffdd, 3); light.position.set(3, 4, 5); scene.add(light);
  let visible = true, pointer = { x: 0, y: 0 }, frame = null, lastTime = 0;
  function resize() { const { width, height } = host.getBoundingClientRect(); if (!width || !height) return; renderer.setSize(width, height); camera.aspect = width / height; camera.updateProjectionMatrix(); renderer.render(scene, camera); }
  const size = new ResizeObserver(resize); size.observe(host);
  function draw(time = 0) {
    frame = null;
    if (!visible || document.hidden || reduced.matches) return;
    if (time - lastTime > 32) {
      lastTime = time; knot.rotation.y = time * .00014; knot.rotation.x = Math.sin(time * .0002) * .2;
      group.rotation.y += (pointer.x * .3 - .45 - group.rotation.y) * .035;
      group.rotation.x += (pointer.y * .2 + .3 - group.rotation.x) * .035;
      renderer.render(scene, camera);
    }
    frame = requestAnimationFrame(draw);
  }
  function resume() { if (frame !== null) cancelAnimationFrame(frame); frame = null; if (!reduced.matches && !document.hidden && visible) frame = requestAnimationFrame(draw); else renderer.render(scene, camera); }
  const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; resume(); }); observer.observe(host);
  function move(event) { const rect = host.getBoundingClientRect(); pointer.x = Math.max(-1, Math.min(1, (event.clientX - rect.left) / rect.width * 2 - 1)); pointer.y = Math.max(-1, Math.min(1, (event.clientY - rect.top) / rect.height * 2 - 1)); }
  window.addEventListener('pointermove', move, { passive: true }); document.addEventListener('visibilitychange', resume); reduced.addEventListener('change', resume);
  renderer.domElement.addEventListener('webglcontextlost', (event) => { event.preventDefault(); if (frame !== null) cancelAnimationFrame(frame); host.classList.remove('has-webgl'); renderer.domElement.hidden = true; });
  window.addEventListener('pagehide', (event) => { if (event.persisted) return; if (frame !== null) cancelAnimationFrame(frame); observer.disconnect(); size.disconnect(); window.removeEventListener('pointermove', move); document.removeEventListener('visibilitychange', resume); reduced.removeEventListener('change', resume); lightTheme.removeEventListener('change', applyTheme); geometry.dispose(); material.dispose(); ringGeometry.dispose(); ringMaterial.dispose(); texture.dispose(); renderer.dispose(); });
  resize(); resume();
}
