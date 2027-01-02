const VendorAdapter = require('./VendorAdapter');
const axios = require('axios');
const crypto = require('crypto');
const cacheService = require('../cacheService');
const { normalizePhoneNumber } = require('../../utils/phoneUtils');
const { logger } = require('../../utils/logger');

const meloLog = logger.child({ job: 'melo' });

const DEFAULT_BASE_URL = 'https://api.melostore.id/api/v1/h2h';
const DEFAULT_MARKUP = 1000;
const PAGE_LIMIT = 500;

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Parse the nominal value out of a Melo product name.
 * E-wallet product names are literally "Rp. 10.000" / "Rp. 1.000.000".
 */
function parseNominalValue(name) {
    const digits = String(name || '').replace(/\D/g, '');
    if (!digits) return 0;
    const value = parseInt(digits, 10);
    return Number.isFinite(value) ? value : 0;
}

/**
 * "Potongan Rp1.000" routes are cheaper on paper, but their delivered-amount
 * semantics are not documented in the catalog. They start hidden and never
 * win the default-visible slot until verified, so a customer can never be
 * charged full price for a reduced delivery.
 */
function isPotonganType(typeName) {
    return /^potongan\b/i.test(String(typeName || '').trim());
}

/**
 * Pick the default-visible SKU per nominal: the cheapest active non-Potongan
 * SKU (ties broken by sku_code for stability). Potongan-only nominals get no
 * visible SKU by default.
 */
