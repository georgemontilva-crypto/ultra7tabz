const express = require('express');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const db = require('./db');
const { importCodes, normalize } = require('./codes');

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 30 * 1024 * 1024, files: 3 },
});

const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

// ---------- helpers ----------
const TZ = process.env.ADMIN_TIMEZONE || 'America/New_York';
function fmtDate(d) {
  if (!d) return '—';
  return new Date(d).toLocaleString('es', { timeZone: TZ, dateStyle: 'medium', timeStyle: 'short' });
}
const RESULT_LABELS = {
  authentic: ['Auténtico (1ª vez)', 'ok'],
  authentic_repeat: ['Auténtico (repetido)', 'warn'],
  limit: ['Límite alcanzado', 'bad'],
  blocked: ['Bloqueado', 'bad'],
  not_found: ['No existe', 'bad'],
  invalid: ['Formato inválido', ''],
};

function flash(req, type, text) {
  req.session.flash = { type, text };
}
router.use((req, res, next) => {
  res.locals.flash = req.session.flash || null;
  delete req.session.flash;
  res.locals.admin = req.session.admin || null;
  res.locals.path = req.baseUrl + req.path;
  res.locals.fmtDate = fmtDate;
  res.locals.RESULT_LABELS = RESULT_LABELS;
  next();
});

function csrf(req, res, next) {
  const token = (req.body && req.body._csrf) || req.get('x-csrf-token');
  if (!token || token !== req.session.csrf) return res.status(403).send('Token de seguridad inválido. Recarga la página e inténtalo de nuevo.');
  next();
}

function requireAdmin(req, res, next) {
  if (req.session.admin) return next();
  return res.redirect('/admin/login');
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

async function removeFileIfOrphan(fileId) {
  if (!fileId) return;
  await db.query(
    `DELETE FROM files WHERE id = $1
       AND NOT EXISTS (SELECT 1 FROM products WHERE image_file_id = $1 OR report_file_id = $1 OR report2_file_id = $1)`,
    [fileId]
  );
}

// ---------- auth ----------
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false });

router.get('/login', (req, res) => {
  if (req.session.admin) return res.redirect('/admin');
  res.render('admin/login', { error: null, email: '' });
});

router.post(
  '/login',
  loginLimiter,
  csrf,
  wrap(async (req, res, next) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const { rows } = await db.query('SELECT id, email, password_hash FROM admins WHERE email = $1', [email]);
    const ok = rows.length && (await bcrypt.compare(password, rows[0].password_hash));
    if (!ok) return res.status(401).render('admin/login', { error: 'Correo o contraseña incorrectos.', email });
    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.admin = { id: rows[0].id, email: rows[0].email };
      res.redirect('/admin');
    });
  })
);

router.post('/logout', csrf, (req, res) => {
  req.session.destroy(() => res.redirect('/admin/login'));
});

router.use(requireAdmin);

// ---------- dashboard ----------
router.get(
  '/',
  wrap(async (req, res) => {
    const [{ rows: c }, { rows: p }, { rows: v }, { rows: recent }, { rows: byResult }] = await Promise.all([
      db.query(`SELECT COUNT(*)::int AS total,
                       COUNT(*) FILTER (WHERE check_count > 0)::int AS verified,
                       COUNT(*) FILTER (WHERE blocked)::int AS blocked
                  FROM codes`),
      db.query('SELECT COUNT(*)::int AS n FROM products'),
      db.query(`SELECT COUNT(*)::int AS n FROM verify_log WHERE created_at > now() - interval '7 days'`),
      db.query('SELECT code, result, ip, created_at FROM verify_log ORDER BY id DESC LIMIT 25'),
      db.query(`SELECT result, COUNT(*)::int AS n FROM verify_log
                 WHERE created_at > now() - interval '30 days' GROUP BY result ORDER BY n DESC`),
    ]);
    res.render('admin/dashboard', { codes: c[0], products: p[0].n, week: v[0].n, recent, byResult });
  })
);

