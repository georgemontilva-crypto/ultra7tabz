const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('Falta la variable DATABASE_URL (conexión a PostgreSQL).');
  process.exit(1);
}

const useSsl = process.env.PGSSL === 'true' || /sslmode=require/.test(connectionString);
const pool = new Pool({
  connectionString,
  ssl: useSsl ? { rejectUnauthorized: false } : undefined,
  max: 10,
});

const query = (text, params) => pool.query(text, params);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS files (
  id SERIAL PRIMARY KEY,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS categories (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS products (
  id SERIAL PRIMARY KEY,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT '',
  image_file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
  report_file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
  sort INTEGER NOT NULL DEFAULT 0,
  visible BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Segundo reporte de laboratorio por producto y el texto del enlace de cada uno.
ALTER TABLE products ADD COLUMN IF NOT EXISTS report_label TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS report2_file_id INTEGER REFERENCES files(id) ON DELETE SET NULL;
ALTER TABLE products ADD COLUMN IF NOT EXISTS report2_label TEXT NOT NULL DEFAULT '';
-- Número de lote que se muestra debajo de cada enlace.
ALTER TABLE products ADD COLUMN IF NOT EXISTS report_batch TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS report2_batch TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS admins (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS code_imports (
  id SERIAL PRIMARY KEY,
  filename TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  total_lines INTEGER NOT NULL DEFAULT 0,
  inserted INTEGER NOT NULL DEFAULT 0,
  duplicates INTEGER NOT NULL DEFAULT 0,
  invalid INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS codes (
  code TEXT PRIMARY KEY,
  import_id INTEGER REFERENCES code_imports(id) ON DELETE CASCADE,
  check_count INTEGER NOT NULL DEFAULT 0,
  first_checked_at TIMESTAMPTZ,
  last_checked_at TIMESTAMPTZ,
  blocked BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS codes_import_idx ON codes(import_id);

CREATE TABLE IF NOT EXISTS verify_log (
  id BIGSERIAL PRIMARY KEY,
  code TEXT NOT NULL,
  result TEXT NOT NULL,
  ip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS verify_log_created_idx ON verify_log(created_at DESC);
`;

const DEFAULT_SETTINGS = {
  max_checks: '5',
  support_email: '',
};

// Catálogo actual. Al cambiar CATALOG_VERSION, el siguiente arranque borra todos los
// productos, categorías y archivos (fotos y PDFs) que haya en la base de datos y carga estos.
const CATALOG_VERSION = 'akuamma-2026-12';
// Cada producto: [nombre, foto, reporte 1, descripción corta, reporte 2, lote 1, lote 2].
// El enlace de cada reporte muestra el nombre del laboratorio y, debajo, el lote.
const REPORT_LABEL = 'NN Analytics';
const REPORT2_LABEL = 'SD PharmLab';
// Textos que usaba la versión anterior; se reemplazan por el nombre del laboratorio.
const OLD_LABELS = ['', 'Alkaloids lab report', 'Kava lab report'];
const REPORT_META_VERSION = 'lab-batch-2026-12';
// Versión del segundo reporte: al cambiarla, el siguiente arranque lo agrega a los productos
// del catálogo que todavía no lo tengan (no borra ni reemplaza nada).
const REPORT2_VERSION = 'kava-2026-12';
const SEED = [
  {
    category: 'Akuamma Complex',
    products: [
      ['Unflavored', 'akuamma-unflavored.jpg', '2612-242-ultra-tabz-akuamma-complex-unflavored.pdf', '4x TABS 100 MG/TAB', 'SD261102-049-ultra-tabz-unflavored-kava.pdf', 'B261210-3', 'SD261102-049'],
      ['Blue Razz', 'akuamma-blue-razz.jpg', '2612-243-ultra-tabz-akuamma-complex-blue-razz.pdf', '4x TABS 100 MG/TAB', 'SD261102-048-ultra-tabz-blue-razz-kava.pdf', 'B261210-3', 'SD261102-048'],
      ['Watermelon', 'akuamma-watermelon.jpg', '2612-244-ultra-tabz-akuamma-complex-watermelon.pdf', '4x TABS 100 MG/TAB', 'SD261102-050-ultra-tabz-watermelon-kava.pdf', 'B261210-3', 'SD261102-050'],
      ['Cherry Berry', 'akuamma-cherry-berry.jpg', '2612-245-ultra-tabz-akuamma-complex-cherry-berry.pdf', '4x TABS 100 MG/TAB', 'SD261102-052-ultra-tabz-cherry-berry-kava.pdf', 'B261210-3', 'SD261102-052'],
      ['Strawberry', 'akuamma-strawberry.jpg', '2612-246-ultra-tabz-akuamma-complex-strawberry.pdf', '4x TABS 100 MG/TAB', 'SD261102-051-ultra-tabz-strawberry-kava.pdf', 'B261210-3', 'SD261102-051'],
    ],
  },
];

async function saveFile(client, filename, mime, data) {
  const { rows } = await client.query(
    'INSERT INTO files (filename, mime, size, data) VALUES ($1, $2, $3, $4) RETURNING id',
    [filename, mime, data.length, data]
  );
  return rows[0].id;
}

async function syncCatalog() {
  const { rows } = await query("SELECT value FROM settings WHERE key = 'catalog_version'");
  if (rows.length && rows[0].value === CATALOG_VERSION) return;
  const seedDir = path.join(__dirname, '..', 'seed');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Quita el catálogo anterior completo, con sus fotos y reportes de laboratorio.
    const { rows: old } = await client.query('DELETE FROM products RETURNING image_file_id, report_file_id, report2_file_id');
    const oldFiles = old.flatMap((r) => [r.image_file_id, r.report_file_id, r.report2_file_id]).filter(Boolean);
    await client.query('DELETE FROM categories');
    if (oldFiles.length) await client.query('DELETE FROM files WHERE id = ANY($1::int[])', [oldFiles]);
    for (let c = 0; c < SEED.length; c++) {
      const cat = SEED[c];
      const { rows: cr } = await client.query(
        'INSERT INTO categories (name, sort) VALUES ($1, $2) RETURNING id',
        [cat.category, c + 1]
      );
      for (let p = 0; p < cat.products.length; p++) {
        const [name, img, pdf, subtitle, pdf2, batch, batch2] = cat.products[p];
        const imgId = await saveFile(client, img, 'image/jpeg', fs.readFileSync(path.join(seedDir, 'images', img)));
        const pdfId = await saveFile(client, pdf, 'application/pdf', fs.readFileSync(path.join(seedDir, 'reports', pdf)));
        const pdf2Id = await saveFile(client, pdf2, 'application/pdf', fs.readFileSync(path.join(seedDir, 'reports', pdf2)));
        await client.query(
          `INSERT INTO products (category_id, name, subtitle, image_file_id, report_file_id, report_label, report_batch,
                                 report2_file_id, report2_label, report2_batch, sort)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [cr[0].id, name, subtitle, imgId, pdfId, REPORT_LABEL, batch, pdf2Id, REPORT2_LABEL, batch2, p + 1]
        );
      }
    }
    await client.query(
      `INSERT INTO settings (key, value) VALUES ('catalog_version', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [CATALOG_VERSION]
    );
    await markReport2Done(client);
    await markReportMetaDone(client);
    await client.query('COMMIT');
    console.log(`Catálogo ${CATALOG_VERSION} cargado (${old.length} productos anteriores eliminados).`);
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

const markReport2Done = (client) =>
  client.query(
    `INSERT INTO settings (key, value) VALUES ('report2_version', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [REPORT2_VERSION]
  );

// Agrega el segundo reporte a los productos del catálogo que ya existen en la base de datos.
// Solo completa lo que falta: no toca productos que ya tengan segundo reporte ni textos ya escritos.
async function addSecondReports() {
  const { rows } = await query("SELECT value FROM settings WHERE key = 'report2_version'");
  if (rows.length && rows[0].value === REPORT2_VERSION) return;
  const seedDir = path.join(__dirname, '..', 'seed');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let added = 0;
    for (const cat of SEED) {
      for (const [name, , , , pdf2] of cat.products) {
        const { rows: found } = await client.query(
          `SELECT p.id FROM products p JOIN categories c ON c.id = p.category_id
            WHERE c.name = $1 AND p.name = $2 AND p.report2_file_id IS NULL`,
          [cat.category, name]
        );
        for (const prod of found) {
          const pdf2Id = await saveFile(client, pdf2, 'application/pdf', fs.readFileSync(path.join(seedDir, 'reports', pdf2)));
          await client.query(
            `UPDATE products SET report2_file_id = $2,
                    report2_label = $3,
                    report_label = CASE WHEN report_label = '' THEN $4 ELSE report_label END,
                    updated_at = now()
              WHERE id = $1`,
            [prod.id, pdf2Id, REPORT2_LABEL, REPORT_LABEL]
          );
          added++;
        }
      }
    }
    await markReport2Done(client);
    await client.query('COMMIT');
    console.log(`Segundo reporte de laboratorio agregado a ${added} productos.`);
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

const markReportMetaDone = (client) =>
  client.query(
    `INSERT INTO settings (key, value) VALUES ('report_meta_version', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [REPORT_META_VERSION]
  );

// Pone el nombre del laboratorio y el lote en los reportes de los productos del catálogo que ya existen.
// Respeta lo que se haya escrito a mano en el panel: solo cambia textos vacíos o los de la versión anterior.
async function setReportLabsAndBatches() {
  const { rows } = await query("SELECT value FROM settings WHERE key = 'report_meta_version'");
  if (rows.length && rows[0].value === REPORT_META_VERSION) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let n = 0;
    for (const cat of SEED) {
      for (const [name, , , , , batch, batch2] of cat.products) {
        const r = await client.query(
          `UPDATE products p SET
                  report_label  = CASE WHEN p.report_label  = ANY($3::text[]) THEN $4 ELSE p.report_label  END,
                  report2_label = CASE WHEN p.report2_label = ANY($3::text[]) THEN $5 ELSE p.report2_label END,
                  report_batch  = CASE WHEN p.report_batch  = '' THEN $6 ELSE p.report_batch  END,
                  report2_batch = CASE WHEN p.report2_batch = '' THEN $7 ELSE p.report2_batch END,
                  updated_at = now()
             FROM categories c
            WHERE c.id = p.category_id AND c.name = $1 AND p.name = $2`,
          [cat.category, name, OLD_LABELS, REPORT_LABEL, REPORT2_LABEL, batch, batch2]
        );
        n += r.rowCount;
      }
    }
    await markReportMetaDone(client);
    await client.query('COMMIT');
    console.log(`Laboratorio y lote puestos en los reportes de ${n} productos.`);
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function ensureAdmin() {
  const { rows } = await query('SELECT COUNT(*)::int AS n FROM admins');
  if (rows[0].n > 0) return;
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || '';
  if (!email || password.length < 8) {
    console.warn('No hay administradores. Define ADMIN_EMAIL y ADMIN_PASSWORD (mín. 8 caracteres) para crear el primero.');
    return;
  }
  await query('INSERT INTO admins (email, password_hash) VALUES ($1, $2)', [email, await bcrypt.hash(password, 12)]);
  console.log(`Administrador creado: ${email}`);
}

async function init() {
  await query(SCHEMA);
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    await query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [k, v]);
  }
  await syncCatalog();
  await addSecondReports();
  await setReportLabsAndBatches();
  await ensureAdmin();
}

async function getSettings() {
  const { rows } = await query('SELECT key, value FROM settings');
  const s = { ...DEFAULT_SETTINGS };
  for (const r of rows) s[r.key] = r.value;
  s.max_checks_num = Math.max(1, parseInt(s.max_checks, 10) || 5);
  return s;
}

module.exports = { pool, query, init, saveFile, getSettings };
