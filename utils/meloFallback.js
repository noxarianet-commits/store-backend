/**
 * Helpers for Melo same-nominal SKU fallback.
 *
 * Melo sells one nominal through many SKU codes (routes). The catalog only
 * shows one visible SKU per nominal, but vendor-side status can change during
 * the day (the full sync runs once daily), so a checkout or an in-flight order
 * can hit a SKU that is inactive at Melo even though our DB still marks it
 * active. These helpers pick the next usable SKU with the same nominal and
 * classify vendor errors that are safe to fail over.
 */

const POTONGAN_TYPE_RE = /^potongan\b/i;

// SKUs rejected by Melo as unavailable are skipped for a short window so the
// same request/process does not immediately retry them before the next sync
// (or before an admin/successful fallback updates visibility).
const RUNTIME_BLOCK_TTL_MS = 30 * 60 * 1000;
const runtimeBlockedUntil = new Map();

function parseNominalValue(name) {
    const digits = String(name || '').replace(/\D/g, '');
    if (!digits) return 0;
    const value = parseInt(digits, 10);
    return Number.isFinite(value) ? value : 0;
}

function isPotonganVariant(variant) {
    const typeName = variant?.metadata?.type_name || variant?.provider_meta?.type_name || '';
    if (POTONGAN_TYPE_RE.test(String(typeName).trim())) return true;
    return POTONGAN_TYPE_RE.test(String(variant?.name || '').trim());
}

/**
 * Replacement cost used for the no-loss guard: customer pays the old displayed
 * price, so the replacement is only eligible while its base cost fits inside
 * that price (base_price <= paid price).
 */
function variantCost(variant) {
    const base = Number(variant?.base_price);
    if (Number.isFinite(base) && base > 0) return base;
    const sell = Number(variant?.sell_price);
    if (Number.isFinite(sell) && sell > 0) return sell;
    return Infinity;
}

function markMeloSkuUnavailable(sku, ttlMs = RUNTIME_BLOCK_TTL_MS) {
    const key = String(sku || '').trim();
    if (!key) return;
    runtimeBlockedUntil.set(key, Date.now() + Math.max(0, ttlMs));
}

function isMeloSkuRuntimeBlocked(sku, now = Date.now()) {
    const key = String(sku || '').trim();
    if (!key) return false;
    const until = runtimeBlockedUntil.get(key);
    if (!until) return false;
    if (until <= now) {
        runtimeBlockedUntil.delete(key);
        return false;
    }
    return true;
}

function clearMeloRuntimeBlock(sku) {
    if (sku === undefined) {
        runtimeBlockedUntil.clear();
        return;
    }
    runtimeBlockedUntil.delete(String(sku || '').trim());
}

function compareCandidate(a, b) {
    const costA = variantCost(a);
    const costB = variantCost(b);
    if (costA !== costB) return costA - costB;
    const sellA = Number(a.sell_price) || 0;
    const sellB = Number(b.sell_price) || 0;
    if (sellA !== sellB) return sellA - sellB;
    return String(a.vendor_variant_id).localeCompare(String(b.vendor_variant_id));
}

/**
 * Active, non-Potongan sibling SKUs for one nominal in the same Melo product.
 * Hidden SKUs are included on purpose: non-winning routes are hidden from the
 * catalog but remain sellable and are exactly the backup pool.
 *
 * @returns {Promise<{data: Array, error: object|null}>}
 */
async function findMeloNominalFallbackCandidates(db, {
    productId,
    nominalValue,
    excludeVariantIds = [],
    excludeInternalIds = [],
    includeRuntimeBlocked = false,
    limit = 20,
} = {}) {
    const nominal = Number(nominalValue);
    if (!productId || !Number.isFinite(nominal) || nominal <= 0) {
        return { data: [], error: null };
    }

    const { data, error } = await db
        .from('product_variants')
        .select('*')
        .eq('product_id', productId)
        .eq('is_active', true)
        .eq('provider_meta->>nominal_value', String(nominal));

    if (error) return { data: [], error };

    const excluded = new Set([
        ...excludeVariantIds.map(v => String(v)),
        ...excludeInternalIds.map(v => String(v)),
    ]);

    const candidates = (data || [])
        .filter(v => v && v.vendor_variant_id)
        .filter(v => v.is_active !== false)
        .filter(v => !isPotonganVariant(v))
        .filter(v => !excluded.has(String(v.vendor_variant_id)) && !excluded.has(String(v.id)))
        .filter(v => includeRuntimeBlocked || !isMeloSkuRuntimeBlocked(v.vendor_variant_id))
        .sort(compareCandidate)
        .slice(0, limit);

    return { data: candidates, error: null };
}