// ---------- productos y categorías ----------
router.get(
  '/products',
  wrap(async (req, res) => {
    const { rows: categories } = await db.query(
      `SELECT c.id, c.name, c.sort, COUNT(p.id)::int AS n
         FROM categories c LEFT JOIN products p ON p.category_id = c.id
        GROUP BY c.id ORDER BY c.sort, c.id`
    );
    const { rows: products } = await db.query(
      `SELECT p.*, fr.filename AS report_name, fr2.filename AS report2_name
         FROM products p LEFT JOIN files fr ON fr.id = p.report_file_id
         LEFT JOIN files fr2 ON fr2.id = p.report2_file_id
        ORDER BY p.sort, p.id`
    );
    res.render('admin/products', { categories, products });
  })
);

async function productForm(res, product, error) {
  const { rows: categories } = await db.query('SELECT id, name FROM categories ORDER BY sort, id');
  res.render('admin/product-form', { product, categories, error });
}

router.get(
  '/products/new',
  wrap(async (req, res) => {
    const catId = parseInt(req.query.category, 10) || null;
    await productForm(res, { id: null, name: '', subtitle: '4x TABS 100 MG/TAB', report_label: '', report2_label: '', report_batch: '', report2_batch: '', category_id: catId, sort: 0, visible: true }, null);
  })
);

router.get(
  '/products/:id',
  wrap(async (req, res) => {
    const { rows } = await db.query(
      `SELECT p.*, fr.filename AS report_name, fr2.filename AS report2_name, fi.filename AS image_name
         FROM products p
         LEFT JOIN files fr ON fr.id = p.report_file_id
         LEFT JOIN files fr2 ON fr2.id = p.report2_file_id
         LEFT JOIN files fi ON fi.id = p.image_file_id
        WHERE p.id = $1`,
      [req.params.id]
    );
    if (!rows.length) return res.redirect('/admin/products');
    await productForm(res, rows[0], null);
  })
);

const productUpload = upload.fields([
  { name: 'image', maxCount: 1 },
  { name: 'report', maxCount: 1 },
  { name: 'report2', maxCount: 1 },
]);

