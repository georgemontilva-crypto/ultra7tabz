// Uso: DATABASE_URL=... node scripts/import-codes.js codigos.txt "Nombre del lote"
const fs = require('fs');
const path = require('path');
const db = require('../src/db');
const { importCodes } = require('../src/codes');

(async () => {
  const file = process.argv[2];
  if (!file) {
    console.error('Uso: node scripts/import-codes.js <archivo.txt|csv> [nombre del lote]');
    process.exit(1);
  }
  await db.init();
  const r = await importCodes({ text: fs.readFileSync(file, 'utf8'), filename: path.basename(file), label: process.argv[3] || '' });
  console.log(`Nuevos: ${r.inserted} · Repetidos: ${r.duplicates} · Inválidos: ${r.invalid}`);
  await db.pool.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
