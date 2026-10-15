import fs from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';

const { Client } = pg;
const databaseUrl = process.env.DATABASE_URL || process.env.RAILWAY_DATABASE_URL;
const jsonPath = process.env.KOREA_RULES_JSON_PATH
  || path.join('scripts', 'scraper', 'korea_klri_rules.json');

if (!databaseUrl) {
  console.error('Set DATABASE_URL atau RAILWAY_DATABASE_URL terlebih dahulu.');
  process.exit(1);
}

const items = JSON.parse(await fs.readFile(jsonPath, 'utf8'));
const rows = items.filter((item) => item.rule_code && item.title);
const isLocal = /(?:localhost|127\.0\.0\.1|postgres):\d*\//i.test(databaseUrl);
const client = new Client({
  connectionString: databaseUrl,
  ssl: isLocal ? false : { rejectUnauthorized: false },
});

console.log(`Korea KLRI JSON: ${items.length} items`);
console.log(`Importable: ${rows.length} items`);
await client.connect();

let imported = 0;
let failed = 0;
for (const item of rows) {
  try {
    await client.query(
      `INSERT INTO rules (
        rule_code, title, regime, category, content, derived_rules, is_active,
        publish_date, source, source_url, pdf_url, download_count, view_count,
        confidence_score, processed_at, processed_by, processing_method,
        created_at, updated_at
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,NOW(),NOW()
      )
      ON CONFLICT (rule_code) DO UPDATE SET
        title = EXCLUDED.title,
        regime = EXCLUDED.regime,
        category = EXCLUDED.category,
        content = EXCLUDED.content,
        derived_rules = EXCLUDED.derived_rules,
        is_active = EXCLUDED.is_active,
        publish_date = EXCLUDED.publish_date,
        source = EXCLUDED.source,
        source_url = EXCLUDED.source_url,
        confidence_score = EXCLUDED.confidence_score,
        processed_at = EXCLUDED.processed_at,
        processed_by = EXCLUDED.processed_by,
        processing_method = EXCLUDED.processing_method,
        updated_at = NOW()`,
      [
        item.rule_code,
        String(item.title).slice(0, 500),
        item.regime || 'Korea Selatan',
        String(item.category || 'Produk Hukum Korea Selatan').slice(0, 50),
        item.content || item.title,
        JSON.stringify(item.source_metadata || {}),
        item.is_active !== false,
        item.publish_date || null,
        item.source || 'elaw.klri.re.kr',
        item.source_url || null,
        item.pdf_url || null,
        Number(item.download_count || 0),
        Number(item.view_count || 0),
        Number(item.confidence_score || 1),
        item.processed_at || new Date().toISOString(),
        item.processed_by || 'scraper-korea-klri-v1',
        item.processing_method || 'klri-eng-html',
      ],
    );
    imported += 1;
  } catch (err) {
    failed += 1;
    console.error(`Gagal ${item.rule_code} (${String(item.content || '').length} chars): ${err.message}`);
  }
  const done = imported + failed;
  if (done % 100 === 0 || done === rows.length) {
    console.log(`Imported ${done}/${rows.length} (ok: ${imported}, gagal: ${failed})`);
  }
}

if (failed > 0) {
  console.log(`Selesai dengan ${failed} gagal. Jalankan ulang untuk retry (upsert idempoten).`);
}

const count = await client.query(
  "SELECT COUNT(*)::int AS count FROM rules WHERE source = 'elaw.klri.re.kr'",
);
console.log(`Korea KLRI rules in database: ${count.rows[0].count}`);
await client.end();
