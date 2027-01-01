const supabase = require('../supabase');
const cacheService = require('./cacheService');
const { getActiveCatalog } = require('./catalogService');
const { isAvailableForChannel } = require('../utils/channel');
const { getCanonicalDisplayName } = require('../utils/productGrouping');
const { toBigIntId } = require('../utils/dbIds');
const { normalizeTiers, findTier, tierLabel } = require('../utils/markupTiers');
const { findVariantInProduct } = require('../utils/productLookup');
const { logger } = require('../utils/logger');

const MIN_FLASH_PRICE = 1000;
const MAX_TITLE_LENGTH = 120;

class FlashSaleError extends Error {
    constructor(message, { status = 400, code = 'FLASH_SALE_ERROR' } = {}) {
        super(message);
        this.name = 'FlashSaleError';
        this.status = status;
        this.code = code;
    }
}

function parseInteger(value, label) {
    if (value === null || value === undefined || value === '') {
        throw new FlashSaleError(`${label} wajib diisi.`, { status: 400, code: 'VALIDATION_ERROR' });
    }
    const num = typeof value === 'number' ? value : Number(String(value).trim());
    if (!Number.isFinite(num) || !Number.isInteger(num)) {
        throw new FlashSaleError(`${label} harus berupa angka bulat.`, { status: 400, code: 'VALIDATION_ERROR' });
    }
    return num;
}

function parseBoolean(value, fallback = true) {
    if (value === undefined || value === null) return fallback;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    const raw = String(value).trim().toLowerCase();
    if (raw === 'false' || raw === '0' || raw === 'off') return false;
    if (raw === 'true' || raw === '1' || raw === 'on') return true;
    return fallback;
}

function parseDate(value, label) {
    if (!value) {
        throw new FlashSaleError(`${label} wajib diisi.`, { status: 400, code: 'VALIDATION_ERROR' });
    }
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) {
        throw new FlashSaleError(`${label} tidak valid.`, { status: 400, code: 'VALIDATION_ERROR' });
    }
    return date;
}

/**
 * Flash Sale hanya berlaku untuk produk prepaid dengan varian harga tetap.
 * Varian open denom tidak bisa diberi harga flash karena nominal yang
 * dibayar mengikuti input pembeli.
 *
 * Sesi Flash Sale bersifat lintas channel: promo yang dibuat admin berlaku
 * di storefront mana pun produknya dijual. Parameter `channel` bila diisi
 * membatasi ke satu channel ('web' | 'app'); tanpa channel, produk cukup
 * tersedia di salah satu channel. Checkout tiap channel tetap menolak
 * produk yang tidak tersedia di channelnya sendiri.
 */
function isEligibleFlashSaleTarget(product, variant, channel = null) {
    if (!product || !variant) return false;
    if (product.is_active === false) return false;
    if ((product.product_type || 'prepaid') === 'postpaid') return false;
    if (channel) {
        if (!isAvailableForChannel(product, channel)) return false;
    } else if (!isAvailableForChannel(product, 'web') && !isAvailableForChannel(product, 'app')) {
        return false;
    }
    if (variant.is_active === false || variant.is_hidden === true) return false;
    if (variant.provider_meta && variant.provider_meta.open_denom) return false;

    const normalPrice = Number(variant.sell_price ?? variant.price ?? 0);
    if (!Number.isFinite(normalPrice) || normalPrice <= 0) return false;
    return true;
}

function normalizeFlashChannel(channel) {
    const value = String(channel || 'web').trim().toLowerCase();
    return value === 'app' ? 'app' : 'web';
}

function getVariantNormalPrice(variant) {
    return Number(variant?.sell_price ?? variant?.price ?? 0);
}

function getVariantBasePrice(variant) {
    const basePrice = Number(variant?.base_price ?? 0);
    return Number.isFinite(basePrice) && basePrice > 0 ? basePrice : 0;
}

function computeFlashPriceFromMarkup(markup, basePrice) {
    const parsedMarkup = parseInteger(markup, 'Markup Flash Sale');
    if (parsedMarkup < 0) {
        throw new FlashSaleError('Markup Flash Sale minimal Rp 0.', {
            status: 400,
            code: 'VALIDATION_ERROR',
        });
    }
    const base = Number(basePrice);
    const safeBase = Number.isFinite(base) && base > 0 ? base : 0;
    return Math.ceil(safeBase + parsedMarkup);
}

function parsePromoMarkup(markup) {
    const parsed = parseInteger(markup, 'Markup Promo');
    if (parsed < 0) {
        throw new FlashSaleError('Markup Promo minimal Rp 0.', {
            status: 400,
            code: 'VALIDATION_ERROR',
        });
    }
    return parsed;
}

/**
 * Validasi promo produk untuk SEMUA varian eligible produk tersebut.
 * Varian yang tidak eligible (hidden/nonaktif/open denom/tanpa harga normal)
 * dikecualikan; varian eligible yang harga promonya tidak valid membuat
 * seluruh promo ditolak supaya janji "semua varian turun" benar-benar berlaku.
 * Harga promo dihitung live: Math.ceil(base_price + promoMarkup).
 */
function validateProductPromoPricing({ promoMarkup, product, variants }) {
    const parsedMarkup = parsePromoMarkup(promoMarkup);
    const eligible = (variants || []).filter((v) => isEligibleFlashSaleTarget(product, v));

    if (eligible.length === 0) {
        throw new FlashSaleError(
            'Produk tidak memiliki varian yang bisa dipromosikan (perlu varian harga tetap prepaid yang aktif).',
            { status: 400, code: 'INELIGIBLE_PRODUCT' }
        );
    }

    const entries = eligible.map((variant) => {
        const basePrice = getVariantBasePrice(variant);
        const normalPrice = getVariantNormalPrice(variant);
        const flashPrice = Math.ceil(basePrice + parsedMarkup);
        if (flashPrice < MIN_FLASH_PRICE) {
            throw new FlashSaleError(
                `Harga promo varian "${variant.name}" di bawah Rp ${MIN_FLASH_PRICE.toLocaleString('id-ID')}. Naikkan markup promo.`,
                { status: 400, code: 'VALIDATION_ERROR' }
            );
        }
        if (flashPrice >= normalPrice) {
            throw new FlashSaleError(
                `Harga promo varian "${variant.name}" tidak lebih murah dari harga normal. Turunkan markup promo.`,
                { status: 400, code: 'VALIDATION_ERROR' }
            );
        }
        return { variant, basePrice, normalPrice, flashPrice };
    });

    return { promoMarkup: parsedMarkup, entries };
}

function validateSessionInput(input = {}, existing = null) {
    const hasField = (key) => Object.prototype.hasOwnProperty.call(input, key);

    let title = existing?.title ?? '';
    if (hasField('title') || !existing) {
        title = String(input.title ?? '').trim();
    }
    if (!title) {
        throw new FlashSaleError('Nama sesi wajib diisi.', { status: 400, code: 'VALIDATION_ERROR' });
    }
    if (title.length > MAX_TITLE_LENGTH) {
        throw new FlashSaleError(`Nama sesi maksimal ${MAX_TITLE_LENGTH} karakter.`, { status: 400, code: 'VALIDATION_ERROR' });
    }

    const startSource = hasField('startAt') ? input.startAt : existing?.start_at;
    const endSource = hasField('endAt') ? input.endAt : existing?.end_at;
    const startDate = parseDate(startSource, 'Waktu mulai');
    const endDate = parseDate(endSource, 'Waktu selesai');

    if (endDate.getTime() <= startDate.getTime()) {
        throw new FlashSaleError('Waktu selesai harus lebih besar dari waktu mulai.', {
            status: 400,
            code: 'VALIDATION_ERROR',
        });
    }

    let isActive = existing ? existing.is_active !== false : true;
    if (hasField('isActive')) {
        isActive = parseBoolean(input.isActive, isActive);
    }

    return {
        title,
        start_at: startDate.toISOString(),
        end_at: endDate.toISOString(),
        is_active: isActive,
    };
}

function validateItemPricing({ flashPrice, quota, normalPrice, currentSold = 0, isUpdate = false, quotaProvided = true, priceProvided = true }) {
    const result = {};

    if (!isUpdate || priceProvided) {
        const price = parseInteger(flashPrice, 'Harga Flash Sale');
        if (price < MIN_FLASH_PRICE) {
            throw new FlashSaleError(`Harga Flash Sale minimal Rp ${MIN_FLASH_PRICE.toLocaleString('id-ID')}.`, {
                status: 400,
                code: 'VALIDATION_ERROR',
            });
        }
        if (!Number.isFinite(normalPrice) || normalPrice <= 0) {
            throw new FlashSaleError('Harga normal varian tidak tersedia.', {
                status: 400,
                code: 'VALIDATION_ERROR',
            });
        }
        if (price >= normalPrice) {
            throw new FlashSaleError('Harga Flash Sale harus lebih murah dari harga normal.', {
                status: 400,
                code: 'VALIDATION_ERROR',
            });
        }
        result.flash_price = price;
    }

    if (!isUpdate || quotaProvided) {
        const parsedQuota = parseInteger(quota, 'Kuota Promo');
        if (parsedQuota < 1) {
            throw new FlashSaleError('Kuota minimal 1.', { status: 400, code: 'VALIDATION_ERROR' });
        }
        if (parsedQuota < currentSold) {
            throw new FlashSaleError(`Kuota tidak boleh lebih kecil dari jumlah terjual (${currentSold}).`, {
                status: 400,
                code: 'VALIDATION_ERROR',
            });
        }
        result.quota = parsedQuota;
    }

    return result;
}

