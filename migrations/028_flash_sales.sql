-- ══════════════════════════════════════════════════════════════════════════
-- 028 — Flash Sale (sesi, item promo, ledger kuota)
-- ══════════════════════════════════════════════════════════════════════════
--
-- Prinsip utama:
--   - Harga normal TETAP di product_variants.sell_price. Flash Sale hanya
--     menyimpan harga promo terpisah (flash_price), tidak pernah menimpa
--     sell_price / markup / base_price.
--   - Kuota dikunci secara atomik lewat RPC reserve_flash_sale_item() dan
--     dikembalikan sekali saja lewat release_flash_sale_redemption().
--   - Sesi & item memakai soft delete (deleted_at) supaya histori order dan
--     redemption tidak rusak.
--
-- Jalankan di Supabase SQL Editor sebelum deploy backend.
-- ══════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS flash_sale_sessions (
  id          BIGSERIAL PRIMARY KEY,
  title       TEXT NOT NULL,
  start_at    TIMESTAMPTZ NOT NULL,
  end_at      TIMESTAMPTZ NOT NULL,
  is_active   BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at  TIMESTAMPTZ,
  CONSTRAINT flash_sale_sessions_time_check CHECK (end_at > start_at)
);

CREATE TABLE IF NOT EXISTS flash_sale_items (
  id          BIGSERIAL PRIMARY KEY,
  session_id  BIGINT NOT NULL REFERENCES flash_sale_sessions(id) ON DELETE CASCADE,
  product_id  BIGINT NOT NULL REFERENCES products(id),
  variant_id  BIGINT NOT NULL REFERENCES product_variants(id),
  flash_price INTEGER NOT NULL CHECK (flash_price >= 1000),
  quota       INTEGER NOT NULL CHECK (quota > 0),
  sold        INTEGER NOT NULL DEFAULT 0 CHECK (sold >= 0),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at  TIMESTAMPTZ
);

-- Tambahkan constraint sold <= quota secara terpisah dan idempoten. Nama lama
-- (flash_sale_items_sold_check) bentrok dengan nama otomatis constraint
-- kolom `sold >= 0`, jadi dipakai nama yang berbeda.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'flash_sale_items_sold_quota_check'
      AND conrelid = 'flash_sale_items'::regclass
  ) THEN
    ALTER TABLE flash_sale_items
      ADD CONSTRAINT flash_sale_items_sold_quota_check CHECK (sold <= quota);
  END IF;
END $$;

-- Satu varian hanya boleh muncul sekali (non-deleted) dalam satu sesi.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_flash_sale_items_session_variant_active
  ON flash_sale_items (session_id, variant_id)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_flash_sale_sessions_window
  ON flash_sale_sessions (is_active, start_at, end_at)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_flash_sale_items_session
  ON flash_sale_items (session_id)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_flash_sale_items_variant
  ON flash_sale_items (variant_id)
  WHERE deleted_at IS NULL;

-- Ledger kuota per order. Satu order hanya bisa memiliki satu reservasi.
-- status 'reserved' berarti kuota terpakai (menunggu bayar / sudah bayar);
-- status 'released' berarti kuota sudah dikembalikan (order batal/expired).
CREATE TABLE IF NOT EXISTS flash_sale_redemptions (
  id              BIGSERIAL PRIMARY KEY,
  order_id        TEXT NOT NULL UNIQUE,
  item_id         BIGINT NOT NULL REFERENCES flash_sale_items(id),
  session_id      BIGINT NOT NULL REFERENCES flash_sale_sessions(id),
  variant_id      BIGINT NOT NULL REFERENCES product_variants(id),
  flash_price     INTEGER NOT NULL,
  status          TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'released')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  released_at     TIMESTAMPTZ,
  release_reason  TEXT
);

CREATE INDEX IF NOT EXISTS idx_flash_sale_redemptions_item_status
  ON flash_sale_redemptions (item_id, status);

CREATE INDEX IF NOT EXISTS idx_flash_sale_redemptions_status
  ON flash_sale_redemptions (status, created_at);

-- ══════════════════════════════════════════════════════════════════════════
-- RPC: reserve_flash_sale_item
-- Mengunci baris item (FOR UPDATE), memvalidasi sesi masih live, harga belum
-- berubah, dan kuota tersedia, lalu menambah sold + mencatat redemption.
-- Idempoten untuk order_id yang sama (tidak menambah sold dua kali).
-- ══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION reserve_flash_sale_item(
  p_order_id TEXT,
  p_item_id BIGINT,
  p_flash_price INTEGER DEFAULT NULL
)
RETURNS JSON
LANGUAGE plpgsql
AS $$
DECLARE
  v_item flash_sale_items%ROWTYPE;
  v_session flash_sale_sessions%ROWTYPE;
  v_existing flash_sale_redemptions%ROWTYPE;
  v_now TIMESTAMPTZ := NOW();
