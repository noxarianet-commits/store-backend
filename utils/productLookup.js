const { toBigIntId } = require('./dbIds');

/**
 * Execute a Supabase select and return at most one row.
 *
 * `.maybeSingle()` is deliberately not used: vendor_variant_id is only unique
 * per product, and external_id is only unique per vendor. A filter can
 * therefore match more than one row; `.limit(1)` gives deterministic
 * "first row" behaviour without turning a duplicate into a 406/PGRST116 error.
 *
 * @param {any} query Supabase query builder
 * @returns {Promise<{data: object|null, error: object|null}>}
 */
async function firstRow(query) {
    const { data, error } = await query.limit(1);
    return { data: data?.[0] ?? null, error: error || null };
}

/**
 * Resolve a public variant identifier.
 *
 * Public product payloads expose product_variants.vendor_variant_id as `id`
 * (TEXT). Internal product_variants.id (BIGINT) is only a fallback for
 * backwards-compatible callers that still send a database ID.
 *
 * The TEXT lookup runs first so values like "SHP60" never reach a BIGINT
 * comparison.
 *
 * @param {any} db Supabase client
 * @param {unknown} value
 * @param {string} columns
 * @returns {Promise<{data: object|null, error: object|null}>}
 */
async function findVariantByPublicId(db, value, columns) {
    const key = String(value ?? '').trim();
    if (!key) return { data: null, error: null };

    const byVendorId = await firstRow(
        db.from('product_variants').select(columns).eq('vendor_variant_id', key)
    );
    if (byVendorId.error || byVendorId.data) return byVendorId;

    const internalId = toBigIntId(key);
    if (!internalId) return { data: null, error: null };

    return firstRow(
        db.from('product_variants').select(columns).eq('id', internalId)
    );
}

/**
 * Resolve a product from either its internal BIGINT id or its external TEXT id.
 *
 * Numeric input is attempted as the internal ID first (preserves the old
 * behaviour), then falls back to external_id. Non-numeric input only queries
 * external_id, which is the important fix for values like "SHP60".
 *
 * @param {any} db Supabase client
 * @param {unknown} value
 * @param {string} columns
 * @returns {Promise<{data: object|null, error: object|null}>}
 */
async function findProductByAnyId(db, value, columns) {
    const key = String(value ?? '').trim();
    if (!key) return { data: null, error: null };

    const internalId = toBigIntId(key);
    if (internalId) {
        const byId = await firstRow(
            db.from('products').select(columns).eq('id', internalId)
        );
        if (byId.error || byId.data) return byId;
    }

    return firstRow(
        db.from('products').select(columns).eq('external_id', key)
    );
}

async function findProductByExternalId(db, value, columns) {
    const key = String(value ?? '').trim();
    if (!key) return { data: null, error: null };
    return firstRow(db.from('products').select(columns).eq('external_id', key));
}

/**
 * Resolve a variant scoped to one product. Used by admin endpoints where the
 * route contains both productId and variantId.
 *
 * @param {any} db Supabase client
 * @param {unknown} productId
 * @param {unknown} variantId
 * @param {string} columns
 * @returns {Promise<{data: object|null, error: object|null}>}
 */
async function findVariantInProduct(db, productId, variantId, columns) {
    const internalProductId = toBigIntId(productId);
    const key = String(variantId ?? '').trim();
    if (!internalProductId || !key) return { data: null, error: null };

    const byVendorId = await firstRow(
        db.from('product_variants')
            .select(columns)
            .eq('product_id', internalProductId)
            .eq('vendor_variant_id', key)
    );
    if (byVendorId.error || byVendorId.data) return byVendorId;

    const internalVariantId = toBigIntId(key);
    if (!internalVariantId) return { data: null, error: null };

    return firstRow(
        db.from('product_variants')
            .select(columns)
            .eq('product_id', internalProductId)
            .eq('id', internalVariantId)
    );
}

/**
 * Resolve the variant a checkout is buying, without trusting the embedded
 * `product_variants` list: PostgREST caps embedded rows (1000), which
 * silently truncates large catalogs (e.g. a 3.640-SKU Melo product), so a
 * variant past the cap would look "not found" even for a correct product.
 *
 * Order: embedded hit → direct lookup inside the resolved product →
 * global lookup by variant id, resolving the variant's real product when
 * the caller sent a different product (stale client state, server switch).
 *
 * @returns {Promise<{product: object|null, variant: object|null, error?: object}>}
 *   `product` is the product that actually owns the variant when the
 *   global fallback had to switch products; callers must re-run their
 *   product guards (active/channel/postpaid) when it differs.
 */
async function resolveCheckoutVariant(db, product, { variantId, sku, variantName } = {}) {
    const target = String(variantId || sku || '').trim();
    const skuKey = String(sku || '').trim();
    const hasIdentifier = Boolean(target || skuKey);

    // Identifier match is exact. variant_name must never win over an explicit
    // SKU: Melo (and similar grouped catalogs) expose dozens of routes with
    // the same display name ("Rp. 14.000"), so name matching could silently
    // pick an unrelated hidden SKU and break pricing/fallback decisions.
    const matchesIdentifier = (v) => {
        if (!v) return false;
        if (target && (
            String(v.vendor_variant_id ?? '') === target ||
            String(v.id ?? '') === target ||
            String(v.metadata?.sku ?? '') === target
        )) return true;
        if (skuKey && (
            String(v.metadata?.sku ?? '') === skuKey ||
            String(v.vendor_variant_id ?? '') === skuKey
        )) return true;
        return false;
    };
    const matchesName = (v) => Boolean(v && variantName && v.name === variantName);
    const matchesTarget = hasIdentifier ? matchesIdentifier : matchesName;

    let variant = (product?.product_variants || []).find(matchesTarget) || null;
    if (!variant && Array.isArray(product?.variants)) {
        variant = product.variants.find(matchesTarget) || null;
    }
    if (variant) return { product, variant };

    // Explicit identifiers only from here on; a name-only match would be
    // ambiguous for grouped variants.
    const lookupKeys = hasIdentifier
        ? [target, skuKey].filter((key, index, arr) => key && arr.indexOf(key) === index)
        : [];

    // Direct lookup inside the resolved product (embedded list may be capped).
    if (product?.id && lookupKeys.length > 0) {
        for (const key of lookupKeys) {
            const inProduct = await findVariantInProduct(db, product.id, key, '*');
            if (inProduct.error) return { product, variant: null, error: inProduct.error };
            if (inProduct.data) return { product, variant: inProduct.data };
        }
    }

    // Global fallback: the variant lives under a different product than the
    // resolved one. Resolve the owner product and the variant inside it.
    for (const key of lookupKeys) {
        const global = await findVariantByPublicId(db, key, 'id, product_id, vendor_variant_id');
        if (global.error) return { product, variant: null, error: global.error };

        const ownerId = global.data?.product_id;
        if (ownerId && String(ownerId) !== String(product?.id ?? '')) {
            const owner = await findProductByAnyId(db, ownerId, '*');
            if (owner.error) return { product, variant: null, error: owner.error };
            if (owner.data) {
                const inOwner = await findVariantInProduct(db, owner.data.id, key, '*');
                if (inOwner.error) return { product: owner.data, variant: null, error: inOwner.error };
                return { product: owner.data, variant: inOwner.data || null };
            }
        }
    }

    return { product, variant: null };
}

module.exports = {
    findVariantByPublicId,
    findProductByAnyId,
    findProductByExternalId,
    findVariantInProduct,
    resolveCheckoutVariant,
};