function mapItem(item, product, variant, { includeCost = false } = {}) {
    const normalPrice = variant ? getVariantNormalPrice(variant) : 0;
    const publicVariantId = variant?.vendor_variant_id != null
        ? variant.vendor_variant_id
        : String(item.variant_id);

    const mapped = {
        id: item.id,
        sessionId: item.session_id,
        productId: product?.id ?? item.product_id,
        variantId: publicVariantId,
        variantDbId: variant?.id ?? item.variant_id,
        productName: product ? getCanonicalDisplayName(product) : `Produk #${item.product_id}`,
        variantName: variant?.name || `Varian #${item.variant_id}`,
        category: product?.category || 'Produk Digital',
        icon: product?.icon || 'zap',
        image: product?.image || '',
        vendor: product?.vendor || null,
        originalPrice: normalPrice,
        flashPrice: Number(item.flash_price),
        quota: Number(item.quota),
        sold: Number(item.sold || 0),
    };

    // Harga dasar/markup hanya untuk respons admin — jangan pernah bocor ke API publik.
    if (includeCost) {
        const basePrice = variant ? getVariantBasePrice(variant) : 0;
        mapped.basePrice = basePrice;
        mapped.markup = Number(item.flash_price) - basePrice;
    }

    return mapped;
}

function mapProductPromoVariant(variant, product, promoMarkup, { includeCost = false } = {}) {
    const basePrice = getVariantBasePrice(variant);
    const mapped = {
        variantId: variant?.vendor_variant_id != null ? variant.vendor_variant_id : String(variant.id),
        variantDbId: variant.id,
        productId: product?.id ?? variant.product_id,
        variantName: variant.name,
        name: variant.name,
        originalPrice: getVariantNormalPrice(variant),
        flashPrice: Math.ceil(basePrice + Number(promoMarkup || 0)),
    };
    if (includeCost) {
        mapped.basePrice = basePrice;
        mapped.markup = Number(promoMarkup || 0);
    }
    return mapped;
}

/**
 * Mapping promo produk. Publik hanya menerima harga hasil hitungan;
 * promoMarkup/basePrice hanya untuk respons admin (includeCost).
 */
function mapProductPromo(promo, product, variants, { includeCost = false } = {}) {
    const eligibleVariants = (variants || []).filter(
        (v) => !product || isEligibleFlashSaleTarget(product, v)
    );
    const promoMarkup = Number(promo.promo_markup);

    const mapped = {
        id: promo.id,
        sessionId: promo.session_id,
        productId: product?.id ?? promo.product_id,
        productName: product ? getCanonicalDisplayName(product) : `Produk #${promo.product_id}`,
        category: product?.category || 'Produk Digital',
        icon: product?.icon || 'zap',
        image: product?.image || '',
        vendor: product?.vendor || null,
        variants: eligibleVariants.map((v) => mapProductPromoVariant(v, product, promoMarkup, { includeCost })),
    };

    if (includeCost) {
        mapped.promoMarkup = promoMarkup;
    }

    return mapped;
}

function mapSession(session, items, productMap, variantMap, options = {}, productPromos = []) {
    return {
        id: session.id,
        title: session.title,
        startAt: session.start_at,
        endAt: session.end_at,
        isActive: session.is_active !== false,
        items: items.map((item) => mapItem(
            item,
            productMap.get(String(item.product_id)) || null,
            variantMap.get(String(item.variant_id)) || null,
            options
        )),
        productPromos,
    };
}

async function fetchProductsAndVariants(productIds, variantIds) {
    const uniqueProductIds = [...new Set((productIds || []).map(toBigIntId).filter(Boolean))];
    const uniqueVariantIds = [...new Set((variantIds || []).map(toBigIntId).filter(Boolean))];

    let products = [];
    let variants = [];

    if (uniqueProductIds.length > 0) {
        const { data, error } = await supabase
            .from('products')
            .select('*')
            .in('id', uniqueProductIds);
        if (error) throw error;
        products = data || [];
    }

    if (uniqueVariantIds.length > 0) {
        const { data, error } = await supabase
            .from('product_variants')
            .select('*')
            .in('id', uniqueVariantIds);
        if (error) throw error;
        variants = data || [];
    }

    return {
        productMap: new Map(products.map(p => [String(p.id), p])),
        variantMap: new Map(variants.map(v => [String(v.id), v])),
    };
}

async function fetchSessionItems(sessionIds) {
    if (!sessionIds || sessionIds.length === 0) return [];
    const { data, error } = await supabase
        .from('flash_sale_items')
        .select('*')
        .in('session_id', sessionIds)
        .is('deleted_at', null)
        .order('id', { ascending: true });
    if (error) throw error;
    return data || [];
}

/**
 * Promo produk dibaca graceful: selama migration 029 belum dijalankan,
 * daftar sesi tetap bisa tampil tanpa promo produk (jalur tulis tetap
 * melempar error asli agar admin tahu migration belum dijalankan).
 */
async function fetchSessionProductPromos(sessionIds) {
    if (!sessionIds || sessionIds.length === 0) return [];
    const { data, error } = await supabase
        .from('flash_sale_product_promos')
        .select('*')
        .in('session_id', sessionIds)
        .is('deleted_at', null)
        .order('id', { ascending: true });
    if (error) {
        logger.warn('flash_sale_product_promos_query_failed', { code: error.code, message: error.message });
        return [];
    }
    return data || [];
}

async function fetchVariantsByProductIds(productIds) {
    const uniqueProductIds = [...new Set((productIds || []).map(toBigIntId).filter(Boolean))];
    if (uniqueProductIds.length === 0) return new Map();

    const { data, error } = await supabase
        .from('product_variants')
        .select('*')
        .in('product_id', uniqueProductIds)
        .order('id', { ascending: true });
    if (error) throw error;

    const byProduct = new Map();
    for (const variant of data || []) {
        const key = String(variant.product_id);
        if (!byProduct.has(key)) byProduct.set(key, []);
        byProduct.get(key).push(variant);
    }
    return byProduct;
}

async function buildAdminSession(sessionRow) {
    const items = await fetchSessionItems([sessionRow.id]);
    const promos = await fetchSessionProductPromos([sessionRow.id]);
    const { productMap, variantMap } = await fetchProductsAndVariants(
        [...items.map(i => i.product_id), ...promos.map(p => p.product_id)],
        items.map(i => i.variant_id)
    );
    const variantsByProduct = await fetchVariantsByProductIds(promos.map(p => p.product_id));
    const mappedPromos = promos.map((promo) => mapProductPromo(
        promo,
        productMap.get(String(promo.product_id)) || null,
        variantsByProduct.get(String(promo.product_id)) || [],
        { includeCost: true }
    ));
    return mapSession(sessionRow, items, productMap, variantMap, { includeCost: true }, mappedPromos);
}

async function getSessionRow(sessionId) {
    const id = toBigIntId(sessionId);
    if (!id) {
        throw new FlashSaleError('ID sesi tidak valid.', { status: 400, code: 'VALIDATION_ERROR' });
    }
    const { data, error } = await supabase
        .from('flash_sale_sessions')
        .select('*')
        .eq('id', id)
        .is('deleted_at', null)
        .maybeSingle();
    if (error) throw error;
    if (!data) {
        throw new FlashSaleError('Sesi Flash Sale tidak ditemukan.', { status: 404, code: 'NOT_FOUND' });
    }
    return data;
}

/**
 * Cari sesi aktif lain yang overlap jadwal dan bentrok dengan target ini.
 * - Item per varian (variantId terisi): bentrok dengan item varian yang sama
 *   di sesi lain, atau promo produk untuk produknya di sesi lain.
 * - Promo produk (variantId null): bentrok dengan promo produk untuk produk
 *   yang sama, atau item apa pun milik produk itu di sesi lain.
 */
