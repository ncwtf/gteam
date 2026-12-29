// Rebuild the badge and desktop assets from the repository root.
// Keep the existing outlined wordmark so the export needs no system fonts.
import fs from 'node:fs';
import sharp from 'sharp';
import ico from 'png-to-ico';
const { writeFileSync: save, readFileSync: read, copyFileSync: copy } = fs;
const svg = (body, view = '0 0 1024 1024') =>
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="' + view + '" fill="none">\n' + body + '\n</svg>\n';
const base = `  <defs>
    <radialGradient id="badgeFill" cx="32%" cy="85%" r="85%">
      <stop stop-color="#48386E"/><stop offset=".54" stop-color="#2A253F"/><stop offset="1" stop-color="#191925"/>
    </radialGradient>
    <linearGradient id="arc" x1="0" x2="1">
      <stop stop-color="#9365FF" stop-opacity=".05"/><stop offset=".28" stop-color="#A07BFF"/>
      <stop offset=".62" stop-color="#D3BCFF"/><stop offset="1" stop-color="#9164FF" stop-opacity=".15"/>
    </linearGradient>
  </defs>
  <circle cx="512" cy="512" r="512" fill="url(#badgeFill)"/>`;
function gear(color) {
  const tooth =
    'M-86 -192 Q-65 -201 -62 -222 L-57 -255 Q-54 -279 -30 -279 H30 Q54 -279 57 -255 L62 -222 Q65 -201 86 -192Z';
  return `  <g transform="translate(481 477)" fill="${color}">
    <path fill-rule="evenodd" d="M0 -221 A221 221 0 1 1 0 221 A221 221 0 1 1 0 -221 M0 -143 A143 143 0 1 1 0 143 A143 143 0 1 1 0 -143"/>
${[0, 45, 90, 180, 225, 270, 315].map((a) => '    <path transform="rotate(' + a + ')" d="' + tooth + '"/>').join('\n')}
    <g transform="rotate(135)">
      <path d="M-77 -191 Q-55 -202 -55 -230 V-335 H55 V-230 Q55 -202 77 -191Z"/>
      <circle cy="-412" r="70" stroke="${color}" stroke-width="54" fill="none"/>
    </g>
    <circle r="62"/>
  </g>`;
}
const halo =
  '  <path d="M117 427 A401 401 0 0 1 891 355" stroke="url(#arc)" stroke-width="26" stroke-linecap="round"/>';
const emblem = base + '\n' + halo + '\n' + gear('#FFFFFF');
const master = svg(emblem);
for (const file of [
  'brand/svg/icon.svg',
  'brand/svg/favicon.svg',
  'brand/favicon.svg',
  'apps/desktop/public/icon.svg',
  'apps/desktop/public/favicon.svg',
  'apps/server/public/admin/icon.svg',
])
  save(file, master);
const variants = { icon: master };
for (const [name, color] of [
  ['white', '#FFFFFF'],
  ['black', '#000000'],
]) {
  variants['tray-' + name] = svg(gear(color), '168 166 720 720');
  variants['icon-glyph-' + (name === 'white' ? 'dark' : 'light')] = svg(
    base.split('  <circle')[0] + halo + '\n' + gear(name === 'white' ? color : '#0B1220'),
    '60 30 880 880',
  );
  variants['icon-mono-' + name] = svg(
    '<mask id="cut"><rect width="1024" height="1024" fill="white"/>\n' +
      gear('black') +
      '\n</mask>\n<circle cx="512" cy="512" r="512" fill="' +
      color +
      '" mask="url(#cut)"/>',
  );
}
for (const axis of ['horizontal', 'stacked'])
  for (const tone of ['light', 'dark']) {
    const name = 'lockup-' + axis + '-on-' + tone;
    const original = read('brand/svg/' + name + '.svg', 'utf8');
    variants[name] = svg(
      emblem + '\n' + original.trim().split(/\r?\n/).slice(-6, -1).join('\n'),
      original.match(/viewBox="([^"]+)"/)[1],
    );
  }