function pickVisibleWinnerSkus(items) {
    const groups = new Map();
    for (const item of items) {
        if (!item?.sku_code) continue;
        const nominal = parseNominalValue(item.name);
        const key = nominal > 0 ? `n:${nominal}` : `name:${String(item.name || '').toLowerCase()}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
    }

    const winners = new Set();
    for (const group of groups.values()) {
        const candidates = group
            .filter(item => item.status === 'active' && !isPotonganType(item.type_name))
            .sort((a, b) =>
                (Number(a.price) || 0) - (Number(b.price) || 0) ||
                String(a.sku_code).localeCompare(String(b.sku_code)));
        if (candidates.length > 0) winners.add(String(candidates[0].sku_code));
    }
    return winners;
}

/**
 * Map a Melo brand/product name to a check-nickname game_code. Only these
 * e-wallets can be validated through POST /check-nickname.
 */
function resolveGameCode(text) {
    const haystack = String(text || '').toLowerCase();
    if (/shopeepay|shopee/.test(haystack)) return 'shopeepay';
    if (/gopay|go[\s-]?pay|gojek/.test(haystack)) return 'gopay';
    if (/link\s?aja/.test(haystack)) return 'linkaja';
    if (/i\.?saku/.test(haystack)) return 'isaku';
    if (/ovo/.test(haystack)) return 'ovo';
    if (/dana/.test(haystack)) return 'dana';
    return null;
}

/**
 * Convert a Melo inquiry form into our required_fields shape. The first
 * field is the customer target (phone number for e-wallets), the second is
 * the zone, and any remaining fields keep their form key (additional_data).
 */
function formToRequiredFields(form) {
    const fields = Array.isArray(form?.fields) ? form.fields : [];
    if (fields.length === 0) {
        return [{
            key: 'customer_id',
            label: 'Nomor HP Tujuan',
            type: 'tel',
            required: true,
            placeholder: 'Contoh: 08123456789',
        }];
    }

    return fields.map((field, idx) => {
        const key = idx === 0 ? 'customer_id' : (idx === 1 ? 'zone_id' : (field.key || `field_${idx}`));
        const label = field.name || field.key || 'Data';
        const isPhone = idx === 0 && /hp|telepon|phone|whatsapp/i.test(label);
        const type = isPhone
            ? 'tel'
            : (['text', 'tel', 'number', 'select', 'textarea'].includes(field.type) ? field.type : 'text');

        const out = { key, label, type, required: field.required !== false };
        if (field.placeholder) out.placeholder = field.placeholder;
        else if (isPhone) out.placeholder = 'Contoh: 08123456789';
        if (Array.isArray(field.options) && field.options.length > 0) out.options = field.options;
        return out;
    });
}

function normalizeStatus(status) {
    const s = String(status || '').toLowerCase();
    if (s === 'success') return 'success';
    if (s === 'failed' || s === 'refunded') return 'failed';
    return 'processing';
}

/**
 * Melo H2H (melostore.id) vendor adapter — regular catalog, header auth
 * (X-API-Key + X-Secret-Key), HMAC-SHA256 webhook.
 *
 * Scope: parent category "Ewallet" brands only. One unified product per
 * Melo brand, one variant per sku_code. The same nominal is sold through
 * several routes at different prices, so per nominal only the cheapest
 * active Saldo-type SKU starts visible (see pickVisibleWinnerSkus).
 */
class MeloAdapter extends VendorAdapter {
    constructor() {
        super('melo');
        this.baseURL = String(process.env.MELO_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
        this.apiKey = process.env.MELO_API_KEY || '';
        this.secretKey = process.env.MELO_SECRET_KEY || '';
        this.webhookSecret = process.env.MELO_WEBHOOK_SECRET || '';

        const sandboxEnv = process.env.MELO_SANDBOX_MODE;
        this.sandboxMode = (sandboxEnv === undefined || sandboxEnv === '')
            ? null
            : String(sandboxEnv).toLowerCase() === 'true';

        this.client = axios.create({
            baseURL: this.baseURL,
            timeout: 30000,
            headers: {
                'Accept': 'application/json',
                'X-API-Key': this.apiKey,
                'X-Secret-Key': this.secretKey,
            },
        });
    }

    _handleError(error, context, extra = {}) {
        if (error.response) {
            const { status, data } = error.response;
            meloLog.error('melo_request_failed', {
                context,
                ...extra,
                status,
                errorCode: data?.error_code || null,
                message: data?.message || error.message,
            });
            return {
                success: false,
                status,
                message: data?.message || data?.error_code || 'UNKNOWN_ERROR',
                error_code: data?.error_code || null,
                errors: data?.errors || null,
                data,
            };
        }
        meloLog.error('melo_request_failed', { context, ...extra, message: error.message });
        return {
            success: false,
            status: 0,
            message: 'NETWORK_ERROR',
            errors: { network: [error.message] },
        };
    }

    _retryAfterMs(error) {
        const raw = error.response?.headers?.['retry-after'];
        const seconds = parseInt(raw, 10);
        if (Number.isFinite(seconds) && seconds > 0) {
            return Math.min(seconds * 1000, 60000);
        }
        return 2000;
    }

    /** GET with a single retry on HTTP 429 (respecting Retry-After). */
    async _get(path, params) {
        try {
            return await this.client.get(path, { params });
        } catch (error) {
            if (error.response?.status === 429) {
                await sleep(this._retryAfterMs(error));
                return await this.client.get(path, { params });
            }
            throw error;
        }
    }

    async _fetchEwalletBrands() {
        const res = await this._get('/pricelists/categories');
        const brands = Array.isArray(res.data?.data) ? res.data.data : [];
        return brands.filter(b => /e-?wallet/i.test(String(b?.category?.name || '')));
    }

    async _fetchBrandItems(brandId) {
        const items = [];
        let thumbnail = null;
        let cursor = null;

        for (let page = 0; page < 50; page++) {
            const params = { brand_id: brandId, limit: PAGE_LIMIT };
            if (cursor) params.cursor = cursor;

            const res = await this._get('/pricelists', params);
            const data = Array.isArray(res.data?.data) ? res.data.data : [];
            const pageForms = res.data?.meta?.inquiry_forms && !Array.isArray(res.data.meta.inquiry_forms)
                ? res.data.meta.inquiry_forms
                : {};

            if (!thumbnail) {
                const metaBrand = (res.data?.meta?.brands || []).find(b => Number(b.id) === Number(brandId));
                thumbnail = metaBrand?.thumbnail || null;
            }

            for (const item of data) {
                items.push({ ...item, __form: pageForms[item.inquiry_form_key] || null });
            }

            const pagination = res.data?.meta?.pagination || {};
            if (!pagination.has_more || !pagination.next_cursor) break;
            cursor = pagination.next_cursor;
        }

        return { items, thumbnail };
    }

    _normalizeBrand(brand, items, thumbnail) {
        const seenSkus = new Set();
        const uniqueItems = [];
        for (const item of items) {
            const sku = String(item?.sku_code || '').trim();
            if (!sku || seenSkus.has(sku)) continue;
            seenSkus.add(sku);
            uniqueItems.push(item);
        }

        const winners = pickVisibleWinnerSkus(uniqueItems);
        const gameCode = resolveGameCode(brand.name || '');

        const variants = uniqueItems.map(item => {
            const sku = String(item.sku_code);
            const isActive = item.status === 'active';
            const basePrice = Math.ceil(Number(item.price) || 0);
            const form = item.__form || null;

            return {
                vendor_variant_id: sku,
                name: item.name || sku,
                base_price: basePrice,
                markup: DEFAULT_MARKUP,
                sell_price: basePrice + DEFAULT_MARKUP,
                stock: isActive ? 9999 : 0,
                order_process: 'auto',
                is_active: isActive,
                is_hidden: !(isActive && winners.has(sku)),
                required_fields: formToRequiredFields(form),
                validation: { available: Boolean(gameCode) },
                provider_meta: {
                    nominal_value: parseNominalValue(item.name),
                    nominal_label: item.name || null,
                    type_name: item.type_name || null,
                    server_code: item.server_code || null,
                    server_name: item.server_name || null,
                    brand_id: brand.brand_id,
                },
                metadata: {
                    sku,
                    brand_id: brand.brand_id,
                    brand_slug: brand.slug || null,
                    category_name: item.category_name || null,
                    type_name: item.type_name || null,
                    server_code: item.server_code || null,
                    server_name: item.server_name || null,
                    raw_status: item.status || null,
                    inquiry_form_key: item.inquiry_form_key || null,
                    form_fields: Array.isArray(form?.fields) ? form.fields : [],
                    form_notice: form?.notice?.id || null,
                },
            };
        }).sort((a, b) =>
            (a.provider_meta.nominal_value - b.provider_meta.nominal_value) ||
            (a.base_price - b.base_price));

        return {
            vendor: 'melo',
            external_id: `melo-ew-${brand.brand_id}`,
            category: 'E-Wallet',
            name: `${brand.name} (Melo)`,
            brand: brand.name,
            icon: null,
            image: thumbnail || null,
            is_active: true,
            product_type: 'prepaid',
            available_channels: ['web', 'app'],
            metadata: {
                vendor: 'melo',
                brand_id: brand.brand_id,
                slug: brand.slug || null,
                originalName: brand.name,
                parentCategory: brand.category?.name || null,
                types: (brand.type || []).map(t => t.name),
            },
            variants,
        };
    }

    /**
     * Fetch the regular Ewallet catalog: categories first, then pricelists
     * per brand with cursor pagination. A brand that fails to load is
     * reported via preserve_external_ids so a full sync never deactivates it.
     */
    async fetchProducts() {
        try {
            const brands = await this._fetchEwalletBrands();
            if (brands.length === 0) {
                return { success: false, message: 'Katalog Ewallet Melo kosong atau format tidak valid' };
            }

            const products = [];
            const preserveExternalIds = [];

            for (const brand of brands) {
                try {
                    const { items, thumbnail } = await this._fetchBrandItems(brand.brand_id);
                    if (items.length === 0) {
                        preserveExternalIds.push(`melo-ew-${brand.brand_id}`);
                        continue;
                    }
                    products.push(this._normalizeBrand(brand, items, thumbnail));
                } catch (error) {
                    meloLog.warn('melo_brand_fetch_failed', {
                        brandId: brand.brand_id,
                        message: error.response?.data?.message || error.message,
                    });
                    preserveExternalIds.push(`melo-ew-${brand.brand_id}`);
                }
            }

            if (products.length === 0) {
                return {
                    success: false,
                    message: 'Semua brand Ewallet Melo gagal diambil',
                    preserve_external_ids: preserveExternalIds,
                };
            }

            const variantCount = products.reduce((sum, p) => sum + p.variants.length, 0);
            meloLog.info('melo_catalog_fetched', {
                brands: products.length,
                variants: variantCount,
                preserved: preserveExternalIds.length,
            });

            return {
                success: true,
                data: products,
                preserve_external_ids: preserveExternalIds,
                serverTime: new Date().toISOString(),
            };
        } catch (error) {
            return this._handleError(error, 'fetchProducts');
        }
    }

    async fetchProductDetail() {
        return { success: true, data: null };
    }

    async checkStock() {
        return { success: true, available: true, stock: 9999 };
    }

    async getBalance(options = {}) {
        const cacheKey = cacheService.KEYS.VENDOR_BALANCE('melo');
        if (!options.force) {
            const cached = cacheService.get(cacheKey);
            if (cached !== undefined) return cached;
        }

        try {
            if (!this.apiKey || !this.secretKey) {
                return {
                    success: false,
                    message: 'Kredensial Melo (MELO_API_KEY/MELO_SECRET_KEY) belum dikonfigurasi di .env',
                };
            }

            const res = await this._get('/profile/balance');
            const d = res.data?.data || {};
            const balance = Number(d.h2h_balance) || 0;

            const result = {
                success: true,
                balance,
                data: {
                    balance,
                    is_sandbox_mode: Boolean(d.is_sandbox_mode),
                    h2h_balance: d.h2h_balance,
                    usd_idr_rate: d.usd_idr_rate,
                    display_usd_idr_rate: d.display_usd_idr_rate,
                },
            };

            cacheService.set(cacheKey, result, 60);
            return result;
        } catch (error) {
            return this._handleError(error, 'getBalance');
        }
    }

    /**
     * Validate an e-wallet phone number through Melo check-nickname.
     * Brands without a game_code fail open (local format check only).
     * Billing/quota problems (402/429/502) also fail open after the local
     * format check; a 404 means the number is not registered.
     */
    async validateAccount(params = {}) {
        const rawTarget = params.customerId || params.customer_id || params.user_id || params.target;
        if (!rawTarget) {
            return { success: false, valid: false, message: 'Nomor tujuan wajib diisi' };
        }

        const target = String(rawTarget).trim();
        const gameCode = resolveGameCode(
            `${params.productName || ''} ${params.brand || ''} ${params.category || ''}`);

        if (!gameCode) {
            return {
                success: true,
                valid: true,
                validation_available: false,
                message: 'VALIDATION_NOT_AVAILABLE',
                data: { account_name: target, display_name: target },
            };
        }

        if (/[a-zA-Z]/.test(target)) {
            return {
                success: false,
                valid: false,
                message: 'Nomor tujuan e-wallet tidak boleh mengandung huruf. Masukkan nomor HP valid (contoh: 08123456789)',
            };
        }
        const normalized = normalizePhoneNumber(target);
        if (!normalized || !/^08[0-9]{8,13}$/.test(normalized)) {
            return {
                success: false,
                valid: false,
                message: 'Format nomor e-wallet tidak valid. Harus diawali 08 dengan 10-14 digit angka.',
            };
        }

        try {
            // No retry here: every check can consume free quota or be billed.
            const res = await this.client.post('/check-nickname', {
                game_code: gameCode,
                customer_target: normalized,
            });
            const username = res.data?.data?.username || normalized;
            return {
                success: true,
                valid: true,
                data: {
                    account_name: username,
                    display_name: username,
                    username,
                    game_code: gameCode,
                    region: res.data?.data?.region || null,
                },
            };
        } catch (error) {
            const status = error.response?.status;
            if (status === 404) {
                return {
                    success: false,
                    valid: false,
                    status,
                    message: 'Nomor tujuan tidak ditemukan atau belum terdaftar di layanan ini.',
                };
            }
            if (status === 402 || status === 429 || status === 502) {
                return {
                    success: true,
                    valid: true,
                    validation_available: false,
                    message: 'VALIDATION_NOT_AVAILABLE',
                    data: { account_name: normalized, display_name: normalized },
                };
            }
            const handled = this._handleError(error, 'validateAccount');
            return { success: false, valid: false, status: handled.status, message: handled.message, errors: handled.errors };
        }
    }

    /** POST /transaction with one idempotent retry (same buyer_trx_id). */
    async _postTransaction(payload) {
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                return await this.client.post('/transaction', payload, {
                    headers: { 'Content-Type': 'application/json' },
                });
            } catch (error) {
                const status = error.response?.status;
                const retryable = !error.response || status === 429 || status >= 500;
                if (!retryable || attempt === 1) throw error;
                await sleep(status === 429 ? this._retryAfterMs(error) : 700);
            }
        }
        throw new Error('unreachable');
    }

    /**
     * Create a regular Melo transaction. `buyer_trx_id` is our order id, so
     * lookups and callbacks match on it; the Melo UUID is kept in data.
     * max_price is intentionally omitted (Melo automatic pricing rule).
     */
    async createOrder(refId, orderData = {}) {
        const sku = orderData.sku || orderData.variantId || orderData.product;
        const target = orderData.target || orderData.dest || orderData.customer_target;
        if (!sku || !target) {
            return { success: false, message: 'sku_code dan customer_target wajib diisi untuk order Melo' };
        }

        const payload = {
            sku_code: String(sku),
            customer_target: String(target),
            buyer_trx_id: String(refId).slice(0, 64),
        };
        if (orderData.zoneId) payload.customer_target_zone = String(orderData.zoneId);

        const additional = orderData.accountDetails?.additional_data || orderData.additional_data;
        if (additional && typeof additional === 'object' && !Array.isArray(additional) && Object.keys(additional).length > 0) {
            payload.additional_data = additional;
        }
        if (this.sandboxMode !== null) payload.sandbox_mode = this.sandboxMode;

        try {
            const res = await this._postTransaction(payload);
            const data = res.data?.data || {};
            const status = normalizeStatus(data.status);
            const base = {
                vendorOrderId: String(refId),
                sn: data.serial_number || null,
                invoice: null,
                data: { ...data, transaction_id: data.id || null, ref_id: String(refId) },
            };

            if (status === 'failed') {
                meloLog.warn('melo_order_create_failed', {
                    refId: String(refId),
                    sku: String(sku),
                    vendorStatus: data.status || null,
                    errorCode: data.error_code || null,
                    message: data.message || data.error_code || 'Transaksi gagal di Melo',
                });
                return {
                    ...base,
                    success: false,
                    message: data.message || data.error_code || 'Transaksi gagal di Melo',
                    error_code: data.error_code || null,
                };
            }
            meloLog.info('melo_order_created', {
                refId: String(refId),
                sku: String(sku),
                status: status === 'success' ? 'success' : 'processing',
                transactionId: data.id || null,
            });
            return { ...base, success: true, status: status === 'success' ? 'success' : 'processing' };
        } catch (error) {
            return this._handleError(error, 'createOrder', { refId: String(refId), sku: String(sku) });
        }
    }

    /**
     * GET /transaction/{id} accepts both the Melo UUID and our buyer_trx_id.
     * `refId` here is the buyer_trx_id we stored as vendor_order_id.
     */
    async checkOrderStatus(refId) {
        try {
            const res = await this._get(`/transaction/${encodeURIComponent(String(refId || ''))}`);
            const data = res.data?.data || {};
            const status = normalizeStatus(data.status);

            if (status === 'success') {
                return {
                    success: true,
                    status: 'success',
                    sn: data.serial_number || null,
                    data: { ...data, raw: data.message || undefined },
                };
            }
            if (status === 'failed') {
                return {
                    success: true,
                    status: 'failed',
                    message: data.message || data.error_code || 'Transaksi gagal di Melo',
                    data,
                };
            }
            return { success: true, status: 'processing', data };
        } catch (error) {
            return this._handleError(error, 'checkOrderStatus', { refId: String(refId || '') });
        }
    }

    /**
     * Verify X-H2H-Signature: hex HMAC-SHA256 of the raw body with the
     * webhook secret. `payload` must be the raw body (string or Buffer).
     */
    verifyWebhookSignature(payload, signature, secret) {
        const sec = secret || this.webhookSecret;
        if (!sec || !signature) return false;

        const raw = Buffer.isBuffer(payload)
            ? payload
            : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload || {}), 'utf8');
        const expected = crypto.createHmac('sha256', sec).update(raw).digest('hex');
        const sig = String(signature).toLowerCase().trim();
        if (!/^[a-f0-9]{64}$/.test(sig)) return false;

        try {
            return crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'));
        } catch {
            return false;
        }
    }

    parseWebhookEvent(body) {
        const data = body || {};
        return {
            event: data.event || 'transaction.result',
            vendorOrderId: data.buyer_trx_id || data.id || null,
            transactionId: data.id || null,
            status: normalizeStatus(data.status),
            sn: data.serial_number || null,
            data,
        };
    }
}

module.exports = MeloAdapter;
module.exports.__test = {
    parseNominalValue,
    isPotonganType,
    pickVisibleWinnerSkus,
    resolveGameCode,
    formToRequiredFields,
    normalizeStatus,
};