async function findOverlappingConflict({ productId, variantId = null, sessionId, startAt, endAt }) {
    const candidateSessionIds = new Set();

    let itemQuery = supabase
        .from('flash_sale_items')
        .select('session_id')
        .is('deleted_at', null);
    itemQuery = variantId
        ? itemQuery.eq('variant_id', variantId)
        : itemQuery.eq('product_id', productId);
    const { data: items, error } = await itemQuery;
    if (error) throw error;
    for (const item of items || []) {
        if (String(item.session_id) !== String(sessionId)) candidateSessionIds.add(String(item.session_id));
    }

    // Query promo produk bersifat graceful bila migration 029 belum ada.
    const { data: promos, error: promoError } = await supabase
        .from('flash_sale_product_promos')
        .select('session_id')
        .eq('product_id', productId)
        .is('deleted_at', null);
    if (promoError) {
        logger.warn('flash_sale_product_promos_conflict_query_failed', { code: promoError.code });
    } else {
        for (const promo of promos || []) {
            if (String(promo.session_id) !== String(sessionId)) candidateSessionIds.add(String(promo.session_id));
        }
    }

    if (candidateSessionIds.size === 0) return null;

    const { data: sessions, error: sessionError } = await supabase
        .from('flash_sale_sessions')
        .select('id, title, start_at, end_at')
        .in('id', [...candidateSessionIds])
        .eq('is_active', true)
        .is('deleted_at', null)
        .lt('start_at', endAt)
        .gt('end_at', startAt)
        .limit(1);

    if (sessionError) throw sessionError;
    return sessions?.[0] || null;
}

async function findOverlappingActiveSession({ variantId, sessionId, startAt, endAt }) {
    return findOverlappingConflict({ variantId, sessionId, startAt, endAt });
}

async function ensureNoScheduleConflicts(session) {
    if (!session?.is_active) return;
    const items = await fetchSessionItems([session.id]);
    for (const item of items) {
        const conflict = await findOverlappingConflict({
            productId: item.product_id,
            variantId: item.variant_id,
            sessionId: session.id,
            startAt: session.start_at,
            endAt: session.end_at,
        });
        if (conflict) {
            throw new FlashSaleError(
                `Varian sudah ada di sesi Flash Sale lain yang aktif pada waktu yang sama (${conflict.title}).`,
                { status: 409, code: 'SCHEDULE_CONFLICT' }
            );
        }
    }

    const promos = await fetchSessionProductPromos([session.id]);
    for (const promo of promos) {
        const conflict = await findOverlappingConflict({
            productId: promo.product_id,
            variantId: null,
            sessionId: session.id,
            startAt: session.start_at,
            endAt: session.end_at,
        });
        if (conflict) {
            throw new FlashSaleError(
                `Produk sudah ada di promo Flash Sale lain yang aktif pada waktu yang sama (${conflict.title}).`,
                { status: 409, code: 'SCHEDULE_CONFLICT' }
            );
        }
    }
}

// ══════════════════════════════════════════════════════════════════════════
// PUBLIC
// ══════════════════════════════════════════════════════════════════════════

async function listActiveSessions(channelOrOptions = 'web', nowArg = null) {
    // Bentuk lama listActiveSessions(Date) tetap diterima sebagai channel web.
    let channel = 'web';
    let now = nowArg instanceof Date ? nowArg : new Date();
    if (channelOrOptions instanceof Date) {
        now = channelOrOptions;
    } else if (channelOrOptions && typeof channelOrOptions === 'object') {
        channel = channelOrOptions.channel || 'web';
        if (channelOrOptions.now instanceof Date) now = channelOrOptions.now;
    } else if (typeof channelOrOptions === 'string') {
        channel = channelOrOptions;
    }
    channel = normalizeFlashChannel(channel);
    const nowIso = now.toISOString();

    const { data: sessions, error } = await supabase
        .from('flash_sale_sessions')
        .select('*')
        .is('deleted_at', null)
        .eq('is_active', true)
        .gt('end_at', nowIso)
        .order('start_at', { ascending: true })
        .limit(50);

    if (error) throw error;
    if (!sessions || sessions.length === 0) return [];

    const sessionIds = sessions.map(s => s.id);
    const items = await fetchSessionItems(sessionIds);
    const promos = await fetchSessionProductPromos(sessionIds);
    if (items.length === 0 && promos.length === 0) return [];

    // Catalog publik sudah difilter per channel yang diminta (produk aktif,
    // prepaid) dan di-cache. Peta ini dipakai untuk memvalidasi kelayakan
    // item + harga normal yang selalu dibaca live dari product_variants.sell_price.
    const catalog = await getActiveCatalog(channel);
    const productMap = new Map();
    const variantMap = new Map();

    for (const product of catalog || []) {
        productMap.set(String(product.id), product);
        for (const variant of product.product_variants || []) {
            variantMap.set(String(variant.id), { ...variant, product_id: product.id });
        }
    }

    const itemsBySession = new Map();
    for (const item of items) {
        const product = productMap.get(String(item.product_id));
        const variant = variantMap.get(String(item.variant_id));
        if (!product || !variant) continue;
        if (!isEligibleFlashSaleTarget(product, variant, channel)) continue;

        const normalPrice = getVariantNormalPrice(variant);
        if (!(Number(item.flash_price) >= MIN_FLASH_PRICE && Number(item.flash_price) < normalPrice)) continue;

        const key = String(item.session_id);
        if (!itemsBySession.has(key)) itemsBySession.set(key, []);
        itemsBySession.get(key).push(item);
    }

    // Harga promo produk butuh base_price yang sengaja tidak ada di katalog
    // publik (cache), jadi dibaca langsung dari product_variants. Respons
    // publik tetap hanya memuat harga hasil hitungan, tanpa base/markup.
    const promosBySession = new Map();
    if (promos.length > 0) {
        const promoProductIds = [...new Set(promos.map(p => p.product_id))];
        const { productMap: promoProductMap } = await fetchProductsAndVariants(promoProductIds, []);
        const variantsByProduct = await fetchVariantsByProductIds(promoProductIds);

        for (const promo of promos) {
            const product = promoProductMap.get(String(promo.product_id));
            if (!product) continue;
            if (!isAvailableForChannel(product, channel)) continue;
            const mapped = mapProductPromo(
                promo,
                product,
                variantsByProduct.get(String(promo.product_id)) || []
            );
            // Hanya varian yang harga promonya masih valid terhadap harga
            // normal terkini yang boleh tampil ke publik.
            mapped.variants = mapped.variants.filter(
                (v) => v.flashPrice >= MIN_FLASH_PRICE && v.flashPrice < v.originalPrice
            );
            if (mapped.variants.length === 0) continue;

            const key = String(promo.session_id);
            if (!promosBySession.has(key)) promosBySession.set(key, []);
            promosBySession.get(key).push(mapped);
        }
    }

    const result = [];
    for (const session of sessions) {
        const sessionItems = itemsBySession.get(String(session.id)) || [];
        const sessionPromos = promosBySession.get(String(session.id)) || [];
        if (sessionItems.length === 0 && sessionPromos.length === 0) continue;
        result.push(mapSession(session, sessionItems, productMap, variantMap, {}, sessionPromos));
    }

    return result;
}

async function findActiveFlashItemForVariant({ variantId, normalPrice, now = new Date() }) {
    const variantKey = toBigIntId(variantId);
    if (!variantKey || !(Number(normalPrice) > 0)) return null;

    try {
        const { data: items, error } = await supabase
            .from('flash_sale_items')
            .select('*')
            .eq('variant_id', variantKey)
            .is('deleted_at', null)
            .order('id', { ascending: false });

        if (error) {
            logger.warn('flash_sale_lookup_failed', { variantId: variantKey, code: error.code });
            return null;
        }
        if (!items || items.length === 0) return null;

        const sessionIds = [...new Set(items.map(i => i.session_id))];
        const nowIso = now.toISOString();
        const { data: sessions, error: sessionError } = await supabase
            .from('flash_sale_sessions')
            .select('*')
            .in('id', sessionIds)
            .is('deleted_at', null)
            .eq('is_active', true)
            .lte('start_at', nowIso)
            .gt('end_at', nowIso)
            .order('end_at', { ascending: true });

        if (sessionError) {
            logger.warn('flash_sale_session_lookup_failed', { variantId: variantKey, code: sessionError.code });
            return null;
        }

        for (const session of sessions || []) {
            const item = items.find(i => String(i.session_id) === String(session.id));
            if (!item) continue;
            const flashPrice = Number(item.flash_price);
            if (!(flashPrice >= MIN_FLASH_PRICE && flashPrice < Number(normalPrice))) continue;
            if (Number(item.sold) >= Number(item.quota)) continue;
            return {
                item,
                session,
                flashPrice,
                normalPrice: Number(normalPrice),
            };
        }

        return null;
    } catch (err) {
        logger.warn('flash_sale_lookup_exception', { variantId: variantKey, message: err.message });
        return null;
    }
}