router.post(
  ['/products', '/products/:id'],
  productUpload,
  csrf,
  wrap(async (req, res) => {
    const id = req.params.id ? parseInt(req.params.id, 10) : null;
    const data = {
      id,
      name: String(req.body.name || '').trim(),
      subtitle: String(req.body.subtitle || '').trim(),
      report_label: String(req.body.report_label || '').trim().slice(0, 60),
      report2_label: String(req.body.report2_label || '').trim().slice(0, 60),
      report_batch: String(req.body.report_batch || '').trim().slice(0, 60),
      report2_batch: String(req.body.report2_batch || '').trim().slice(0, 60),
      category_id: parseInt(req.body.category_id, 10) || null,
      sort: parseInt(req.body.sort, 10) || 0,
      visible: req.body.visible === 'on',
    };
    const image = req.files && req.files.image && req.files.image[0];
    const report = req.files && req.files.report && req.files.report[0];
    const report2 = req.files && req.files.report2 && req.files.report2[0];
    const removeReport2 = req.body.remove_report2 === 'on' && !report2;

    let error = null;
    if (!data.name) error = 'El nombre es obligatorio.';
    else if (!data.category_id) error = 'Elige una categoría.';
    else if (image && !IMAGE_TYPES.has(image.mimetype)) error = 'La foto debe ser JPG, PNG o WEBP.';
    else if ([report, report2].some((r) => r && r.mimetype !== 'application/pdf')) error = 'El reporte de laboratorio debe ser un PDF.';
    if (error) {
      // Conserva los archivos actuales en pantalla al volver a mostrar el formulario.
      if (id) {
        const { rows: cur } = await db.query(
          `SELECT p.image_file_id, p.report_file_id, p.report2_file_id, fr.filename AS report_name, fr2.filename AS report2_name
             FROM products p LEFT JOIN files fr ON fr.id = p.report_file_id LEFT JOIN files fr2 ON fr2.id = p.report2_file_id
            WHERE p.id = $1`,
          [id]
        );
        Object.assign(data, cur[0] || {});
      }
      return productForm(res, data, error);
    }

    const client = await db.pool.connect();
    let oldImage = null;
    let oldReport = null;
    let oldReport2 = null;
    try {
      await client.query('BEGIN');
      const imageId = image ? await db.saveFile(client, image.originalname, image.mimetype, image.buffer) : null;
      const reportId = report ? await db.saveFile(client, report.originalname, 'application/pdf', report.buffer) : null;
      const report2Id = report2 ? await db.saveFile(client, report2.originalname, 'application/pdf', report2.buffer) : null;
      let productId = id;
      if (id) {
        const { rows: old } = await client.query('SELECT image_file_id, report_file_id, report2_file_id FROM products WHERE id = $1', [id]);
        if (!old.length) throw new Error('Producto no encontrado');
        if (imageId) oldImage = old[0].image_file_id;
        if (reportId) oldReport = old[0].report_file_id;
        if (report2Id || removeReport2) oldReport2 = old[0].report2_file_id;
        await client.query(
          `UPDATE products SET name=$2, subtitle=$3, category_id=$4, sort=$5, visible=$6,
                  image_file_id = COALESCE($7, image_file_id),
                  report_file_id = COALESCE($8, report_file_id),
                  report2_file_id = CASE WHEN $11 THEN NULL ELSE COALESCE($9, report2_file_id) END,
                  report_label = $10, report2_label = $12, report_batch = $13, report2_batch = $14,
                  updated_at = now()
            WHERE id = $1`,
          [id, data.name, data.subtitle, data.category_id, data.sort, data.visible, imageId, reportId, report2Id, data.report_label, removeReport2, data.report2_label, data.report_batch, data.report2_batch]
        );
      } else {
        const { rows } = await client.query(
          `INSERT INTO products (name, subtitle, category_id, sort, visible, image_file_id, report_file_id, report2_file_id, report_label, report2_label, report_batch, report2_batch)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
          [data.name, data.subtitle, data.category_id, data.sort, data.visible, imageId, reportId, report2Id, data.report_label, data.report2_label, data.report_batch, data.report2_batch]
        );
        productId = rows[0].id;
      }
      await client.query('COMMIT');
      await removeFileIfOrphan(oldImage);
      await removeFileIfOrphan(oldReport);
      await removeFileIfOrphan(oldReport2);
      flash(req, 'ok', id ? 'Producto actualizado.' : 'Producto creado.');
      res.redirect(`/admin/products/${productId}`);
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  })
);

router.post(
  '/products/:id/delete',
  csrf,
  wrap(async (req, res) => {
    const { rows } = await db.query('DELETE FROM products WHERE id = $1 RETURNING image_file_id, report_file_id, report2_file_id', [req.params.id]);
    if (rows.length) {
      await removeFileIfOrphan(rows[0].image_file_id);
      await removeFileIfOrphan(rows[0].report_file_id);
      await removeFileIfOrphan(rows[0].report2_file_id);
    }
    flash(req, 'ok', 'Producto eliminado.');
    res.redirect('/admin/products');
  })
);

router.post(
  '/categories',
  csrf,
  wrap(async (req, res) => {
    const name = String(req.body.name || '').trim();
    if (name) {
      await db.query('INSERT INTO categories (name, sort) VALUES ($1, (SELECT COALESCE(MAX(sort),0)+1 FROM categories))', [name]);
      flash(req, 'ok', 'Categoría creada.');
    }
    res.redirect('/admin/products');
  })
);

router.post(
  '/categories/:id',
  csrf,
  wrap(async (req, res) => {
    const name = String(req.body.name || '').trim();
    const sort = parseInt(req.body.sort, 10) || 0;
    if (name) await db.query('UPDATE categories SET name=$2, sort=$3 WHERE id=$1', [req.params.id, name, sort]);
    flash(req, 'ok', 'Categoría actualizada.');
    res.redirect('/admin/products');
  })
);

router.post(
  '/categories/:id/delete',
  csrf,
  wrap(async (req, res) => {
    const { rows } = await db.query('SELECT COUNT(*)::int AS n FROM products WHERE category_id = $1', [req.params.id]);
    if (rows[0].n > 0) {
      flash(req, 'error', 'No se puede borrar una categoría que todavía tiene productos.');
    } else {
      await db.query('DELETE FROM categories WHERE id = $1', [req.params.id]);
      flash(req, 'ok', 'Categoría eliminada.');
    }
    res.redirect('/admin/products');
  })
);

// ---------- códigos de verificación ----------
router.get(
  '/codes',
  wrap(async (req, res) => {
    const q = normalize(req.query.q || '');
    const [{ rows: imports }, { rows: stats }] = await Promise.all([
      db.query(
        `SELECT i.*,
                (SELECT COUNT(*)::int FROM codes c WHERE c.import_id = i.id AND c.check_count > 0) AS verified
           FROM code_imports i ORDER BY i.id DESC`
      ),
      db.query(`SELECT COUNT(*)::int AS total,
                       COUNT(*) FILTER (WHERE check_count > 0)::int AS verified,
                       COUNT(*) FILTER (WHERE blocked)::int AS blocked
                  FROM codes`),
    ]);
    let found = null;
    let history = [];
    if (q) {
      const { rows } = await db.query(
        `SELECT c.*, i.label, i.filename FROM codes c LEFT JOIN code_imports i ON i.id = c.import_id WHERE c.code = $1`,
        [q]
      );
      found = rows[0] || false;
      const h = await db.query('SELECT result, ip, created_at FROM verify_log WHERE code = $1 ORDER BY id DESC LIMIT 50', [q]);
      history = h.rows;
    }
    const settings = await db.getSettings();
    res.render('admin/codes', { imports, stats: stats[0], q, found, history, settings });
  })
);

router.post(
  '/codes/import',
  upload.single('file'),
  csrf,
  wrap(async (req, res) => {
    const label = String(req.body.label || '').trim().slice(0, 200);
    let text = '';
    let filename = 'Pegados manualmente';
    if (req.file) {
      text = req.file.buffer.toString('utf8');
      filename = req.file.originalname;
    } else if (req.body.codes) {
      text = String(req.body.codes);
    }
    if (!text.trim()) {
      flash(req, 'error', 'Sube un archivo .txt/.csv o pega los códigos.');
      return res.redirect('/admin/codes');
    }
    const r = await importCodes({ text, filename, label });
    flash(
      req,
      'ok',
      `Importación lista: ${r.inserted.toLocaleString('es')} códigos nuevos` +
        (r.duplicates ? `, ${r.duplicates.toLocaleString('es')} repetidos (ignorados)` : '') +
        (r.invalid ? `, ${r.invalid.toLocaleString('es')} con formato inválido` : '') +
        '.'
    );
    res.redirect('/admin/codes');
  })
);

router.post(
  '/codes/imports/:id/delete',
  csrf,
  wrap(async (req, res) => {
    await db.query('DELETE FROM code_imports WHERE id = $1', [req.params.id]);
    flash(req, 'ok', 'Lote de códigos eliminado.');
    res.redirect('/admin/codes');
  })
);

router.post(
  '/codes/action',
  csrf,
  wrap(async (req, res) => {
    const code = normalize(req.body.code);
    const action = req.body.action;
    const sql = {
      reset: 'UPDATE codes SET check_count = 0, first_checked_at = NULL, last_checked_at = NULL WHERE code = $1',
      block: 'UPDATE codes SET blocked = true WHERE code = $1',
      unblock: 'UPDATE codes SET blocked = false WHERE code = $1',
      delete: 'DELETE FROM codes WHERE code = $1',
    }[action];
    if (sql) {
      await db.query(sql, [code]);
      const msg = { reset: 'Contador reiniciado.', block: 'Código bloqueado.', unblock: 'Código desbloqueado.', delete: 'Código eliminado.' };
      flash(req, 'ok', msg[action]);
    }
    res.redirect(action === 'delete' ? '/admin/codes' : `/admin/codes?q=${encodeURIComponent(code)}`);
  })
);

router.get(
  '/codes/export/:id',
  wrap(async (req, res) => {
    const { rows } = await db.query(
      `SELECT code, check_count, first_checked_at, last_checked_at, blocked FROM codes WHERE import_id = $1 ORDER BY code`,
      [req.params.id]
    );
    const lines = ['code,check_count,first_checked_at,last_checked_at,blocked'];
    for (const r of rows) {
      lines.push(
        [r.code, r.check_count, r.first_checked_at ? r.first_checked_at.toISOString() : '', r.last_checked_at ? r.last_checked_at.toISOString() : '', r.blocked].join(',')
      );
    }
    res.type('text/csv');
    res.set('Content-Disposition', `attachment; filename="codigos-lote-${parseInt(req.params.id, 10)}.csv"`);
    res.send(lines.join('\n'));
  })
);

// ---------- ajustes ----------
router.get(
  '/settings',
  wrap(async (req, res) => {
    const settings = await db.getSettings();
    const { rows: admins } = await db.query('SELECT id, email, created_at FROM admins ORDER BY id');
    res.render('admin/settings', { settings, admins });
  })
);

router.post(
  '/settings',
  csrf,
  wrap(async (req, res) => {
    const max = Math.min(100, Math.max(1, parseInt(req.body.max_checks, 10) || 5));
    const email = String(req.body.support_email || '').trim().slice(0, 200);
    await db.query(`INSERT INTO settings (key, value) VALUES ('max_checks', $1), ('support_email', $2)
                    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [String(max), email]);
    flash(req, 'ok', 'Ajustes guardados.');
    res.redirect('/admin/settings');
  })
);

router.post(
  '/password',
  csrf,
  wrap(async (req, res) => {
    const current = String(req.body.current || '');
    const next = String(req.body.password || '');
    const { rows } = await db.query('SELECT password_hash FROM admins WHERE id = $1', [req.session.admin.id]);
    if (!rows.length || !(await bcrypt.compare(current, rows[0].password_hash))) {
      flash(req, 'error', 'La contraseña actual no es correcta.');
    } else if (next.length < 8 || next !== req.body.password2) {
      flash(req, 'error', 'La nueva contraseña debe tener al menos 8 caracteres y coincidir en ambos campos.');
    } else {
      await db.query('UPDATE admins SET password_hash = $2 WHERE id = $1', [req.session.admin.id, await bcrypt.hash(next, 12)]);
      flash(req, 'ok', 'Contraseña actualizada.');
    }
    res.redirect('/admin/settings');
  })
);

router.post(
  '/admins',
  csrf,
  wrap(async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || password.length < 8) {
      flash(req, 'error', 'Escribe un correo válido y una contraseña de al menos 8 caracteres.');
    } else {
      const r = await db.query(
        'INSERT INTO admins (email, password_hash) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING',
        [email, await bcrypt.hash(password, 12)]
      );
      flash(req, r.rowCount ? 'ok' : 'error', r.rowCount ? 'Administrador agregado.' : 'Ese correo ya tiene acceso.');
    }
    res.redirect('/admin/settings');
  })
);

router.post(
  '/admins/:id/delete',
  csrf,
  wrap(async (req, res) => {
    if (parseInt(req.params.id, 10) === req.session.admin.id) {
      flash(req, 'error', 'No puedes eliminar tu propio acceso.');
    } else {
      await db.query('DELETE FROM admins WHERE id = $1', [req.params.id]);
      flash(req, 'ok', 'Administrador eliminado.');
    }
    res.redirect('/admin/settings');
  })
);

module.exports = router;