const png = (s, w) => sharp(Buffer.from(s), { density: 200 }).resize({ width: w }).png().toBuffer();
for (const [name, s] of Object.entries(variants)) {
  save('brand/svg/' + name + '.svg', s);
  const sizes =
    name === 'icon'
      ? [16, 32, 48, 64, 128, 256, 512, 1024]
      : name.startsWith('tray')
        ? [16, 22, 32]
        : name.startsWith('lockup')
          ? [name.includes('horizontal') ? 2000 : 1200]
          : [64, 128, 256, 512, 1024];
  for (const size of sizes) {
    const file = name + (sizes.length === 1 ? '' : '-' + size) + '.png';
    save('brand/png/' + file, await png(s, size));
    if (name.startsWith('tray')) copy('brand/png/' + file, 'apps/desktop/src-tauri/icons/' + file);
  }
}
for (const [file, n] of Object.entries({ icon: 1024, '128x128': 128, '128x128@2x': 256, '32x32': 32 }))
  copy('brand/png/icon-' + n + '.png', 'brand/app-icon/' + file + '.png');
save('brand/apple-touch-icon.png', await png(master, 180));
copy('brand/apple-touch-icon.png', 'brand/png/apple-touch-icon-180.png');
const icoFile = async (sizes) => ico(await Promise.all(sizes.map((size) => png(master, size))));
save('brand/app-icon/icon.ico', await icoFile([16, 24, 32, 48, 64, 128, 256]));
save('brand/favicon.ico', await icoFile([16, 32, 48]));
function block(tag, data) {
  const header = Buffer.alloc(8);
  header.write(tag);
  header.writeUInt32BE(data.length + 8, 4);
  return Buffer.concat([header, data]);
}
const icons = await Promise.all(
  Object.entries({
    icp4: 16,
    icp5: 32,
    icp6: 64,
    ic07: 128,
    ic08: 256,
    ic09: 512,
    ic10: 1024,
    ic11: 32,
    ic12: 64,
    ic13: 256,
    ic14: 512,
  }).map(async ([tag, w]) => block(tag, await png(master, w))),
);
save('brand/app-icon/icon.icns', block('icns', Buffer.concat(icons)));
for (const f of fs.readdirSync('brand/app-icon'))
  copy('brand/app-icon/' + f, 'apps/desktop/src-tauri/icons/' + f);
for (const [w, h, tone] of [
  [1600, 900, 'dark'],
  [1600, 900, 'light'],
  [1200, 630, 'dark'],
]) {
  const buffer = await png(variants['lockup-horizontal-on-' + tone], Math.round(w * 0.72));
  await sharp({
    create: { width: w, height: h, channels: 3, background: tone === 'dark' ? '#151422' : '#F7F7FC' },
  })
    .composite([{ input: buffer }])
    .png()
    .toFile('brand/png/' + (w === 1200 ? 'og' : 'preview-horizontal-' + tone) + '-' + w + 'x' + h + '.png');
}
const tiles = [];
for (const [i, s] of [
  master,
  variants['icon-glyph-light'],
  variants['icon-mono-black'],
  variants['tray-black'],
  master,
  variants['icon-glyph-dark'],
  variants['icon-mono-white'],
  variants['tray-white'],
].entries()) {
  tiles.push({ input: await png(s, 170), left: 65 + 300 * (i % 4), top: 70 + 300 * Math.floor(i / 4) });
}
for (const [i, key] of ['light', 'dark'].entries())
  tiles.push({
    input: await png(variants['lockup-horizontal-on-' + key], 460),
    left: 70 + i * 600,
    top: 675,
  });
const paper = svg(
  '<path fill="#F7F7FC" d="M0 0H1200V900H0Z"/><path fill="#151422" d="M0 300H1200V600H0Z M600 600H1200V900H600Z"/>',
  '0 0 1200 900',
);
await sharp(Buffer.from(paper)).composite(tiles).png().toFile('brand/contact-sheet.png');