/**
 * Resolver checkout promo produk (semua varian, tanpa kuota).
 * Dipakai paymentController SETELAH Flash Sale per varian tidak ditemukan,
 * jadi prioritas selalu: item Flash Sale per varian > promo produk.
 * Mengembalikan null bila tidak ada promo live yang valid; pemanggil lalu
 * memakai harga normal. Tidak ada reservasi kuota untuk mode ini.
 */
async function findActiveProductPromoForVariant({ productId, variantId, normalPrice, basePrice, now = new Date() }) {
    const productKey = toBigIntId(productId);
    if (!productKey || !toBigIntId(variantId) || !(Number(normalPrice) > 0)) return null;

    try {
        const { data: promos, error } = await supabase
            .from('flash_sale_product_promos')
            .select('*')
            .eq('product_id', productKey)
            .is('deleted_at', null)
            .order('id', { ascending: false });

        if (error) {
            logger.warn('flash_sale_product_promo_lookup_failed', { productId: productKey, code: error.code });
            return null;
        }
        if (!promos || promos.length === 0) return null;

        const sessionIds = [...new Set(promos.map(p => p.session_id))];
        const nowIso = now.toISOString();
        const { data: sessions, error: sessionError } = await supabase
            .from('flash_sale_sessions')
            .select('*')
            .in('id', sessionIds)
            .is('deleted_at', null)
            .eq('is_active', true)
            .lte('start_at', nowIso)
            .gt('end_at', nowIso)
            .order('end_at', { ascending: true });

        if (sessionError) {
            logger.warn('flash_sale_product_promo_session_lookup_failed', { productId: productKey, code: sessionError.code });
            return null;
        }

        const base = Number(basePrice);
        const safeBase = Number.isFinite(base) && base > 0 ? base : 0;

        for (const session of sessions || []) {
            const promo = promos.find(p => String(p.session_id) === String(session.id));
            if (!promo) continue;
            const flashPrice = Math.ceil(safeBase + Number(promo.promo_markup || 0));
            if (!(flashPrice >= MIN_FLASH_PRICE && flashPrice < Number(normalPrice))) continue;
            return {
                promo,
                session,
                flashPrice,
                normalPrice: Number(normalPrice),
            };
        }

        return null;
    } catch (err) {
        logger.warn('flash_sale_product_promo_lookup_exception', { productId: productKey, message: err.message });
        return null;
    }
}

async function resolveCheckoutFlashItem({ itemId, variantId, normalPrice, now = new Date() }) {
    const itemKey = toBigIntId(itemId);
    const variantKey = toBigIntId(variantId);

    if (!itemKey || !variantKey) {
        return {
            ok: false,
            status: 409,
            code: 'FLASH_SALE_INVALID',
            message: 'Item Flash Sale tidak valid. Silakan refresh halaman.',
        };
    }

    try {
        const { data: item, error } = await supabase
            .from('flash_sale_items')
            .select('*')
            .eq('id', itemKey)
            .is('deleted_at', null)
            .maybeSingle();

        if (error) {
            logger.error('flash_sale_checkout_item_lookup_failed', { itemId: itemKey, code: error.code });
            return {
                ok: false,
                status: 500,
                code: 'FLASH_SALE_CHECK_FAILED',
                message: 'Gagal memeriksa Flash Sale. Silakan coba lagi.',
            };
        }
        if (!item) {
            return {
                ok: false,
                status: 409,
                code: 'FLASH_SALE_UNAVAILABLE',
                message: 'Item Flash Sale tidak tersedia lagi. Silakan refresh halaman.',
            };
        }
        if (String(item.variant_id) !== String(variantKey)) {
            return {
                ok: false,
                status: 409,
                code: 'FLASH_SALE_INVALID',
                message: 'Flash Sale tidak berlaku untuk varian ini. Silakan refresh halaman.',
            };
        }

        const { data: session, error: sessionError } = await supabase
            .from('flash_sale_sessions')
            .select('*')
            .eq('id', item.session_id)
            .is('deleted_at', null)
            .maybeSingle();

        if (sessionError) {
            logger.error('flash_sale_checkout_session_lookup_failed', { itemId: itemKey, code: sessionError.code });
            return {
                ok: false,
                status: 500,
                code: 'FLASH_SALE_CHECK_FAILED',
                message: 'Gagal memeriksa Flash Sale. Silakan coba lagi.',
            };
        }
        if (!session || session.is_active !== true) {
            return {
                ok: false,
                status: 409,
                code: 'FLASH_SALE_INACTIVE',
                message: 'Sesi Flash Sale sedang tidak aktif. Silakan refresh halaman.',
            };
        }

        const nowMs = now.getTime();
        const startMs = new Date(session.start_at).getTime();
        const endMs = new Date(session.end_at).getTime();
        if (Number.isFinite(startMs) && nowMs < startMs) {
            return {
                ok: false,
                status: 409,
                code: 'FLASH_SALE_NOT_STARTED',
                message: 'Sesi Flash Sale belum dimulai.',
            };
        }
        if (!Number.isFinite(endMs) || nowMs >= endMs) {
            return {
                ok: false,
                status: 409,
                code: 'FLASH_SALE_ENDED',
                message: 'Sesi Flash Sale sudah berakhir. Silakan refresh halaman.',
            };
        }

        const flashPrice = Number(item.flash_price);
        if (!(flashPrice >= MIN_FLASH_PRICE && flashPrice < Number(normalPrice))) {
            return {
                ok: false,
                status: 409,
                code: 'FLASH_SALE_PRICE_CHANGED',
                message: 'Harga produk telah berubah. Silakan refresh halaman.',
            };
        }
        if (Number(item.sold) >= Number(item.quota)) {
            return {
                ok: false,
                status: 409,
                code: 'FLASH_SALE_SOLD_OUT',
                message: 'Kuota Flash Sale sudah habis. Silakan refresh halaman.',
            };
        }

        return {
            ok: true,
            item,
            session,
            flashPrice,
            normalPrice: Number(normalPrice),
        };
    } catch (err) {
        logger.error('flash_sale_checkout_check_exception', { itemId: itemKey, message: err.message });
        return {
            ok: false,
            status: 500,
            code: 'FLASH_SALE_CHECK_FAILED',
            message: 'Gagal memeriksa Flash Sale. Silakan coba lagi.',
        };
    }
}

// ══════════════════════════════════════════════════════════════════════════
// RESERVATION / RELEASE
// ══════════════════════════════════════════════════════════════════════════

const RESERVE_ERROR_MAP = {
    SOLD_OUT: {
        status: 409,
        code: 'FLASH_SALE_SOLD_OUT',
        message: 'Kuota Flash Sale sudah habis. Silakan refresh halaman.',
    },
    PRICE_CHANGED: {
        status: 409,
        code: 'FLASH_SALE_PRICE_CHANGED',
        message: 'Harga Flash Sale telah berubah. Silakan refresh halaman.',
    },
    SESSION_ENDED: {
        status: 409,
        code: 'FLASH_SALE_ENDED',
        message: 'Sesi Flash Sale sudah berakhir. Silakan refresh halaman.',
    },
    SESSION_INACTIVE: {
        status: 409,
        code: 'FLASH_SALE_INACTIVE',
        message: 'Sesi Flash Sale sedang tidak aktif. Silakan refresh halaman.',
    },
    SESSION_NOT_STARTED: {
        status: 409,
        code: 'FLASH_SALE_NOT_STARTED',
        message: 'Sesi Flash Sale belum dimulai.',
    },
    ITEM_NOT_FOUND: {
        status: 409,
        code: 'FLASH_SALE_UNAVAILABLE',
        message: 'Item Flash Sale tidak tersedia lagi. Silakan refresh halaman.',
    },
    ALREADY_RELEASED: {
        status: 409,
        code: 'FLASH_SALE_UNAVAILABLE',
        message: 'Reservasi Flash Sale untuk order ini sudah dilepas. Silakan refresh halaman.',
    },
    DUPLICATE_ORDER: {
        status: 409,
        code: 'FLASH_SALE_DUPLICATE',
        message: 'Order ini sudah memiliki reservasi Flash Sale.',
    },
    ORDER_ID_REQUIRED: {
        status: 400,
        code: 'VALIDATION_ERROR',
        message: 'Order ID wajib diisi.',
    },
};

