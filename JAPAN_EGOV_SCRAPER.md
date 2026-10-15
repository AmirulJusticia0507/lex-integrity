# Scraper Produk Hukum Jepang

Integrasi ini mengambil produk hukum dari **e-Gov Laws**, sumber resmi Pemerintah Jepang. API Version 1 tidak membutuhkan API key dan mengembalikan metadata serta teks hukum dalam XML.

Sumber resmi:

- Daftar hukum: `https://laws.e-gov.go.jp/api/1/lawlists/{category}`
- Teks hukum: `https://laws.e-gov.go.jp/api/1/lawdata/{law_id}`
- Dokumentasi: `https://laws.e-gov.go.jp/docs/law-data-basic/8529371-law-api-v1/`

## Kategori

| Kode | Isi |
| --- | --- |
| `1` | Seluruh produk hukum Jepang |
| `2` | Konstitusi dan undang-undang |
| `3` | Keputusan kabinet dan dekret kekaisaran |
| `4` | Peraturan kementerian dan peraturan lainnya |

Mulai dari kategori `2` agar jumlah permintaan tetap terkontrol. Saat panduan ini dibuat, endpoint tersebut mengembalikan sekitar 2.103 produk hukum aktif.

## Uji scraper

Ambil tiga produk hukum beserta teks lengkapnya:

```powershell
npm run scrape:japan -- --limit 3 --output-json scripts/scraper/japan_egov_test.json
```

Ambil seluruh metadata kategori `2` dengan satu permintaan daftar:

```powershell
npm run scrape:japan -- --category 2 --metadata-only
```

Ambil seluruh teks hukum kategori `2`:

```powershell
npm run scrape:japan -- --category 2 --delay 0.25
```

Jika file metadata sudah tersedia, lanjutkan dan lengkapi teks tanpa mengulang hukum yang telah selesai:

```powershell
npm run scrape:japan -- --category 2 --delay 0.25 --resume
```

Output bawaan berada di `scripts/scraper/japan_egov_rules.json`. File hasil scraper sengaja tidak disimpan dalam Git.

## Impor ke PostgreSQL lokal

PowerShell:

```powershell
$env:DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5432/lex_integrity"
npm run import:japan
```

Command Prompt:

```bat
set "DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/lex_integrity"
npm run import:japan
```

Importer memakai `rule_code` dengan pola `JP-EGOV-{law_id}` dan `ON CONFLICT DO UPDATE`, sehingga perintah aman dijalankan ulang tanpa membuat duplikat.

Verifikasi:

```sql
SELECT COUNT(*) FROM rules WHERE source = 'laws.e-gov.go.jp';
```

## Impor ke database eksternal

Gunakan URL publik PostgreSQL, bukan hostname internal penyedia cloud:

```powershell
$env:DATABASE_URL="postgresql://USER:PASSWORD@PUBLIC_HOST:PORT/DATABASE"
npm run import:japan
```

Jangan memasukkan URL database, `.env`, hasil JSON, atau file `.dump` ke Git. Teks dari e-Gov berbahasa Jepang; terjemahan otomatis sebaiknya disimpan sebagai data turunan dan tidak menggantikan teks resmi.
