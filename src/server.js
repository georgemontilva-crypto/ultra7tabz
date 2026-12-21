const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');

const db = require('./db');
const { verifyCode } = require('./codes');
const adminRouter = require('./admin');

const app = express();
const PORT = process.env.PORT || 3000;
const isProd = process.env.NODE_ENV === 'production';

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:', 'blob:'],
        scriptSrc: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'self'"],
        upgradeInsecureRequests: isProd ? [] : null,
      },
    },
    crossOriginEmbedderPolicy: false,
  })
);
app.use(compression());

// Precarga las páginas públicas al pasar el mouse por los enlaces (navegación casi instantánea en Chrome/Edge).
app.get('/static/speculation-rules.json', (req, res, next) => {
  res.type('application/speculationrules+json');
  next();
});
app.use((req, res, next) => {
  if (!req.path.startsWith('/admin') && !req.path.startsWith('/files')) {
    res.set('Speculation-Rules', '"/static/speculation-rules.json"');
  }
  next();
});
app.use(express.urlencoded({ extended: false, limit: '5mb' }));
// Los navegadores y iOS piden estos iconos en la raíz aunque la página no los enlace.
for (const icon of ['favicon.ico', 'apple-touch-icon.png']) {
  app.get(['/' + icon, ...(icon.endsWith('.png') ? ['/apple-touch-icon-precomposed.png'] : [])], (req, res) =>
    res.sendFile(path.join(__dirname, '..', 'public', 'img', icon), { maxAge: '1d' })
  );
}
app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: '7d' }));

const sessionSecret = process.env.SESSION_SECRET || (isProd ? null : 'dev-secret-change-me');
if (!sessionSecret) {
  console.error('Falta la variable SESSION_SECRET.');
  process.exit(1);
}
app.use(
  session({
    store: new PgSession({ pool: db.pool, createTableIfMissing: true }),
    name: 'u7.sid',
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', secure: isProd, maxAge: 1000 * 60 * 60 * 8 },
  })
);

// Token CSRF por sesión, disponible en todas las vistas.
app.use((req, res, next) => {
  if (req.session && !req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
  res.locals.csrf = req.session ? req.session.csrf : '';
  res.locals.year = new Date().getFullYear();
  next();
});

// ---------- Público ----------

async function loadCatalog() {
  const { rows: cats } = await db.query('SELECT id, name FROM categories ORDER BY sort, id');
  const { rows: prods } = await db.query(
    `SELECT p.id, p.category_id, p.name, p.subtitle, p.image_file_id,
            p.report_file_id, p.report_label, p.report_batch, p.report2_file_id, p.report2_label, p.report2_batch,
            fi.filename AS image_name, fr.filename AS report_name, fr2.filename AS report2_name
       FROM products p
       LEFT JOIN files fi ON fi.id = p.image_file_id
       LEFT JOIN files fr ON fr.id = p.report_file_id
       LEFT JOIN files fr2 ON fr2.id = p.report2_file_id
      WHERE p.visible
      ORDER BY p.sort, p.id`
  );
  for (const p of prods) {
    const both = p.report_file_id && p.report2_file_id;
    p.reports = [
      { id: p.report_file_id, name: p.report_name, batch: p.report_batch, label: p.report_label || (both ? 'See lab report 1' : 'See lab report') },
      { id: p.report2_file_id, name: p.report2_name, batch: p.report2_batch, label: p.report2_label || (both ? 'See lab report 2' : 'See lab report') },
    ].filter((r) => r.id);
  }
  return cats
    .map((c) => ({ ...c, products: prods.filter((p) => p.category_id === c.id) }))
    .filter((c) => c.products.length);
}

app.get('/', async (req, res, next) => {
  try {
    res.render('index', { categories: await loadCatalog() });
  } catch (e) {
    next(e);
  }
});

app.get(['/lab-reports', '/lab-tests'], (req, res) => res.redirect(301, '/#lab-reports'));

app.get('/verify', async (req, res, next) => {
  try {
    const settings = await db.getSettings();
    res.render('verify', { result: null, value: '', settings });
  } catch (e) {
    next(e);
  }
});

const verifyLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: async (req, res) => {
    const settings = await db.getSettings();
    res.status(429).render('verify', { result: { status: 'rate_limited' }, value: '', settings });
  },
});

app.post('/verify', verifyLimiter, async (req, res, next) => {
  try {
    const value = String(req.body.code || '').slice(0, 64);
    const settings = await db.getSettings();
    const result = await verifyCode(value, req.ip);
    res.render('verify', { result, value, settings });
  } catch (e) {
    next(e);
  }
});

// Archivos (imágenes y PDFs) guardados en la base de datos.
app.get('/files/:id/:name?', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.sendStatus(404);
    const { rows } = await db.query('SELECT filename, mime, size, data, created_at FROM files WHERE id = $1', [id]);
    if (!rows.length) return res.sendStatus(404);
    const f = rows[0];
    const etag = `"f${id}-${f.size}"`;
    res.set('ETag', etag);
    res.set('Cache-Control', 'public, max-age=86400');
    if (req.headers['if-none-match'] === etag) return res.sendStatus(304);
    res.type(f.mime);
    const safeName = f.filename.replace(/[^\w.\- ]/g, '_');
    res.set('Content-Disposition', `inline; filename="${safeName}"`);
    res.send(f.data);
  } catch (e) {
    next(e);
  }
});

app.get('/healthz', async (req, res) => {
  try {
    await db.query('SELECT 1');
    res.send('ok');
  } catch {
    res.status(500).send('db error');
  }
});

// ---------- Admin ----------
app.use('/admin', adminRouter);

app.use((req, res) => res.status(404).render('404'));
app.use((err, req, res, _next) => {
  console.error(err);
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).send('El archivo es demasiado grande.');
  res.status(500).send('Error interno del servidor.');
});

db.init()
  .then(() => app.listen(PORT, () => console.log(`Ultra Tabz escuchando en el puerto ${PORT}`)))
  .catch((e) => {
    console.error('No se pudo iniciar la base de datos:', e);
    process.exit(1);
  });