async function reserveForOrder({ orderId, itemId, flashPrice }) {
    if (!orderId || !itemId) {
        return {
            success: false,
            status: 409,
            code: 'FLASH_SALE_UNAVAILABLE',
            message: 'Item Flash Sale tidak tersedia lagi. Silakan refresh halaman.',
        };
    }

    try {
        const { data, error } = await supabase.rpc('reserve_flash_sale_item', {
            p_order_id: String(orderId),
            p_item_id: itemId,
            p_flash_price: Number(flashPrice),
        });

        if (error) {
            logger.error('flash_sale_reserve_rpc_failed', {
                orderId,
                itemId,
                code: error.code,
                message: error.message,
            });
            return {
                success: false,
                status: 500,
                code: 'FLASH_SALE_RESERVE_FAILED',
                message: 'Gagal mengunci kuota Flash Sale. Silakan coba lagi.',
            };
        }

        if (data?.success === true) {
            return {
                success: true,
                itemId: data.item_id,
                flashPrice: data.flash_price,
                quota: data.quota,
                sold: data.sold,
                idempotent: data.idempotent === true,
            };
        }

        const mapped = RESERVE_ERROR_MAP[data?.code] || {
            status: 409,
            code: 'FLASH_SALE_UNAVAILABLE',
            message: data?.message || 'Kuota Flash Sale tidak tersedia. Silakan refresh halaman.',
        };

        return { success: false, ...mapped };
    } catch (err) {
        logger.error('flash_sale_reserve_exception', { orderId, itemId, message: err.message });
        return {
            success: false,
            status: 500,
            code: 'FLASH_SALE_RESERVE_FAILED',
            message: 'Gagal mengunci kuota Flash Sale. Silakan coba lagi.',
        };
    }
}

async function releaseReservation(orderId, reason = null) {
    if (!orderId) return { success: true, released: false };

    try {
        const { data, error } = await supabase.rpc('release_flash_sale_redemption', {
            p_order_id: String(orderId),
            p_reason: reason || null,
        });

        if (error) {
            logger.error('flash_sale_release_rpc_failed', {
                orderId,
                code: error.code,
                message: error.message,
            });
            return { success: false, released: false, error: error.message };
        }

        return data && typeof data === 'object' ? data : { success: true, released: false };
    } catch (err) {
        logger.error('flash_sale_release_exception', { orderId, message: err.message });
        return { success: false, released: false, error: err.message };
    }
}

/**
 * Lepas kuota hanya untuk order yang BELUM dibayar. Order saldo sudah dibayar
 * saat dibuat, dan order gateway yang sudah punya pg_paid_at dianggap lunas —
 * keduanya tetap memakai kuota walaupun kemudian gagal/refund.
 */
async function releaseReservationForOrder(orderId, reason = null) {
    if (!orderId) return { success: true, released: false };

    try {
        const { data: order, error } = await supabase
            .from('orders')
            .select('id, status, payment_type, pg_paid_at')
            .eq('id', orderId)
            .maybeSingle();

        if (error) {
            logger.error('flash_sale_order_lookup_failed', { orderId, code: error.code });
            return { success: false, released: false };
        }

        if (!order) {
            return releaseReservation(orderId, reason);
        }

        if (order.payment_type === 'balance' || order.pg_paid_at) {
            return { success: true, released: false, skipped: 'paid' };
        }

        const status = String(order.status || '').toUpperCase();
        if (!['CANCELLED', 'FAILED'].includes(status)) {
            return { success: true, released: false, skipped: 'not_terminal' };
        }

        return releaseReservation(orderId, reason);
    } catch (err) {
        logger.error('flash_sale_order_lookup_exception', { orderId, message: err.message });
        return { success: false, released: false };
    }
}

/**
 * Jaring pengaman: lepaskan reservasi yang ordernya sudah batal/gagal sebelum
 * dibayar tetapi belum sempat dilepas oleh jalur utama.
 */
async function releaseStaleReservations() {
    try {
        const cutoff = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        const { data: redemptions, error } = await supabase
            .from('flash_sale_redemptions')
            .select('order_id')
            .eq('status', 'reserved')
            .lt('created_at', cutoff)
            .limit(200);

        if (error) {
            logger.error('flash_sale_stale_query_failed', { code: error.code });
            return { success: false, released: 0 };
        }
        if (!redemptions || redemptions.length === 0) {
            return { success: true, released: 0 };
        }

        const orderIds = [...new Set(redemptions.map(r => r.order_id).filter(Boolean))];
        const { data: orders, error: orderError } = await supabase
            .from('orders')
            .select('id, status, payment_type, pg_paid_at')
            .in('id', orderIds);

        if (orderError) {
            logger.error('flash_sale_stale_order_query_failed', { code: orderError.code });
            return { success: false, released: 0 };
        }

        const orderMap = new Map((orders || []).map(o => [String(o.id), o]));
        let released = 0;

        for (const orderId of orderIds) {
            const order = orderMap.get(String(orderId));
            const unpaidTerminal = !order || (
                order.payment_type !== 'balance' &&
                !order.pg_paid_at &&
                ['CANCELLED', 'FAILED'].includes(String(order.status || '').toUpperCase())
            );
            if (!unpaidTerminal) continue;

            const result = await releaseReservation(orderId, 'stale_sweep');
            if (result?.released) released++;
        }

        if (released > 0) {
            logger.info('flash_sale_stale_reservations_released', { released });
        }

        return { success: true, released };
    } catch (err) {
        logger.error('flash_sale_stale_sweep_exception', { message: err.message });
        return { success: false, released: 0 };
    }
}

// ══════════════════════════════════════════════════════════════════════════
// ADMIN CRUD
// ══════════════════════════════════════════════════════════════════════════

async function listAdminSessions() {
    const { data: sessions, error } = await supabase
        .from('flash_sale_sessions')
        .select('*')
        .is('deleted_at', null)
        .order('start_at', { ascending: true });

    if (error) throw error;
    if (!sessions || sessions.length === 0) return [];

    const sessionIds = sessions.map(s => s.id);
    const items = await fetchSessionItems(sessionIds);
    const promos = await fetchSessionProductPromos(sessionIds);
    const { productMap, variantMap } = await fetchProductsAndVariants(
        [...items.map(i => i.product_id), ...promos.map(p => p.product_id)],
        items.map(i => i.variant_id)
    );
    const variantsByProduct = await fetchVariantsByProductIds(promos.map(p => p.product_id));

    const itemsBySession = new Map();
    for (const item of items) {
        const key = String(item.session_id);
        if (!itemsBySession.has(key)) itemsBySession.set(key, []);
        itemsBySession.get(key).push(item);
    }

    const promosBySession = new Map();
    for (const promo of promos) {
        const key = String(promo.session_id);
        if (!promosBySession.has(key)) promosBySession.set(key, []);
        promosBySession.get(key).push(promo);
    }

    return sessions.map(session => mapSession(
        session,
        itemsBySession.get(String(session.id)) || [],
        productMap,
        variantMap,
        { includeCost: true },
        (promosBySession.get(String(session.id)) || []).map((promo) => mapProductPromo(
            promo,
            productMap.get(String(promo.product_id)) || null,
            variantsByProduct.get(String(promo.product_id)) || [],
            { includeCost: true }
        ))
    ));
}

async function createSession(input) {
    const fields = validateSessionInput(input, null);
    const { data, error } = await supabase
        .from('flash_sale_sessions')
        .insert([fields])
        .select('*')
        .single();

    if (error) throw error;
    cacheService.invalidateHome();
    return buildAdminSession(data);
}

async function updateSession(sessionId, patch = {}) {
    const existing = await getSessionRow(sessionId);
    const fields = validateSessionInput(patch, existing);

    const merged = { ...existing, ...fields };
    await ensureNoScheduleConflicts(merged);

    const { data, error } = await supabase
        .from('flash_sale_sessions')
        .update({ ...fields, updated_at: new Date().toISOString() })
        .eq('id', existing.id)
        .is('deleted_at', null)
        .select('*')
        .single();

    if (error) throw error;
    cacheService.invalidateHome();
    return buildAdminSession(data);
}

async function deleteSession(sessionId) {
    const existing = await getSessionRow(sessionId);
    const nowIso = new Date().toISOString();

    const { error: itemError } = await supabase
        .from('flash_sale_items')
        .update({ deleted_at: nowIso, updated_at: nowIso })
        .eq('session_id', existing.id)
        .is('deleted_at', null);
    if (itemError) throw itemError;

    // Soft delete promo produk sesi ini juga (graceful bila migration 029
    // belum dijalankan — tidak boleh menghalangi penghapusan sesi lama).
    const { error: promoError } = await supabase
        .from('flash_sale_product_promos')
        .update({ deleted_at: nowIso, updated_at: nowIso })
        .eq('session_id', existing.id)
        .is('deleted_at', null);
    if (promoError) {
        logger.warn('flash_sale_product_promos_session_delete_failed', { code: promoError.code });
    }

    const { error } = await supabase
        .from('flash_sale_sessions')
        .update({ deleted_at: nowIso, updated_at: nowIso, is_active: false })
        .eq('id', existing.id)
        .is('deleted_at', null);
    if (error) throw error;

    cacheService.invalidateHome();
    return { id: existing.id };
}

