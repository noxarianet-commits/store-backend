/**
 * Harga modal (COGS) yang disimpan ke orders.base_price saat checkout.
 *
 * - Varian open denom: vendor menagih sesuai nominal, jadi modal = provider_qty.
 * - Varian biasa: modal = product_variants.base_price.
 *
 * Mengembalikan null bila data tidak tersedia (mis. order lama/manual), supaya
 * laporan harian bisa fallback ke estimasi katalog alih-alih menganggap modal 0.
 */
function resolveOrderBasePrice(variant, providerQty) {
    if (variant?.provider_meta?.open_denom) {
        const qty = Number(providerQty);
        return Number.isFinite(qty) && qty > 0 ? qty : null;
    }

    const basePrice = Number(variant?.base_price);
    return Number.isFinite(basePrice) ? basePrice : null;
}

/**
 * Harga modal order tagihan (postpaid).
 *
 * Pelanggan membayar `bill_amount + admin_fee`; vendor menagih
 * `bill_amount - commission + vendor_fee`. Selisihnya adalah laba kotor.
 * Nilai ini disimpan ke orders.base_price supaya laporan tidak menganggap
 * seluruh nominal tagihan sebagai laba.
 */
function resolveBillBasePrice(variant, billAmount) {
    const amount = Number(billAmount);
    if (!Number.isFinite(amount) || amount <= 0) return null;

    const meta = variant?.provider_meta || {};
    const commission = Math.max(0, parseInt(meta.commission || 0, 10) || 0);
    const vendorFee = Math.max(0, parseInt(meta.vendor_fee || 0, 10) || 0);

    return Math.max(0, amount - commission + vendorFee);
}

module.exports = { resolveOrderBasePrice, resolveBillBasePrice };