BEGIN
  IF p_order_id IS NULL OR length(trim(p_order_id)) = 0 THEN
    RETURN json_build_object(
      'success', false,
      'code', 'ORDER_ID_REQUIRED',
      'message', 'Order ID wajib diisi.'
    );
  END IF;

  -- Idempotensi: order yang sudah punya reservasi tidak menambah kuota lagi.
  SELECT * INTO v_existing
  FROM flash_sale_redemptions
  WHERE order_id = p_order_id
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.status = 'reserved' THEN
      RETURN json_build_object(
        'success', true,
        'item_id', v_existing.item_id,
        'flash_price', v_existing.flash_price,
        'idempotent', true
      );
    END IF;

    RETURN json_build_object(
      'success', false,
      'code', 'ALREADY_RELEASED',
      'message', 'Reservasi Flash Sale untuk order ini sudah dilepas.'
    );
  END IF;

  SELECT * INTO v_item
  FROM flash_sale_items
  WHERE id = p_item_id AND deleted_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN json_build_object(
      'success', false,
      'code', 'ITEM_NOT_FOUND',
      'message', 'Item Flash Sale tidak ditemukan.'
    );
  END IF;

  SELECT * INTO v_session
  FROM flash_sale_sessions
  WHERE id = v_item.session_id AND deleted_at IS NULL;

  IF NOT FOUND OR v_session.is_active IS NOT TRUE THEN
    RETURN json_build_object(
      'success', false,
      'code', 'SESSION_INACTIVE',
      'message', 'Sesi Flash Sale sedang tidak aktif.'
    );
  END IF;

  IF v_now < v_session.start_at THEN
    RETURN json_build_object(
      'success', false,
      'code', 'SESSION_NOT_STARTED',
      'message', 'Sesi Flash Sale belum dimulai.'
    );
  END IF;

  IF v_now >= v_session.end_at THEN
    RETURN json_build_object(
      'success', false,
      'code', 'SESSION_ENDED',
      'message', 'Sesi Flash Sale sudah berakhir.'
    );
  END IF;

  IF p_flash_price IS NOT NULL AND v_item.flash_price <> p_flash_price THEN
    RETURN json_build_object(
      'success', false,
      'code', 'PRICE_CHANGED',
      'message', 'Harga Flash Sale telah berubah. Silakan refresh halaman.'
    );
  END IF;

  IF v_item.sold >= v_item.quota THEN
    RETURN json_build_object(
      'success', false,
      'code', 'SOLD_OUT',
      'message', 'Kuota Flash Sale sudah habis.'
    );
  END IF;

  UPDATE flash_sale_items
  SET sold = sold + 1, updated_at = v_now
  WHERE id = v_item.id;

  INSERT INTO flash_sale_redemptions (
    order_id, item_id, session_id, variant_id, flash_price, status, created_at
  ) VALUES (
    p_order_id, v_item.id, v_item.session_id, v_item.variant_id,
    v_item.flash_price, 'reserved', v_now
  );

  RETURN json_build_object(
    'success', true,
    'item_id', v_item.id,
    'flash_price', v_item.flash_price,
    'quota', v_item.quota,
    'sold', v_item.sold + 1
  );
EXCEPTION
  WHEN unique_violation THEN
    RETURN json_build_object(
      'success', false,
      'code', 'DUPLICATE_ORDER',
      'message', 'Order ini sudah memiliki reservasi Flash Sale.'
    );
END;
$$;

-- ══════════════════════════════════════════════════════════════════════════
-- RPC: release_flash_sale_redemption
-- Idempoten: hanya satu pemanggil yang berhasil mengubah status reserved ->
-- released dan mengurangi sold. Pemanggil berikutnya mengembalikan released
-- false tanpa mengurangi sold lagi.
-- ══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION release_flash_sale_redemption(
  p_order_id TEXT,
  p_reason TEXT DEFAULT NULL
)
RETURNS JSON
LANGUAGE plpgsql
AS $$
DECLARE
  v_item_id BIGINT;
BEGIN
  UPDATE flash_sale_redemptions
  SET status = 'released',
      released_at = NOW(),
      release_reason = p_reason
  WHERE order_id = p_order_id
    AND status = 'reserved'
  RETURNING item_id INTO v_item_id;

  IF v_item_id IS NULL THEN
    RETURN json_build_object('success', true, 'released', false);
  END IF;

  UPDATE flash_sale_items
  SET sold = GREATEST(sold - 1, 0),
      updated_at = NOW()
  WHERE id = v_item_id;

  RETURN json_build_object(
    'success', true,
    'released', true,
    'item_id', v_item_id
  );
END;
$$;

COMMENT ON TABLE flash_sale_sessions IS
  'Sesi/jadwal Flash Sale. Harga normal tetap di product_variants.sell_price.';
COMMENT ON TABLE flash_sale_items IS
  'Item promo per varian. flash_price terpisah dari harga normal; sold = kuota terpakai (reserved + terjual).';
COMMENT ON TABLE flash_sale_redemptions IS
  'Ledger reservasi kuota Flash Sale per order. status released mengembalikan kuota sekali saja.';

-- ══════════════════════════════════════════════════════════════════════════
-- Verifikasi cepat (opsional):
--   SELECT tablename FROM pg_tables
--   WHERE tablename LIKE 'flash_sale%';
--   SELECT proname FROM pg_proc
--   WHERE proname IN ('reserve_flash_sale_item', 'release_flash_sale_redemption');
-- ══════════════════════════════════════════════════════════════════════════
