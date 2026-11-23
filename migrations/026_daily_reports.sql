-- ══════════════════════════════════════════════════════════════════════════
-- 026 — Laporan Harian (Daily Report)
-- ══════════════════════════════════════════════════════════════════════════
--
-- Satu baris = satu tanggal (report_date UNIQUE). Laporan di-generate dari
-- tabel `orders` + `products` oleh services/dailyReportService.js:
--   - cron 00:05 WIB membuat/memfinalkan laporan hari sebelumnya otomatis
--   - admin bisa regenerate lewat POST /api/admin/reports/daily/generate
--   - GET /api/admin/reports/daily?date=YYYY-MM-DD membuat laporan jika
--     belum ada (idempoten, tidak menimpa laporan yang sudah ada)
--
-- SEMANTIK METRIK
--   total_orders     — semua order pada tanggal tersebut
--   completed_orders — order dengan status 'COMPLETED'
--   revenue          — omzet: Σ price order COMPLETED, fallback pg_total
--                      bila price 0/kosong (order gateway)
--   refunded         — Σ uang yang benar-benar kembali: order REFUNDED dan
--                      CANCELLED dengan account_details.refund_intent
--                      ('cancelled'). CANCELLED karena kedaluwarsa/belum
--                      dibayar TIDAK dihitung refund
--   total_profit     — laba: revenue − Σ orders.base_price (modal yang
--                      disimpan saat checkout, migration 027). Order lama
--                      yang base_price-nya NULL di-fallback ke product_variants
--                      (nama produk+varian → vendor_variant_id → rata-rata
--                      produk; 0 bila produk tidak ditemukan)
--   breakdown        — JSONB: by_status, by_payment_type, top_products,
--                      base_cost_estimate, refunded_orders
--
-- report_date memakai tanggal WIB (Asia/Jakarta, UTC+7), sehingga laporan
-- 2026-11-22 mencakup 2026-11-21T17:00:00Z s/d 2026-11-22T17:00:00Z.
-- Regenerate memakai UPSERT per report_date (bukan baris baru) supaya
-- riwayat tetap satu baris per hari.
-- ══════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS daily_reports (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    report_date      DATE NOT NULL,
    status           TEXT NOT NULL DEFAULT 'generated'
                     CHECK (status IN ('generated', 'regenerated')),
    total_orders     INTEGER NOT NULL DEFAULT 0,
    completed_orders INTEGER NOT NULL DEFAULT 0,
    revenue          INTEGER NOT NULL DEFAULT 0,
    refunded         INTEGER NOT NULL DEFAULT 0,
    total_profit     INTEGER NOT NULL DEFAULT 0,
    breakdown        JSONB NOT NULL DEFAULT '{}'::jsonb,
    generated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    generated_by     TEXT,
    CONSTRAINT daily_reports_report_date_key UNIQUE (report_date)
);

CREATE INDEX IF NOT EXISTS idx_daily_reports_date
    ON daily_reports (report_date DESC);

COMMENT ON TABLE daily_reports IS
    'Laporan harian agregat order: transaksi, omzet, refund, estimasi laba, dan breakdown per status/metode bayar/produk.';
COMMENT ON COLUMN daily_reports.report_date IS
    'Tanggal laporan (kalender WIB/Asia/Jakarta, UTC+7). Satu laporan per tanggal; regenerate memakai UPSERT (ON CONFLICT report_date).';
COMMENT ON COLUMN daily_reports.status IS
    'generated = dibuat pertama kali; regenerated = dibuat ulang paksa oleh admin.';
COMMENT ON COLUMN daily_reports.revenue IS
    'Omzet order COMPLETED: Σ price, fallback pg_total bila price 0/kosong.';
COMMENT ON COLUMN daily_reports.refunded IS
    'Σ uang yang benar-benar kembali: REFUNDED + CANCELLED dengan refund_intent=cancelled. CANCELLED kedaluwarsa/belum dibayar tidak dihitung.';
COMMENT ON COLUMN daily_reports.total_profit IS
    'Laba = revenue − Σ orders.base_price (modal saat checkout). Order lama NULL fallback ke product_variants (nama produk+varian → vendor_variant_id → rata-rata produk).';
COMMENT ON COLUMN daily_reports.breakdown IS
    'Detail JSONB: { by_status, by_payment_type, top_products, base_cost_estimate, refunded_orders }.';
COMMENT ON COLUMN daily_reports.generated_by IS
    'id admin yang memicu generate manual, atau penanda backfill sistem. NULL bila dibuat cron/endpoint GET otomatis.';

-- ══════════════════════════════════════════════════════════════════════════
-- DONE. Jalankan migrasi ini di Supabase SQL Editor sebelum deploy backend.
-- Verifikasi setelah dijalankan:
--   SELECT column_name, data_type FROM information_schema.columns
--   WHERE table_name = 'daily_reports' ORDER BY ordinal_position;
-- ══════════════════════════════════════════════════════════════════════════