async function resolveAdminProductAndVariant({ productId, variantId, variantDbId }) {
    const productKey = toBigIntId(productId);
    if (!productKey) {
        throw new FlashSaleError('ID produk tidak valid.', { status: 400, code: 'VALIDATION_ERROR' });
    }

    const { data: product, error: productError } = await supabase
        .from('products')
        .select('*')
        .eq('id', productKey)
        .maybeSingle();
    if (productError) throw productError;
    if (!product) {
        throw new FlashSaleError('Produk tidak ditemukan.', { status: 404, code: 'NOT_FOUND' });
    }

    let variant = null;
    if (variantDbId) {
        const dbId = toBigIntId(variantDbId);
        if (!dbId) {
            throw new FlashSaleError('ID varian tidak valid.', { status: 400, code: 'VALIDATION_ERROR' });
        }
        const { data, error } = await supabase
            .from('product_variants')
            .select('*')
            .eq('id', dbId)
            .eq('product_id', productKey)
            .maybeSingle();
        if (error) throw error;
        variant = data;
    } else {
        const result = await findVariantInProduct(supabase, productKey, variantId, '*');
        if (result.error) throw result.error;
        variant = result.data;
    }

    if (!variant) {
        throw new FlashSaleError('Varian produk tidak ditemukan.', { status: 404, code: 'NOT_FOUND' });
    }

    return { product, variant };
}

async function getProductRow(productId) {
    const productKey = toBigIntId(productId);
    if (!productKey) {
        throw new FlashSaleError('ID produk tidak valid.', { status: 400, code: 'VALIDATION_ERROR' });
    }
    const { data: product, error } = await supabase
        .from('products')
        .select('*')
        .eq('id', productKey)
        .maybeSingle();
    if (error) throw error;
    if (!product) {
        throw new FlashSaleError('Produk tidak ditemukan.', { status: 404, code: 'NOT_FOUND' });
    }
    return product;
}

async function getProductPromoRow(promoId) {
    const id = toBigIntId(promoId);
    if (!id) {
        throw new FlashSaleError('ID promo produk tidak valid.', { status: 400, code: 'VALIDATION_ERROR' });
    }
    const { data, error } = await supabase
        .from('flash_sale_product_promos')
        .select('*')
        .eq('id', id)
        .is('deleted_at', null)
        .maybeSingle();
    if (error) throw error;
    if (!data) {
        throw new FlashSaleError('Promo produk tidak ditemukan.', { status: 404, code: 'NOT_FOUND' });
    }
    return data;
}

function assertProductPromoEligible(product) {
    const availableSomewhere = isAvailableForChannel(product, 'web') || isAvailableForChannel(product, 'app');
    if (product.is_active === false || (product.product_type || 'prepaid') === 'postpaid' || !availableSomewhere) {
        throw new FlashSaleError(
            'Promo produk hanya untuk produk prepaid yang aktif.',
            { status: 400, code: 'INELIGIBLE_PRODUCT' }
        );
    }
}

async function addProductPromo(sessionId, payload = {}) {
    const session = await getSessionRow(sessionId);
    const promoMarkupInput = Object.prototype.hasOwnProperty.call(payload, 'promoMarkup')
        ? payload.promoMarkup
        : payload.markup;
    const product = await getProductRow(payload.productId);
    assertProductPromoEligible(product);

    const { data: variants } = await supabase
        .from('product_variants')
        .select('*')
        .eq('product_id', product.id)
        .order('id', { ascending: true });
    const allVariants = variants || [];

    const pricing = validateProductPromoPricing({
        promoMarkup: promoMarkupInput,
        product,
        variants: allVariants,
    });

    const { data: duplicate, error: duplicateError } = await supabase
        .from('flash_sale_product_promos')
        .select('id')
        .eq('session_id', session.id)
        .eq('product_id', product.id)
        .is('deleted_at', null)
        .limit(1);
    if (duplicateError) throw duplicateError;
    if (duplicate && duplicate.length > 0) {
        throw new FlashSaleError('Produk ini sudah punya Promo Semua Varian di sesi ini.', {
            status: 409,
            code: 'DUPLICATE_PRODUCT_PROMO',
        });
    }

    // Dalam satu sesi yang sama, promo semua varian tidak boleh bersamaan
    // dengan item per varian milik produk yang sama.
    const sessionItems = await fetchSessionItems([session.id]);
    if (sessionItems.some((i) => String(i.product_id) === String(product.id))) {
        throw new FlashSaleError(
            'Produk ini sudah punya item Flash Sale per varian di sesi ini. Hapus itemnya terlebih dahulu.',
            { status: 409, code: 'SCHEDULE_CONFLICT' }
        );
    }

    if (session.is_active) {
        const conflict = await findOverlappingConflict({
            productId: product.id,
            variantId: null,
            sessionId: session.id,
            startAt: session.start_at,
            endAt: session.end_at,
        });
        if (conflict) {
            throw new FlashSaleError(
                `Produk ini sudah ada di Flash Sale lain yang aktif pada waktu yang sama (${conflict.title}).`,
                { status: 409, code: 'SCHEDULE_CONFLICT' }
            );
        }
    }

    const { data, error } = await supabase
        .from('flash_sale_product_promos')
        .insert([{
            session_id: session.id,
            product_id: product.id,
            promo_markup: pricing.promoMarkup,
        }])
        .select('*')
        .single();

    if (error) {
        if (error.code === '23505') {
            throw new FlashSaleError('Produk ini sudah punya Promo Semua Varian di sesi ini.', {
                status: 409,
                code: 'DUPLICATE_PRODUCT_PROMO',
            });
        }
        throw error;
    }

    cacheService.invalidateHome();
    return mapProductPromo(data, product, allVariants, { includeCost: true });
}

async function updateProductPromo(promoId, payload = {}) {
    const existing = await getProductPromoRow(promoId);
    const hasMarkup = Object.prototype.hasOwnProperty.call(payload, 'promoMarkup')
        || Object.prototype.hasOwnProperty.call(payload, 'markup');
    if (!hasMarkup) {
        throw new FlashSaleError('Markup Promo wajib diisi.', {
            status: 400,
            code: 'VALIDATION_ERROR',
        });
    }

    const product = await getProductRow(existing.product_id);
    assertProductPromoEligible(product);

    const { data: variants } = await supabase
        .from('product_variants')
        .select('*')
        .eq('product_id', product.id)
        .order('id', { ascending: true });
    const allVariants = variants || [];

    const pricing = validateProductPromoPricing({
        promoMarkup: Object.prototype.hasOwnProperty.call(payload, 'promoMarkup') ? payload.promoMarkup : payload.markup,
        product,
        variants: allVariants,
    });

    const { data, error } = await supabase
        .from('flash_sale_product_promos')
        .update({ promo_markup: pricing.promoMarkup, updated_at: new Date().toISOString() })
        .eq('id', existing.id)
        .is('deleted_at', null)
        .select('*')
        .single();

    if (error) throw error;
    cacheService.invalidateHome();
    return mapProductPromo(data, product, allVariants, { includeCost: true });
}

async function deleteProductPromo(promoId) {
    const existing = await getProductPromoRow(promoId);
    const nowIso = new Date().toISOString();
    const { error } = await supabase
        .from('flash_sale_product_promos')
        .update({ deleted_at: nowIso, updated_at: nowIso })
        .eq('id', existing.id)
        .is('deleted_at', null);

    if (error) throw error;
    cacheService.invalidateHome();
    return { id: existing.id };
}

async function getItemRow(itemId) {
    const id = toBigIntId(itemId);
    if (!id) {
        throw new FlashSaleError('ID item tidak valid.', { status: 400, code: 'VALIDATION_ERROR' });
    }
    const { data, error } = await supabase
        .from('flash_sale_items')
        .select('*')
        .eq('id', id)
        .is('deleted_at', null)
        .maybeSingle();
    if (error) throw error;
    if (!data) {
        throw new FlashSaleError('Item Flash Sale tidak ditemukan.', { status: 404, code: 'NOT_FOUND' });
    }
    return data;
}

