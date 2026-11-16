// Part drawings and the part list from a robot checkout: node scripts/drawings.mjs <robot checkout>
// Each drawing becomes an alpha mask (line = opaque), so the page can tint it with CSS.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';

const robot = process.argv[2];
if (!robot) throw new Error('usage: node scripts/drawings.mjs <robot checkout>');
const site = new URL('..', import.meta.url).pathname;

function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [head, ...body] = rows;
  return body.filter((r) => r.length === head.length).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

const PROCESS = { cnc: 'CNC machined', laser: 'Laser cut', sheet: 'Laser cut and bent', mjf: 'MJF printed', stock: 'Cut from stock' };
const parts = parseCsv(readFileSync(join(robot, 'cad/out/parts.csv'), 'utf8')).filter((p) => !p.id.startsWith('X'));
mkdirSync(join(site, 'public/drawings'), { recursive: true });

const out = [];
for (const p of parts) {
  const src = join(robot, 'cad/out/drawings', `${p.id}.png`);
  let drawing = null;
  try {
    const gray = sharp(src).greyscale();
    const { width, height } = await gray.metadata();
    const alpha = await gray.clone().negate().toColourspace('b-w').raw().toBuffer();
    const white = Buffer.alloc(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      white[i * 4] = 255; white[i * 4 + 1] = 255; white[i * 4 + 2] = 255; white[i * 4 + 3] = alpha[i];
    }
    await sharp(white, { raw: { width, height, channels: 4 } }).webp({ quality: 88, alphaQuality: 90 }).toFile(join(site, 'public/drawings', `${p.id}.webp`));
    drawing = { src: `/drawings/${p.id}.webp`, width, height };
  } catch (error) {
    if (error.code !== 'ENOENT' && !String(error.message).includes('missing')) throw error;
  }
  out.push({
    id: p.id,
    name: p.name,
    qty: Number(p.qty),
    material: p.material,
    process: PROCESS[p.process] ?? p.process,
    thickness: p.thickness_mm ? Number(p.thickness_mm) : null,
    size: p.size_mm,
    mass: Number(p.mass_g),
    notes: p.notes,
    drawing,
  });
}
writeFileSync(join(site, 'src/data/parts.json'), JSON.stringify(out, null, 1));
console.log(`${out.length} parts, ${out.filter((p) => p.drawing).length} drawings`);
