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

// Productos tal como aparecen en ultra7tabz.com (orden visual de escritorio).
const SEED = [
  {
    category: '7-Hydroxymitragynine',
    products: [
      ['7-Hydroxy Unflavored', '7h-unflavored.jpg', '136254-ultra-7-tabz-unflavored.pdf', '4x TABS 135 MG/TAB'],
      ['7-Hydroxy Watermelon Flavor', '7h-watermelon.jpg', '136257-ultra-7-tabz-watermelon.pdf', '4x TABS 135 MG/TAB'],
      ['7-Hydroxy Cherry Flavor', '7h-cherry.jpg', '136255-ultra-7-tabz-cherry.pdf', '4x TABS 135 MG/TAB'],
      ['7-Hydroxy Berry Flavor', '7h-berry.jpg', '136258-ultra-7-tabz-berry.pdf', '4x TABS 135 MG/TAB'],
      ['7-Hydroxy Blue Razz Flavor', '7h-blue-razz.jpg', '136256-ultra-7-tabz-blue-razz.pdf', '4x TABS 135 MG/TAB'],
    ],
  },
  {
    category: 'Pseudoindoxyl',
    products: [
      ['Watermelon Flavor', 'ps-watermelon.jpg', '137756-ultra-7-tabz-watermelon-pseudo.pdf', '4x TABS 120 MG/TAB'],
      ['Unflavored', 'ps-unflavored.jpg', '137753-ultra-7-tabz-unflavored-pseudo.pdf', '4x TABS 120 MG/TAB'],
      ['Cherry Flavor', 'ps-cherry.jpg', '137754-ultra-7-tabz-cherry-pseudo.pdf', '4x TABS 120 MG/TAB'],
      ['Berry Flavor', 'ps-berry.jpg', '137757-ultra-7-tabz-berry-pseudo.pdf', '4x TABS 120 MG/TAB'],
      ['Blue Razz Flavor', 'ps-blue-razz.jpg', '137755-ultra-7-tabz-blue-razz-pseudo.pdf', '4x TABS 120 MG/TAB'],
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

async function seedProducts() {
  const { rows } = await query('SELECT COUNT(*)::int AS n FROM categories');
  if (rows[0].n > 0) return;
  const seedDir = path.join(__dirname, '..', 'seed');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (let c = 0; c < SEED.length; c++) {
      const cat = SEED[c];
      const { rows: cr } = await client.query(
        'INSERT INTO categories (name, sort) VALUES ($1, $2) RETURNING id',
        [cat.category, c + 1]
      );
      for (let p = 0; p < cat.products.length; p++) {
        const [name, img, pdf, subtitle] = cat.products[p];
        const imgId = await saveFile(client, img, 'image/jpeg', fs.readFileSync(path.join(seedDir, 'images', img)));
        const pdfId = await saveFile(client, pdf, 'application/pdf', fs.readFileSync(path.join(seedDir, 'reports', pdf)));
        await client.query(
          `INSERT INTO products (category_id, name, subtitle, image_file_id, report_file_id, sort)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [cr[0].id, name, subtitle, imgId, pdfId, p + 1]
        );
      }
    }
    await client.query('COMMIT');
    console.log('Productos iniciales cargados.');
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
  await seedProducts();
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
