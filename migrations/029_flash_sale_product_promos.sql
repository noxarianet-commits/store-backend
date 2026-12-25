-- ══════════════════════════════════════════════════════════════════════════
-- 029 — Flash Sale Promo Produk (semua varian, tanpa kuota)
-- ══════════════════════════════════════════════════════════════════════════
--
-- Prinsip utama:
--   - Harga normal TETAP di product_variants.sell_price. Promo produk hanya
--     menyimpan markup promo terpisah; harga promo tiap varian dihitung live
--     sebagai Math.ceil(base_price + promo_markup).
--   - Tanpa kuota / unlimited: tidak ada reservasi atau redemption, jadi
--     tidak menyentuh flash_sale_items / flash_sale_redemptions / RPC 028.
--   - Promo terikat sesi Flash Sale (flash_sale_sessions) yang sudah ada dan
--     memakai soft delete (deleted_at).
--
-- Jalankan di Supabase SQL Editor sebelum deploy backend.
-- ══════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS flash_sale_product_promos (
  id           BIGSERIAL PRIMARY KEY,
  session_id   BIGINT NOT NULL REFERENCES flash_sale_sessions(id) ON DELETE CASCADE,
  product_id   BIGINT NOT NULL REFERENCES products(id),
  promo_markup INTEGER NOT NULL CHECK (promo_markup >= 0),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at   TIMESTAMPTZ
);

-- Satu produk hanya boleh punya satu promo produk aktif dalam satu sesi.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_flash_sale_product_promos_session_product_active
  ON flash_sale_product_promos (session_id, product_id)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_flash_sale_product_promos_session
  ON flash_sale_product_promos (session_id)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_flash_sale_product_promos_product
  ON flash_sale_product_promos (product_id)
  WHERE deleted_at IS NULL;

COMMENT ON TABLE flash_sale_product_promos IS
  'Promo semua varian produk di sesi Flash Sale. Harga promo = base_price + promo_markup (dihitung live); tanpa kuota.';

-- ══════════════════════════════════════════════════════════════════════════
-- Verifikasi cepat (opsional):
--   SELECT tablename FROM pg_tables
--   WHERE tablename = 'flash_sale_product_promos';
-- ══════════════════════════════════════════════════════════════════════════