async function addItem(sessionId, payload = {}) {
    const session = await getSessionRow(sessionId);
    const { productId, variantId, variantDbId, flashPrice, markup, quota } = payload;
    const hasMarkup = Object.prototype.hasOwnProperty.call(payload, 'markup');

    const { product, variant } = await resolveAdminProductAndVariant({
        productId,
        variantId,
        variantDbId,
    });

    if (!isEligibleFlashSaleTarget(product, variant)) {
        throw new FlashSaleError(
            'Flash Sale hanya untuk produk prepaid dengan varian harga tetap dan harga normal di atas 0.',
            { status: 400, code: 'INELIGIBLE_PRODUCT' }
        );
    }

    const normalPrice = getVariantNormalPrice(variant);
    const resolvedFlashPrice = hasMarkup
        ? computeFlashPriceFromMarkup(markup, getVariantBasePrice(variant))
        : flashPrice;
    const pricing = validateItemPricing({ flashPrice: resolvedFlashPrice, quota, normalPrice });

    const { data: duplicate, error: duplicateError } = await supabase
        .from('flash_sale_items')
        .select('id')
        .eq('session_id', session.id)
        .eq('variant_id', variant.id)
        .is('deleted_at', null)
        .limit(1);
    if (duplicateError) throw duplicateError;
    if (duplicate && duplicate.length > 0) {
        throw new FlashSaleError('Varian ini sudah ada di sesi Flash Sale ini.', {
            status: 409,
            code: 'DUPLICATE_ITEM',
        });
    }

    // Dalam satu sesi yang sama, produk yang sedang punya promo semua
    // varian tidak boleh ditambah item per varian (prioritas ambigu).
    const sessionPromos = await fetchSessionProductPromos([session.id]);
    if (sessionPromos.some((p) => String(p.product_id) === String(product.id))) {
        throw new FlashSaleError(
            'Produk ini sudah punya Promo Semua Varian di sesi ini. Hapus promo produknya terlebih dahulu.',
            { status: 409, code: 'SCHEDULE_CONFLICT' }
        );
    }

    if (session.is_active) {
        const conflict = await findOverlappingConflict({
            productId: product.id,
            variantId: variant.id,
            sessionId: session.id,
            startAt: session.start_at,
            endAt: session.end_at,
        });
        if (conflict) {
            throw new FlashSaleError(
                `Varian ini sudah ada di sesi Flash Sale lain yang aktif pada waktu yang sama (${conflict.title}).`,
                { status: 409, code: 'SCHEDULE_CONFLICT' }
            );
        }
    }

    const { data, error } = await supabase
        .from('flash_sale_items')
        .insert([{
            session_id: session.id,
            product_id: product.id,
            variant_id: variant.id,
            flash_price: pricing.flash_price,
            quota: pricing.quota,
            sold: 0,
        }])
        .select('*')
        .single();

    if (error) {
        if (error.code === '23505') {
            throw new FlashSaleError('Varian ini sudah ada di sesi Flash Sale ini.', {
                status: 409,
                code: 'DUPLICATE_ITEM',
            });
        }
        throw error;
    }

    cacheService.invalidateHome();
    return mapItem(data, product, variant, { includeCost: true });
}

// ══════════════════════════════════════════════════════════════════════════
// Bulk range items: markup tiers matched by base_price, resolved entirely
// on the backend. Preview and apply share the same resolver so the counts
// an admin sees are exactly what gets inserted.
// ══════════════════════════════════════════════════════════════════════════

const MAX_RANGE_PRODUCTS = 500;
const RANGE_INSERT_CHUNK = 200;
const RANGE_PREVIEW_LIMIT = 500;

function normalizeRangeTiers(input) {
    try {
        return normalizeTiers(input);
    } catch (err) {
        throw new FlashSaleError(err.message, { status: 400, code: 'VALIDATION_ERROR' });
    }
}

async function resolveRangeProductMap(payload = {}) {
    const productMap = new Map();

    const explicitIds = [...new Set((payload.productIds || []).map(toBigIntId).filter(Boolean))];
    if (explicitIds.length > 0) {
        const { productMap: byId } = await fetchProductsAndVariants(explicitIds, []);
        for (const [key, value] of byId) productMap.set(key, value);
    }

    const scope = payload.scope && typeof payload.scope === 'object' ? payload.scope : {};
    if (scope.vendor || scope.category || scope.search) {
        let query = supabase
            .from('products')
            .select('*')
            .eq('is_active', true);
        if (scope.vendor) query = query.eq('vendor', String(scope.vendor));
        if (scope.category) query = query.eq('category', String(scope.category));
        if (scope.search) {
            query = query.or(`name.ilike.%${scope.search}%,category.ilike.%${scope.search}%,brand.ilike.%${scope.search}%`);
        }
        const { data, error } = await query.range(0, MAX_RANGE_PRODUCTS - 1);
        if (error) throw error;
        for (const product of data || []) productMap.set(String(product.id), product);
    }

    if (productMap.size > MAX_RANGE_PRODUCTS) {
        throw new FlashSaleError(
            `Target range terlalu banyak (${productMap.size} produk). Persempit pilihan produk atau scope (maksimal ${MAX_RANGE_PRODUCTS} produk).`,
            { status: 400, code: 'VALIDATION_ERROR' }
        );
    }
    return productMap;
}

/**
 * Batch schedule-conflict lookup for range adds: variants/products that
 * already appear in another ACTIVE session overlapping this session's
 * window. Mirrors findOverlappingConflict semantics for the per-variant
 * addItem path, but with a constant number of queries.
 */
async function fetchRangeScheduleConflicts(session, productMap, variantsByProduct) {
    const conflictVariantIds = new Set();
    const conflictProductIds = new Set();
    if (!session.is_active) return { conflictVariantIds, conflictProductIds };

    const candidateSessionIds = new Set();
    const variantConflictSessions = new Map();
    const productConflictSessions = new Map();
    const remember = (map, key, sessionId) => {
        const k = String(key);
        if (!map.has(k)) map.set(k, new Set());
        map.get(k).add(String(sessionId));
        candidateSessionIds.add(String(sessionId));
    };

    const candidateVariantIds = [];
    for (const variants of variantsByProduct.values()) {
        for (const variant of variants) candidateVariantIds.push(variant.id);
    }
    if (candidateVariantIds.length > 0) {
        const { data, error } = await supabase
            .from('flash_sale_items')
            .select('variant_id, session_id')
            .in('variant_id', candidateVariantIds)
            .is('deleted_at', null)
            .neq('session_id', session.id);
        if (error) throw error;
        for (const row of data || []) remember(variantConflictSessions, row.variant_id, row.session_id);
    }

    const productIds = [...productMap.keys()];
    if (productIds.length > 0) {
        const { data, error } = await supabase
            .from('flash_sale_product_promos')
            .select('product_id, session_id')
            .in('product_id', productIds)
            .is('deleted_at', null)
            .neq('session_id', session.id);
        if (error) {
            logger.warn('flash_sale_range_promo_conflict_query_failed', { code: error.code });
        } else {
            for (const row of data || []) remember(productConflictSessions, row.product_id, row.session_id);
        }
    }

    if (candidateSessionIds.size === 0) return { conflictVariantIds, conflictProductIds };

    const { data: overlapping, error: sessionError } = await supabase
        .from('flash_sale_sessions')
        .select('id')
        .in('id', [...candidateSessionIds])
        .eq('is_active', true)
        .is('deleted_at', null)
        .lt('start_at', session.end_at)
        .gt('end_at', session.start_at);
    if (sessionError) throw sessionError;

    const overlappingIds = new Set((overlapping || []).map(s => String(s.id)));
    for (const [variantId, sessionIds] of variantConflictSessions) {
        if ([...sessionIds].some(id => overlappingIds.has(id))) conflictVariantIds.add(variantId);
    }
    for (const [productId, sessionIds] of productConflictSessions) {
        if ([...sessionIds].some(id => overlappingIds.has(id))) conflictProductIds.add(productId);
    }
    return { conflictVariantIds, conflictProductIds };
}

async function resolveRangeItems(session, payload = {}) {
    const tiers = normalizeRangeTiers(payload.tiers);
    const quota = parseInteger(payload.quota, 'Kuota Promo');
    if (quota < 1) {
        throw new FlashSaleError('Kuota minimal 1.', { status: 400, code: 'VALIDATION_ERROR' });
    }

    const productMap = await resolveRangeProductMap(payload);
    if (productMap.size === 0) {
        throw new FlashSaleError('Tidak ada produk yang cocok dengan pilihan/scope.', {
            status: 400,
            code: 'NO_PRODUCTS',
        });
    }

    const variantsByProduct = await fetchVariantsByProductIds([...productMap.keys()]);
    const existingItems = await fetchSessionItems([session.id]);
    const existingVariantIds = new Set(existingItems.map(item => String(item.variant_id)));
    const sessionPromos = await fetchSessionProductPromos([session.id]);
    const promoProductIds = new Set(sessionPromos.map(promo => String(promo.product_id)));
    const { conflictVariantIds, conflictProductIds } = await fetchRangeScheduleConflicts(
        session,
        productMap,
        variantsByProduct
    );

    const matched = [];
    const skipped = [];
    const skip = (product, variant, reason) => {
        skipped.push({
            productId: product.id,
            variantDbId: variant?.id ?? null,
            variantId: variant?.vendor_variant_id ?? null,
            productName: product.name || null,
            variantName: variant?.name || null,
            reason,
        });
    };

    for (const product of productMap.values()) {
        const variants = variantsByProduct.get(String(product.id)) || [];
        for (const variant of variants) {
            if (!isEligibleFlashSaleTarget(product, variant)) {
                skip(product, variant, 'INELIGIBLE');
                continue;
            }
            const basePrice = getVariantBasePrice(variant);
            const tier = findTier(tiers, basePrice);
            if (!tier) {
                skip(product, variant, 'NO_TIER');
                continue;
            }
            const normalPrice = getVariantNormalPrice(variant);
            const flashPrice = Math.ceil(basePrice + tier.markup);
            if (flashPrice < MIN_FLASH_PRICE) {
                skip(product, variant, 'PRICE_TOO_LOW');
                continue;
            }
            if (flashPrice >= normalPrice) {
                skip(product, variant, 'NOT_CHEAPER');
                continue;
            }
            if (existingVariantIds.has(String(variant.id))) {
                skip(product, variant, 'DUPLICATE_IN_SESSION');
                continue;
            }
            if (promoProductIds.has(String(product.id))) {
                skip(product, variant, 'PRODUCT_PROMO_CONFLICT');
                continue;
            }
            if (conflictVariantIds.has(String(variant.id)) || conflictProductIds.has(String(product.id))) {
                skip(product, variant, 'SCHEDULE_CONFLICT');
                continue;
            }
            matched.push({ product, variant, tier, markup: tier.markup, basePrice, normalPrice, flashPrice });
        }
    }

    return { tiers, quota, productCount: productMap.size, matched, skipped };
}

