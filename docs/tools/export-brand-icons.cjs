// Run in ticket-engine-browser-tests:dev with NODE_PATH=/qa/node_modules.
const { chromium } = require('@playwright/test');
const fs = require('node:fs/promises');
const path = require('node:path');
const root = '/workspace';
const directory = path.join(root, 'integracion/gateway/portada/icons');

(async () => {
  const svg = await fs.readFile(path.join(directory, 'favicon.svg'), 'utf8');
  const symbol = svg.match(/<g fill="#101110">(.*?)<\/g>/s)[1];
  const makeSvg = (body, background = true) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${background ? '<path fill="#dbff73" d="M0 0h64v64H0z"/>' : ''}${body}</svg>`;
  const padded = (color) => `<g fill="${color}" transform="translate(11.52 11.52) scale(.64)">${symbol}</g>`;
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    const render = async (source, size, output) => {
      const data = await page.evaluate(async ({ source, size }) => {
        const image = new Image();
        image.src = `data:image/svg+xml;base64,${btoa(source)}`; await image.decode();
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = size;
        canvas.getContext('2d').drawImage(image, 0, 0, size, size);
        return canvas.toDataURL('image/png').split(',')[1];
      }, { source, size });
      await fs.writeFile(output, Buffer.from(data, 'base64'));
    };
    for (const size of [16, 32, 48, 180, 192, 512]) await render(svg, size, path.join(directory, `icon-${size}.png`));
    await render(makeSvg(padded('#101110')), 512, path.join(directory, 'icon-maskable-512.png'));
    const pngs = await Promise.all([16, 32, 48].map((size) => fs.readFile(path.join(directory, `icon-${size}.png`))));
    const header = Buffer.alloc(6 + pngs.length * 16); header.writeUInt16LE(1, 2); header.writeUInt16LE(pngs.length, 4);
    let offset = header.length;
    pngs.forEach((png, index) => {
      const p = 6 + index * 16, size = [16, 32, 48][index];
      header[p] = header[p + 1] = size; header.writeUInt16LE(1, p + 4); header.writeUInt16LE(32, p + 6);
      header.writeUInt32LE(png.length, p + 8); header.writeUInt32LE(offset, p + 12); offset += png.length;
    });
    await fs.writeFile(path.join(directory, 'favicon.ico'), Buffer.concat([header, ...pngs]));

    for (const relative of ['modulos/m1-auth/admin-ui/icons', 'modulos/m3-pagos/Modulo3/public/icons', 'frontend/public/icons', 'modulos/m6/backend/public/icons']) {
      const target = path.join(root, relative); await fs.mkdir(target, { recursive: true });
      for (const name of ['favicon.svg', 'favicon.ico', 'icon-32.png', 'icon-180.png']) await fs.copyFile(path.join(directory, name), path.join(target, name));
    }
    const wallet = path.join(root, 'modulos/m5-wallet/src/img');
    await fs.copyFile(path.join(directory, 'favicon.svg'), path.join(wallet, 'icon.svg'));
    for (const name of ['icon-32.png', 'icon-180.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png']) await fs.copyFile(path.join(directory, name), path.join(wallet, name));
    for (const relative of ['modulos/m3-pagos/Modulo3/public/favicon.ico', 'frontend/public/favicon.ico', 'modulos/m6/backend/public/favicon.ico']) await fs.copyFile(path.join(directory, 'favicon.ico'), path.join(root, relative));

    const expo = path.join(root, 'modulos/m6/mobile-validator/assets');
    await render(svg, 1024, path.join(expo, 'icon.png'));
    await render(svg, 48, path.join(expo, 'favicon.png'));
    await render(makeSvg(padded('#101110'), false), 1024, path.join(expo, 'android-icon-foreground.png'));
    await render(makeSvg(padded('#000000'), false), 1024, path.join(expo, 'android-icon-monochrome.png'));
    await render(makeSvg(''), 1024, path.join(expo, 'android-icon-background.png'));
    console.log('Iconos de navegador, Wallet y Expo exportados desde el mismo símbolo.');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