const SKU_UNAVAILABLE_CODE_RE = /(?:SKU|PRODUK|PRODUCT|LAYANAN|SERVICE|ITEM)[_\-\s]?(?:INACTIVE|NONACTIVE|NON_ACTIVE|NOT_ACTIVE|DISABLED|UNAVAILABLE|OFF|CLOSED|GANGGUAN|MAINTENANCE)/i;
const SKU_UNAVAILABLE_MSG_RE = /\b(?:sku|produk|product|layanan|service|item|varian)\b[^\n]{0,60}\b(?:tidak\s+aktif|non[\s-]?aktif|inactive|disabled|tidak\s+tersedia|unavailable|gangguan|maintenance|ditutup|closed|tidak\s+bisa\s+(?:dibeli|digunakan|dipesan))\b/i;
const SKU_NOT_FOUND_RE = /\b(?:sku|produk|product)\b[^\n]{0,30}\b(?:not\s+found|tidak\s+ditemukan)\b/i;
// Errors that are about the buyer/target or vendor balance, never a SKU
// availability issue. Retrying another SKU for these would just fail again.
const NON_SKU_ERROR_RE = /\b(?:nomor|msisdn|phone|telepon|tujuan|customer[_\s]?target|saldo|balance|tidak\s+cukup|insufficient|kekurangan)\b/i;

function flattenErrorText(value) {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(flattenErrorText).join(' ');
    if (typeof value === 'object') return Object.values(value).map(flattenErrorText).join(' ');
    return String(value);
}

/**
 * True when a Melo createOrder result means the chosen SKU/product route is
 * inactive/unavailable and another same-nominal SKU is worth trying.
 */
function isMeloSkuUnavailableError(result) {
    if (!result || result.success) return false;

    const parts = [
        result.error_code,
        result.message,
        result.data?.error_code,
        result.data?.message,
        result.errors,
    ].map(flattenErrorText).filter(Boolean);

    const text = parts.join(' | ');
    if (!text) return false;
    if (NON_SKU_ERROR_RE.test(text)) return false;

    return SKU_UNAVAILABLE_CODE_RE.test(text)
        || SKU_UNAVAILABLE_MSG_RE.test(text)
        || SKU_NOT_FOUND_RE.test(text);
}

/**
 * Sync-time repair for Melo visibility: if a nominal has active non-Potongan
 * SKUs but none of them is visible (because the previous visible winner went
 * inactive and existing is_hidden flags are preserved), promote the cheapest
 * active one. Also hides rows that became inactive. An admin's still-active
 * visible override is left untouched.
 *
 * Mutates `variantRows` (the rows about to be upserted) and returns count.
 */
function repairMeloVariantVisibility(variantRows) {
    let repaired = 0;
    const groups = new Map();

    for (const row of variantRows || []) {
        if (!row || row.vendor_variant_id === undefined || row.vendor_variant_id === null) continue;
        const nominal = row.provider_meta?.nominal_value;
        if (!nominal) continue;
        const key = `${row.product_id}:${nominal}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
    }

    for (const group of groups.values()) {
        for (const row of group) {
            if (row.is_active === false && row.is_hidden !== true) {
                row.is_hidden = true;
                repaired++;
            }
        }

        const activeValid = group
            .filter(row => row.is_active !== false && !isPotonganVariant(row))
            .sort(compareCandidate);
        if (activeValid.length === 0) continue;
        if (activeValid.some(row => row.is_hidden !== true)) continue;

        activeValid[0].is_hidden = false;
        repaired++;
    }

    return repaired;
}

module.exports = {
    parseNominalValue,
    isPotonganVariant,
    variantCost,
    findMeloNominalFallbackCandidates,
    isMeloSkuUnavailableError,
    markMeloSkuUnavailable,
    isMeloSkuRuntimeBlocked,
    clearMeloRuntimeBlock,
    repairMeloVariantVisibility,
};
