# Store Backend

Backend untuk NoxariaNet Store — Express 5 + Supabase (Postgres + Storage + Realtime).
Entry point: `server.js`.

## Ringkasan Cara Kerja

- `server.js` merangkai middleware, route, cron job, dan error handler.
  Di Vercel app hanya di-`export` (platform yang memanggil); di VPS/PM2 app
  memanggil `app.listen()` sendiri.
- Semua data (produk, order, testimonial, settings, user) disimpan di Supabase.
- Alur order: `POST /api/payments/create` → pembayaran QRIS → webhook/polling
  konfirmasi pembayaran → fulfillment otomatis ke vendor → status order berubah.
- Gateway pembayaran dipilih dari setting `payment_gateway` (default **DYQRIS**;
  mendukung `sekalipay` dan `fincloud`). FinCloud memakai Deposit Dynamic QRIS
  (`FINCLOUD_API_KEY`, cek status via polling, tanpa webhook).
- Backend **tidak** mengirim pesan WhatsApp langsung — notifikasi lewat bot
  terpisah di `../bot-noxarianet` (Order + tiket baru, via Supabase Realtime).
  Backend tetap berfungsi tanpa bot.

## Setup

```bash
npm install
cp .env.example .env   # isi SUPABASE_URL, SUPABASE_KEY, JWT_SECRET, dst.
npm start              # port 3000 (atau PORT)
```

`.env.example` adalah sumber kebenaran env vars — tambahkan variabel baru di sana
saat menambah konfigurasi.

## Perintah

| Perintah | Keterangan |
|---|---|
| `npm start` | Jalankan server |
| `npm test` | Test suite (`node --test test/*.test.js`) |
| `RUN_DB_TESTS=1 npm test` | Termasuk live-DB tests (read-only, memakai Supabase di `.env`) |
| `npm run seed:admin` | Buat/update akun admin di Supabase |

## Endpoint Penting

Publik:
- `POST /api/payments/create` — buat order + invoice pembayaran (guest atau user)
- `GET /api/payments/status/:orderId` — cek status pembayaran
- `GET /api/products` · `GET /api/services` · `GET /api/home` · `GET /api/testimonials` · `GET /api/settings`
- `POST /api/auth/register` + `/auth/register/verify` — registrasi 2 langkah (OTP email)
- `POST /api/auth/login` — login customer web
- `GET/POST /api/tickets[...]` — tiket bantuan CS (guest pakai `X-Ticket-Token` / `?token=`)
- `POST /api/webhooks/*` — callback payment gateway (mounted sebelum `express.json()`, body mentah untuk verifikasi signature)

Admin (`Authorization: Bearer <admin token>`; `POST /api/admin/login` untuk mendapatkan token):
- `GET /api/orders` — daftar order · `PUT /api/orders/:id` · `DELETE /api/orders/:id` · `GET /api/orders/stats`
- `PUT /api/settings/:key` — update setting
- `/api/admin/*` — manajemen produk, user, saldo, tiket, statistik

## Setting: Wajib Validasi Akun

Saklar di dashboard admin → **Wajib Validasi Akun**. Kalau endpoint validasi provider
sedang gangguan, matikan agar transaksi tetap jalan.

| Key | Arti |
|---|---|
| `mandatory_validation` | Saklar master, berlaku untuk semua channel (default `true`) |
| `mandatory_validation_web` | Override channel web (`false` = web tidak wajib cek ID) |
| `mandatory_validation_app` | Override channel app (`false` = app tidak wajib cek ID) |

Aturan efektif per channel: master harus ON **dan** override channel (bila ada) tidak boleh OFF.
Override yang belum diisi = ikut master. Nilai rusak/gagal dibaca = validasi tetap wajib (fail-safe).

Contoh "disable wajib validasi id untuk web": `mandatory_validation=true` +
`mandatory_validation_web=false` → website tidak mewajibkan cek ID, aplikasi Android tetap mewajibkannya.
Nomor tujuan dan formatnya tetap divalidasi lokal di semua channel.

## Database

- Migrasi SQL bernomor ada di `migrations/` (sampai `023_mobile_app.sql`).
  **Tidak ada migration runner** — jalankan manual via Supabase SQL editor.
  Jangan renumber/rename file yang sudah diterapkan.

## Skrip Tambahan (`utils/`)

- `seed-admin.js` — dipanggil via `npm run seed:admin`
- `seed-website-service.js` — seed layanan jasa website
- `add_games.js` — tambah produk demo/game ke Supabase
- `check_db.js` — cek koneksi Supabase
- `migrate.js` — skrip arsip migrasi data lama dari `data/db.json` (sudah tidak dipakai rutin)
- `test_cors.js` / `test_post.js` — skrip manual lama; gunakan `npm test` sebagai gantinya

## Deploy

- **Production sekarang di VPS**: Cloudflare → Nginx → PM2 (`npm start`).
  Pastikan Nginx mengembalikan IP pengunjung asli (`real_ip_header CF-Connecting-IP`
  + `set_real_ip_from` range Cloudflare) dan origin hanya menerima koneksi dari
  Cloudflare/Nginx.
- Hanya PM2 instance 0 yang menjalankan node-cron; matikan dengan `CRON_ENABLED=false`.
  Rate limit `express-rate-limit` memakai store in-memory per proses — kalau PM2
  cluster, batas efektif dikali jumlah worker (gunakan Redis store bila perlu).
- `vercel.json` masih ada untuk deploy serverless legacy. **Cron tidak jalan di
  Vercel**; scheduler eksternal diperlukan untuk payment polling.
- Cache edge (opsional, sangat membantu saat traffic ramai): cache GET publik
  `/api/mobile/config`, `/api/mobile/home`, `/api/mobile/products*`,
  `/api/products*`, `/api/home` selama 30–60 detik. **Jangan** cache
  `/api/mobile/me`, `/orders`, `/balance`, `/devices`, `/payments`, `/tickets`.
