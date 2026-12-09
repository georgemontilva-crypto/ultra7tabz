const { pool, query, getSettings } = require('./db');

const CODE_RE = /^[A-Z0-9]{4,40}$/;
const HEADER_WORDS = new Set(['CODE', 'CODES', 'CODIGO', 'CODIGOS', 'SERIAL', 'SERIALS']);

function normalize(raw) {
  return String(raw || '').toUpperCase().replace(/[\s-]/g, '');
}

// Lee un .txt/.csv: un código por línea (si hay varias columnas, se toma la primera).
function parseCodes(text) {
  const lines = String(text).replace(/^﻿/, '').split(/\r?\n/);
  const set = new Set();
  let total = 0;
  let invalid = 0;
  let dupInFile = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    const first = line.split(/[,;\t]/)[0].replace(/^"|"$/g, '');
    const code = normalize(first);
    if (total === 0 && HEADER_WORDS.has(code)) continue; // encabezado
    total++;
    if (!CODE_RE.test(code)) { invalid++; continue; }
    if (set.has(code)) { dupInFile++; continue; }
    set.add(code);
  }
  return { codes: [...set], total, invalid, dupInFile };
}

async function importCodes({ text, filename, label }) {
  const { codes, total, invalid, dupInFile } = parseCodes(text);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'INSERT INTO code_imports (filename, label, total_lines) VALUES ($1, $2, $3) RETURNING id',
      [filename || '', label || '', total]
    );
    const importId = rows[0].id;
    let inserted = 0;
    const CHUNK = 5000;
    for (let i = 0; i < codes.length; i += CHUNK) {
      const r = await client.query(
        `INSERT INTO codes (code, import_id)
         SELECT c, $2 FROM unnest($1::text[]) AS c
         ON CONFLICT (code) DO NOTHING`,
        [codes.slice(i, i + CHUNK), importId]
      );
      inserted += r.rowCount;
    }
    const duplicates = dupInFile + (codes.length - inserted);
    await client.query(
      'UPDATE code_imports SET inserted = $2, duplicates = $3, invalid = $4 WHERE id = $1',
      [importId, inserted, duplicates, invalid]
    );
    await client.query('COMMIT');
    return { importId, total, inserted, duplicates, invalid };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// Verificación pública. Devuelve { status, count, max, firstCheckedAt }.
// status: authentic | authentic_repeat | limit | blocked | not_found | invalid
async function verifyCode(raw, ip) {
  const code = normalize(raw);
  const settings = await getSettings();
  const max = settings.max_checks_num;
  let result;
  if (!CODE_RE.test(code)) {
    result = { status: 'invalid', max };
  } else {
    const { rows } = await query(
      `UPDATE codes
         SET check_count = check_count + 1,
             first_checked_at = COALESCE(first_checked_at, now()),
             last_checked_at = now()
       WHERE code = $1 AND NOT blocked AND check_count < $2
       RETURNING check_count, first_checked_at`,
      [code, max]
    );
    if (rows.length) {
      const count = rows[0].check_count;
      result = {
        status: count === 1 ? 'authentic' : 'authentic_repeat',
        count,
        max,
        firstCheckedAt: rows[0].first_checked_at,
      };
    } else {
      const { rows: ex } = await query('SELECT blocked, check_count, first_checked_at FROM codes WHERE code = $1', [code]);
      if (!ex.length) result = { status: 'not_found', max };
      else if (ex[0].blocked) result = { status: 'blocked', max };
      else result = { status: 'limit', count: ex[0].check_count, max, firstCheckedAt: ex[0].first_checked_at };
    }
  }
  await query('INSERT INTO verify_log (code, result, ip) VALUES ($1, $2, $3)', [code.slice(0, 64), result.status, ip || null]);
  return { code, ...result, supportEmail: settings.support_email };
}

module.exports = { normalize, parseCodes, importCodes, verifyCode, CODE_RE };