function aggregateSkippedByReason(skipped) {
    const counts = {};
    for (const entry of skipped || []) {
        counts[entry.reason] = (counts[entry.reason] || 0) + 1;
    }
    return counts;
}

async function previewRangeItems(sessionId, payload = {}) {
    const session = await getSessionRow(sessionId);
    const resolved = await resolveRangeItems(session, payload);

    return {
        sessionId: session.id,
        productCount: resolved.productCount,
        matchedCount: resolved.matched.length,
        matchedTruncated: resolved.matched.length > RANGE_PREVIEW_LIMIT,
        matched: resolved.matched.slice(0, RANGE_PREVIEW_LIMIT).map((entry) => ({
            productId: entry.product.id,
            productName: getCanonicalDisplayName(entry.product),
            variantId: entry.variant.vendor_variant_id,
            variantDbId: entry.variant.id,
            variantName: entry.variant.name,
            basePrice: entry.basePrice,
            normalPrice: entry.normalPrice,
            flashPrice: entry.flashPrice,
            markup: entry.markup,
            tierMin: entry.tier.min,
            tierMax: entry.tier.max,
        })),
        skippedCount: resolved.skipped.length,
        skippedByReason: aggregateSkippedByReason(resolved.skipped),
    };
}

async function applyRangeItems(sessionId, payload = {}) {
    const session = await getSessionRow(sessionId);
    const resolved = await resolveRangeItems(session, payload);

    const rows = resolved.matched.map((entry) => ({
        session_id: session.id,
        product_id: entry.product.id,
        variant_id: entry.variant.id,
        flash_price: entry.flashPrice,
        quota: resolved.quota,
        sold: 0,
    }));

    const insertedIds = [];
    const insertSkipped = [];

    for (let i = 0; i < rows.length; i += RANGE_INSERT_CHUNK) {
        const chunk = rows.slice(i, i + RANGE_INSERT_CHUNK);
        const { data, error } = await supabase
            .from('flash_sale_items')
            .insert(chunk)
            .select('id');

        if (!error) {
            insertedIds.push(...(data || []).map(row => row.id));
            continue;
        }
        if (error.code !== '23505') throw error;

        // A duplicate slipped into the chunk (race): retry row by row so
        // only the duplicate rows are skipped.
        for (let j = 0; j < chunk.length; j++) {
            const entry = resolved.matched[i + j];
            const single = await supabase
                .from('flash_sale_items')
                .insert([chunk[j]])
                .select('id')
                .single();
            if (!single.error) {
                insertedIds.push(single.data.id);
            } else if (single.error.code === '23505') {
                insertSkipped.push({
                    productId: entry.product.id,
                    variantDbId: entry.variant.id,
                    variantId: entry.variant.vendor_variant_id,
                    productName: entry.product.name || null,
                    variantName: entry.variant.name || null,
                    reason: 'DUPLICATE_IN_SESSION',
                });
            } else {
                throw single.error;
            }
        }
    }

    const insertSkippedVariantIds = new Set(insertSkipped.map(entry => String(entry.variantDbId)));
    const perTier = {};
    for (const entry of resolved.matched) {
        if (insertSkippedVariantIds.has(String(entry.variant.id))) continue;
        const label = tierLabel(entry.tier);
        perTier[label] = (perTier[label] || 0) + 1;
    }

    const skippedAll = [...resolved.skipped, ...insertSkipped];
    if (insertedIds.length > 0) cacheService.invalidateHome();

    return {
        sessionId: session.id,
        productCount: resolved.productCount,
        matchedCount: resolved.matched.length,
        insertedCount: insertedIds.length,
        skippedCount: skippedAll.length,
        skippedByReason: aggregateSkippedByReason(skippedAll),
        perTier,
        tiers: resolved.tiers,
    };
}

async function updateItem(itemId, payload = {}) {
    const existing = await getItemRow(itemId);
    const hasPrice = Object.prototype.hasOwnProperty.call(payload, 'flashPrice');
    const hasMarkup = Object.prototype.hasOwnProperty.call(payload, 'markup');
    const hasQuota = Object.prototype.hasOwnProperty.call(payload, 'quota');

    if (!hasPrice && !hasMarkup && !hasQuota) {
        throw new FlashSaleError('Tidak ada perubahan markup, harga, atau kuota.', {
            status: 400,
            code: 'VALIDATION_ERROR',
        });
    }

    const { product, variant } = await resolveAdminProductAndVariant({
        productId: existing.product_id,
        variantDbId: existing.variant_id,
    });

    if (!isEligibleFlashSaleTarget(product, variant)) {
        throw new FlashSaleError(
            'Varian ini sudah tidak memenuhi syarat Flash Sale.',
            { status: 400, code: 'INELIGIBLE_PRODUCT' }
        );
    }

    const normalPrice = getVariantNormalPrice(variant);
    const priceProvided = hasPrice || hasMarkup;
    const nextFlashPrice = hasMarkup
        ? computeFlashPriceFromMarkup(payload.markup, getVariantBasePrice(variant))
        : (hasPrice ? payload.flashPrice : existing.flash_price);
    const pricing = validateItemPricing({
        flashPrice: nextFlashPrice,
        quota: hasQuota ? payload.quota : existing.quota,
        normalPrice,
        currentSold: existing.sold,
        isUpdate: true,
        priceProvided,
        quotaProvided: hasQuota,
    });

    // Pastikan harga flash yang tersimpan tetap valid terhadap harga normal terkini.
    if (!priceProvided) {
        const storedPrice = Number(existing.flash_price);
        if (storedPrice >= normalPrice) {
            throw new FlashSaleError('Harga Flash Sale saat ini tidak lebih murah dari harga normal. Perbarui markup Flash Sale.', {
                status: 400,
                code: 'VALIDATION_ERROR',
            });
        }
    }

    const { data, error } = await supabase
        .from('flash_sale_items')
        .update({ ...pricing, updated_at: new Date().toISOString() })
        .eq('id', existing.id)
        .is('deleted_at', null)
        .select('*')
        .single();

    if (error) throw error;
    cacheService.invalidateHome();
    return mapItem(data, product, variant, { includeCost: true });
}

async function deleteItem(itemId) {
    const existing = await getItemRow(itemId);
    const nowIso = new Date().toISOString();
    const { error } = await supabase
        .from('flash_sale_items')
        .update({ deleted_at: nowIso, updated_at: nowIso })
        .eq('id', existing.id)
        .is('deleted_at', null);

    if (error) throw error;
    cacheService.invalidateHome();
    return { id: existing.id };
}

module.exports = {
    FlashSaleError,
    MIN_FLASH_PRICE,
    isEligibleFlashSaleTarget,
    listActiveSessions,
    findActiveFlashItemForVariant,
    findActiveProductPromoForVariant,
    resolveCheckoutFlashItem,
    reserveForOrder,
    releaseReservation,
    releaseReservationForOrder,
    releaseStaleReservations,
    listAdminSessions,
    createSession,
    updateSession,
    deleteSession,
    addItem,
    updateItem,
    deleteItem,
    previewRangeItems,
    applyRangeItems,
    addProductPromo,
    updateProductPromo,
    deleteProductPromo,
    __test: {
        validateSessionInput,
        validateItemPricing,
        validateProductPromoPricing,
        mapItem,
        mapProductPromo,
        parseInteger,
        parsePromoMarkup,
        computeFlashPriceFromMarkup,
        getVariantBasePrice,
        getVariantNormalPrice,
        normalizeFlashChannel,
    },
};
