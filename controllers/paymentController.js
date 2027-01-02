const supabase = require('../supabase');
const crypto = require('crypto');
const paymentGatewayService = require('../services/paymentGatewayService');
const sekalipayGatewayService = require('../services/sekalipayGatewayService');
const dyqrisGatewayService = require('../services/dyqrisGatewayService');
const paymentPollingService = require('../services/paymentPollingService');
const vendorRegistry = require('../services/vendors/vendorRegistry');
const cacheService = require('../services/cacheService');
const balanceService = require('../services/balanceService');
const orderFulfillmentService = require('../services/orderFulfillmentService');
const { findProductByAnyId, findProductByExternalId, findVariantByPublicId, resolveCheckoutVariant } = require('../utils/productLookup');
const { findMeloNominalFallbackCandidates, parseNominalValue, variantCost } = require('../utils/meloFallback');
const { withReadRetry, isTransientError } = require('../utils/dbRetry');
const { logger } = require('../utils/logger');
const { normalizePhoneNumber, normalizeNotePhoneNumber } = require('../utils/phoneUtils');
const { isMandatoryValidationEnabled } = require('../utils/settingFlags');
const { getActivePaymentGateway } = require('../services/paymentSettings');
const orderStatusService = require('../services/orderStatusService');
const { isAvailableForChannel } = require('../utils/channel');
const { sanitizeAccountDetails } = require('../utils/orderPresenter');
const { resolveOrderBasePrice } = require('../utils/orderCost');
const flashSaleService = require('../services/flashSaleService');

// ══════════════════════════════════════════════════════════════════════════
// HELPERS
// ══════════════════════════════════════════════════════════════════════════

function generateOrderId() {
    const ts = Date.now().toString(36).toUpperCase();
    const rand = Math.random().toString(36).substr(2, 5).toUpperCase();
    return `NX-${ts}-${rand}`;
}

/**
 * Normalize the order target that is stored in account_details.
 *
 * Meter / customer numbers (PLN token) are digits only and must never be
 * phone-normalized, because a meter ID may start with 62 or 8.
 */
function buildAccountTarget(note, matchedVariant) {
    if (!note) return null;
    const isMeterTarget = matchedVariant?.provider_meta?.target_type === 'meter';
    return isMeterTarget ? String(note).replace(/\D/g, '') : normalizeNotePhoneNumber(note);
}

/**
 * Token akses order. Order ID bisa ditebak, jadi ID bukan bukti kepemilikan.
 * Token ini yang membuktikan request benar-benar berasal dari pembeli.
 */
function generateOrderAccessToken() {
    return crypto.randomBytes(32).toString('hex');
}

/**
 * Perbandingan string yang aman terhadap timing attack.
 * Returns true hanya bila keduanya identik.
 */
function safeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    try {
        return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
    } catch (err) {
        return false;
    }
}

/**
 * Caller (pembeli) sah untuk order ini bila salah satu terpenuhi:
 *   - req.user.id cocok dengan order.user_id, atau
 *   - header X-Order-Token cocok dengan order.order_access_token
 *
 * Mengembalikan null bila tidak sah. Penolakan sengaja disamarkan jadi 404
 * supaya penyerang tidak bisa membedakan "order tidak ada" dari "bukan milikmu".
 */
function authorizeOrderAccess(req, order) {
    if (req.user && order.user_id && req.user.id === order.user_id) return order;

    const provided = req.headers['x-order-token'];
    if (order.order_access_token && safeEqual(provided, order.order_access_token)) return order;

    return null;
}

/**
 * Generate unique payment code (1–100) not used by any active PENDING order.
 */
async function generateUniqueCode() {
    const { data: pendingOrders } = await supabase
        .from('orders')
        .select('unique_code')
        .eq('status', 'PENDING')
        .gt('unique_code', 0)
        .limit(500);

    const usedCodes = new Set((pendingOrders || []).map(o => o.unique_code));

    let code;
    let attempts = 0;
    do {
        code = Math.floor(Math.random() * 100) + 1;
        attempts++;
    } while (usedCodes.has(code) && attempts < 200);

    if (usedCodes.has(code)) {
        code = Math.floor(Math.random() * 100) + 1;
    }

    return code;
}

// ══════════════════════════════════════════════════════════════════════════
// POST /api/payments/create
// ══════════════════════════════════════════════════════════════════════════

async function createPayment(req, res) {
    let flashReservationActive = false;
    let pendingFlashOrderId = null;

    try {
        // 1. Cek status toko (buka/tutup)
        const { data: statusSetting, error: statusError } = await supabase
            .from('settings')
            .select('*')
            .eq('key', 'shop_status')
            .maybeSingle();

        let shopOpen = true;
        if (!statusError && statusSetting) {
            shopOpen = statusSetting.value?.isOpen !== false;
        }

        if (!shopOpen) {
            return res.status(403).json({
                error: statusSetting?.value?.message || 'Toko sedang tutup. Silakan coba lagi nanti.'
            });
        }

        const {
            vendor = 'sekalipay',
            product_id,
            variant_id,
            sku,
            variant_name,
            product_name,
            amount,
            customer_name,
            wa_number,
            email,
            note,
            customer_id,
            user_id,
            zone_id,
            provider_qty,
            payment_type = 'gateway',
            flash_sale_item_id,
        } = req.body;

        // 2. Validasi input umum
        if (!amount || !wa_number || !email) {
            return res.status(400).json({ error: 'amount, wa_number, dan email wajib diisi' });
        }
        if (typeof amount !== 'number' || amount <= 0) {
            return res.status(400).json({ error: 'amount harus berupa angka positif' });
        }

        const targetVariantId = String(variant_id || sku || '');
        if (!targetVariantId && !product_id) {
            return res.status(400).json({ error: 'variant_id / sku wajib diisi' });
        }


        // 3. Query produk & variant secara unified
        let dbProduct = null;
        if (product_id) {
            const { data, error } = await findProductByAnyId(
                supabase,
                product_id,
                '*, product_variants(*)'
            );

            if (error) {
                logger.error('order_product_lookup_failed', {
                    productId: product_id,
                    code: error.code,
                });
                return res.status(500).json({ error: 'Gagal memuat produk' });
            }

            dbProduct = data;
        }

        // Fallback: cari produk via targetVariantId di tabel product_variants
        if (!dbProduct && targetVariantId) {
            const { data: vRow, error: variantError } = await findVariantByPublicId(
                supabase,
                targetVariantId,
                'id, product_id, vendor_variant_id'
            );

            if (variantError) {
                logger.error('order_variant_lookup_failed', {
                    variantId: targetVariantId,
                    code: variantError.code,
                });
                return res.status(500).json({ error: 'Gagal memuat varian produk' });
            }

            if (vRow?.product_id) {
                const { data, error } = await findProductByAnyId(
                    supabase,
                    vRow.product_id,
                    '*, product_variants(*)'
                );
                if (error) {
                    logger.error('order_variant_product_lookup_failed', {
                        productId: vRow.product_id,
                        code: error.code,
                    });
                    return res.status(500).json({ error: 'Gagal memuat produk' });
                }
                dbProduct = data;
            }
        }

        if (!dbProduct && sku) {
            const { data, error } = await findProductByExternalId(
                supabase,
                sku,
                '*, product_variants(*)'
            );
            if (error) {
                logger.error('order_sku_product_lookup_failed', { sku, code: error.code });
                return res.status(500).json({ error: 'Gagal memuat produk' });
            }
            dbProduct = data;
        }

        if (!dbProduct || dbProduct.is_active === false) {
            return res.status(404).json({ error: 'Produk tidak ditemukan atau sedang tidak aktif' });
        }

        // App-only products must never be purchasable through the web route,
        // even if someone knows the product ID and bypasses the catalog.
        if (!isAvailableForChannel(dbProduct, 'web')) {
            return res.status(404).json({ error: 'Produk tidak ditemukan atau sedang tidak aktif' });
        }

        // Bill products require the inquiry -> quote -> order flow. Never let
        // them fall through the generic prepaid checkout, even if an admin
        // accidentally enables the web channel.
        if (dbProduct.product_type === 'postpaid') {
            return res.status(400).json({ error: 'Produk tagihan hanya dapat dibeli melalui aplikasi.' });
        }

        // Cari varian yang cocok. Embedded product_variants dari PostgREST
        // dibatasi 1000 baris, jadi produk besar (mis. DANA Melo 3.640 SKU)
        // di-resolve lewat query langsung; bila varian milik produk lain
        // (state klien lama/product_id mismatch), pakai produk pemiliknya.
        const resolvedVariant = await resolveCheckoutVariant(supabase, dbProduct, {
            variantId: targetVariantId,
            sku,
            variantName: variant_name,
        });
        if (resolvedVariant.error) {
            logger.error('order_variant_resolve_failed', {
                productId: product_id,
                code: resolvedVariant.error.code,
            });
            return res.status(500).json({ error: 'Gagal memuat varian produk' });
        }

        if (resolvedVariant.product && String(resolvedVariant.product.id) !== String(dbProduct.id)) {
            const fallbackProduct = resolvedVariant.product;
            if (fallbackProduct.is_active === false || !isAvailableForChannel(fallbackProduct, 'web')) {
                return res.status(404).json({ error: 'Produk tidak ditemukan atau sedang tidak aktif' });
            }
            if (fallbackProduct.product_type === 'postpaid') {
                return res.status(400).json({ error: 'Produk tagihan hanya dapat dibeli melalui aplikasi.' });
            }
            dbProduct = fallbackProduct;
        }

        let matchedVariant = resolvedVariant.variant;
        let meloNominalFallback = null;
        const hasExplicitFlashItem = flash_sale_item_id !== undefined && flash_sale_item_id !== null && String(flash_sale_item_id).trim() !== '';

        if (!matchedVariant || matchedVariant.is_active === false || matchedVariant.is_hidden === true) {
            // Melo: SKU bisa berubah nonaktif di vendor di sela sync harian.
            // Sebelum menolak checkout, cari SKU aktif lain dengan nominal sama
            // di produk yang sama dan tetap jual dengan harga yang sudah tampil
            // (hanya dipakai bila modal SKU pengganti masih di bawah harga bayar).
            if (dbProduct.vendor === 'melo' && !hasExplicitFlashItem) {
                const originalVariant = matchedVariant || null;
                const originalSellPrice = originalVariant
                    ? Math.ceil(Number(originalVariant.sell_price || originalVariant.price || 0))
                    : 0;
                const nominalValue = originalVariant?.provider_meta?.nominal_value
                    || parseNominalValue(originalVariant?.name || variant_name);
                const fallbackLog = {
                    productId: dbProduct.id,
                    requestedVariantId: targetVariantId,
                    originalVariantId: originalVariant?.vendor_variant_id || null,
                    nominalValue,
                    reason: originalVariant
                        ? (originalVariant.is_active === false ? 'inactive' : 'hidden')
                        : 'missing',
                };

                if (nominalValue > 0) {
                    const { data: candidates, error: fbError } = await findMeloNominalFallbackCandidates(supabase, {
                        productId: dbProduct.id,
                        nominalValue,
                        excludeInternalIds: originalVariant?.id ? [originalVariant.id] : [],
                    });

                    if (fbError) {
                        logger.warn('melo_checkout_sku_fallback_lookup_failed', {
                            ...fallbackLog,
                            code: fbError.code,
                        });
                    } else {
                        const paidAmount = Number(amount);
                        let chosen = null;
                        let skipReason = null;
                        if (originalVariant && paidAmount !== originalSellPrice) {
                            // Harga yang dikirim harus harga varian lama yang tampil.
                            skipReason = 'price_mismatch';
                        } else {
                            for (const candidate of candidates) {
                                if (originalVariant) {
                                    if (variantCost(candidate) <= paidAmount) { chosen = candidate; break; }
                                } else {
                                    // Varian lama sudah hilang: pakai kandidat yang harga
                                    // jual maupun modalnya tidak melebihi pembayaran.
                                    const candidateSell = Math.ceil(Number(candidate.sell_price || 0));
                                    if (candidateSell > 0 && candidateSell <= paidAmount && variantCost(candidate) <= paidAmount) {
                                        chosen = candidate;
                                        break;
                                    }
                                }
                            }
                            if (!chosen) skipReason = 'no_affordable_candidate';
                        }

                        if (chosen) {
                            meloNominalFallback = {
                                fromVariantId: originalVariant?.vendor_variant_id || null,
                                toVariantId: chosen.vendor_variant_id,
                                nominalValue,
                                reason: fallbackLog.reason,
                            };
                            matchedVariant = chosen;
                            logger.warn('melo_checkout_sku_fallback', {
                                ...fallbackLog,
                                toVariantId: chosen.vendor_variant_id,
                                paidAmount,
                                fallbackBasePrice: variantCost(chosen),
                            });
                        } else {
                            logger.info('melo_checkout_sku_fallback_skipped', {
                                ...fallbackLog,
                                paidAmount,
                                originalSellPrice,
                                candidateCount: candidates.length,
                                skipReason,
                            });
                        }
                    }
                } else {
                    logger.info('melo_checkout_sku_fallback_skipped', {
                        ...fallbackLog,
                        reason: 'nominal_unknown',
                    });
                }
            }

            if (!matchedVariant || matchedVariant.is_active === false || matchedVariant.is_hidden === true) {
                return res.status(404).json({ error: 'Varian produk tidak ditemukan atau sedang tidak aktif' });
            }
        }

        // Tentukan vendor sebenarnya dari produk di database
        const actualVendor = dbProduct.vendor || vendor || 'sekalipay';
        const adapter = vendorRegistry.get(actualVendor);
        if (!adapter) {
            return res.status(400).json({ error: `Vendor '${actualVendor}' tidak didukung di sistem` });
        }

        // 4. Hitung harga server-side (harga normal dari product_variants,
        //    atau harga Flash Sale live bila varian sedang promo).
        let expectedAmount = 0;
        const sellPrice = matchedVariant.sell_price || matchedVariant.price || 0;
        const isOpenDenomVariant = Boolean(matchedVariant.provider_meta && matchedVariant.provider_meta.open_denom);

        if (meloNominalFallback) {
            // Fallback SKU: harga pelanggan dikunci ke harga varian lama yang
            // tampil (amount sudah divalidasi terhadap harga varian lama di atas).
            expectedAmount = Number(amount);
        } else if (isOpenDenomVariant) {
            if (!provider_qty || typeof provider_qty !== 'number' || provider_qty <= 0) {
                return res.status(400).json({ error: 'Nominal (provider_qty) wajib diisi untuk produk ini' });
            }
            if (matchedVariant.provider_meta.min_qty && provider_qty < matchedVariant.provider_meta.min_qty) {
                return res.status(400).json({ error: `Nominal minimal adalah ${matchedVariant.provider_meta.min_qty}` });
            }
            if (matchedVariant.provider_meta.max_qty && provider_qty > matchedVariant.provider_meta.max_qty) {
                return res.status(400).json({ error: `Nominal maksimal adalah ${matchedVariant.provider_meta.max_qty}` });
            }
            expectedAmount = Math.ceil(provider_qty + sellPrice);
        } else {
            expectedAmount = Math.ceil(sellPrice);
        }

        let flashSale = null;
        let flashSaleItemId = null;
        let productPromo = null;
        if (!isOpenDenomVariant && !meloNominalFallback) {
            const explicitFlashItemId = flash_sale_item_id !== undefined && flash_sale_item_id !== null && String(flash_sale_item_id).trim() !== '';
            if (explicitFlashItemId) {
                const resolvedFlash = await flashSaleService.resolveCheckoutFlashItem({
                    itemId: flash_sale_item_id,
                    variantId: matchedVariant.id,
                    normalPrice: sellPrice,
                });
                if (!resolvedFlash.ok) {
                    return res.status(resolvedFlash.status || 409).json({
                        error: resolvedFlash.message,
                        code: resolvedFlash.code,
                    });
                }
                flashSale = resolvedFlash;
                expectedAmount = resolvedFlash.flashPrice;
            } else {
                const liveFlash = await flashSaleService.findActiveFlashItemForVariant({
                    variantId: matchedVariant.id,
                    normalPrice: sellPrice,
                });
                if (liveFlash) {
                    flashSale = liveFlash;
                    expectedAmount = liveFlash.flashPrice;
                } else {
                    // Prioritas kedua: Promo Semua Varian produk ini (tanpa
                    // kuota, jadi tidak ada reservasi). base_price order tetap
                    // modal normal, hanya harga jual yang memakai harga promo.
                    const liveProductPromo = await flashSaleService.findActiveProductPromoForVariant({
                        productId: dbProduct.id,
                        variantId: matchedVariant.id,
                        normalPrice: sellPrice,
                        basePrice: matchedVariant.base_price,
                    });
                    if (liveProductPromo) {
                        productPromo = liveProductPromo;
                        expectedAmount = liveProductPromo.flashPrice;
                    }
                }
            }
            flashSaleItemId = flashSale?.item?.id || null;
        }

        if (amount !== expectedAmount) {
            logger.warn('order_price_mismatch', { expectedAmount, receivedAmount: amount, flashSale: Boolean(flashSale), productPromo: Boolean(productPromo) });
            if (flashSale || productPromo) {
                return res.status(409).json({
                    error: 'Harga Flash Sale telah berubah. Silakan refresh halaman.',
                    code: 'FLASH_SALE_PRICE_CHANGED',
                });
            }
            return res.status(400).json({ error: 'Terjadi ketidaksesuaian harga. Silakan refresh halaman.' });
        }
        if (expectedAmount < 1000) {
            return res.status(400).json({ error: 'Minimal pembayaran Rp 1.000' });
        }

        // 5. Cek stok & saldo vendor
        const requiredVendorCost = matchedVariant.provider_meta?.open_denom
            ? (provider_qty || 0)
            : (matchedVariant.base_price || matchedVariant.sell_price || amount);

        if (actualVendor === 'okeconnect' || actualVendor === 'melo') {
            const balanceRes = await adapter.getBalance();
            // Akun Melo sandbox tidak punya saldo live, tapi order disimulasikan tanpa debit.
            const isSandbox = actualVendor === 'melo' && balanceRes.data?.is_sandbox_mode;
            if (balanceRes.success && typeof balanceRes.balance === 'number' && !isSandbox) {
                if (balanceRes.balance < requiredVendorCost) {
                    logger.warn(`${actualVendor}_balance_insufficient`, { balance: balanceRes.balance, required: requiredVendorCost });
                    return res.status(400).json({
                        error: 'Mohon maaf, saldo server sedang dalam pengisian. Silakan coba beberapa saat lagi atau pilih server lain.'
                    });
                }
            }
        } else {
            const stockCheck = await adapter.checkStock(matchedVariant.vendor_variant_id || targetVariantId);
            if (!stockCheck.success || stockCheck.available === false) {
                return res.status(400).json({
                    error: stockCheck.message || 'Maaf, stok varian ini sedang habis. Silakan coba lagi nanti.'
                });
            }
        }

        // 6. Validasi Akun Wajib (Khusus OkeConnect / Varian dengan validasi)
        // Dilewati total saat settings `mandatory_validation` nonaktif atau
        // override channel web (`mandatory_validation_web`) dimatikan admin
        // (endpoint validasi provider sedang gangguan) — transaksi tetap berjalan.
        const mandatoryValidation = await isMandatoryValidationEnabled('web');
        const isValidationNeeded = Boolean(matchedVariant.validation?.available);
        if (isValidationNeeded && !mandatoryValidation) {
            logger.info('account_validation_bypassed', {
                vendor: actualVendor,
                variantId: matchedVariant.vendor_variant_id || targetVariantId,
                product: dbProduct?.name,
            });
        }

        let resolvedCustomerName = (customer_name || wa_number || 'Pelanggan').trim();

        if (actualVendor === 'okeconnect') {
            let targetId = customer_id || user_id || (typeof note === 'string' && !note.startsWith('{') ? note : '');
            const isEwallet = dbProduct?.category?.toLowerCase().includes('wallet') ||
                /dana|ovo|gopay|gojek|shopee|linkaja|isaku|maxim/i.test(dbProduct?.name || '');

            if (isEwallet) {
                if (/[a-zA-Z]/.test(targetId)) {
                    return res.status(400).json({ error: 'Nomor tujuan e-wallet tidak boleh mengandung huruf. Masukkan nomor HP yang valid (contoh: 08123456789)' });
                }
                const normalized = normalizePhoneNumber(targetId);
                if (!normalized || !/^08[0-9]{8,13}$/.test(normalized)) {
                    return res.status(400).json({ error: 'Format nomor e-wallet tidak valid. Harus diawali 08 dengan 10-14 digit angka.' });
                }
                targetId = normalized;
            } else if (!zone_id && /^[0-9\s\-\+\(\)]+$/.test(targetId)) {
                const normalized = normalizePhoneNumber(targetId);
                if (normalized && normalized.startsWith('08')) {
                    targetId = normalized;
                }
            }

            if (isValidationNeeded) {
                if (!targetId) {
                    return res.status(400).json({
                        error: mandatoryValidation
                            ? 'User ID / Nomor Tujuan wajib diisi dan divalidasi terlebih dahulu'
                            : 'User ID / Nomor Tujuan wajib diisi',
                    });
                }

                if (mandatoryValidation) {
                    const valRes = await adapter.validateAccount({
                        variantId: matchedVariant.vendor_variant_id || targetVariantId,
                        customerId: targetId,
                        zoneId: zone_id,
                        productName: dbProduct.name,
                        brand: dbProduct.brand,
                        category: dbProduct.category,
                    });

                    if (!valRes.success || valRes.valid === false) {
                        if (valRes.message !== 'VALIDATION_NOT_AVAILABLE') {
                            return res.status(400).json({
                                error: valRes.message || 'ID Akun tujuan tidak valid atau tidak ditemukan. Mohon cek kembali ID Anda.'
                            });
                        }
                    }

                    if (valRes.data?.account_name || valRes.data?.display_name) {
                        resolvedCustomerName = valRes.data.account_name || valRes.data.display_name;
                    }
                }
            }
        } else if (actualVendor === 'melo' && matchedVariant.validation?.available && mandatoryValidation) {
            // Hanya brand e-wallet dengan game_code check-nickname yang punya
            // validation.available; brand lain (Maxim, VA, dll) lolos tanpa normalisasi nomor.
            let targetId = customer_id || user_id || (typeof note === 'string' && !note.startsWith('{') ? note : '');

            if (!targetId) {
                return res.status(400).json({
                    error: 'Nomor HP wajib diisi dan divalidasi terlebih dahulu',
                });
            }
            if (/[a-zA-Z]/.test(targetId)) {
                return res.status(400).json({ error: 'Nomor tujuan e-wallet tidak boleh mengandung huruf. Masukkan nomor HP yang valid (contoh: 08123456789)' });
            }
            const meloNormalized = normalizePhoneNumber(targetId);
            if (!meloNormalized || !/^08[0-9]{8,13}$/.test(meloNormalized)) {
                return res.status(400).json({ error: 'Format nomor e-wallet tidak valid. Harus diawali 08 dengan 10-14 digit angka.' });
            }

            const valRes = await adapter.validateAccount({
                variantId: matchedVariant.vendor_variant_id || targetVariantId,
                customerId: meloNormalized,
                zoneId: zone_id,
                productName: dbProduct.name,
                brand: dbProduct.brand,
                category: dbProduct.category,
            });

            if (!valRes.success || valRes.valid === false) {
                if (valRes.message !== 'VALIDATION_NOT_AVAILABLE') {
                    return res.status(400).json({
                        error: valRes.message || 'ID Akun tujuan tidak valid atau tidak ditemukan. Mohon cek kembali ID Anda.'
                    });
                }
            }

            if (valRes.data?.account_name || valRes.data?.display_name) {
                resolvedCustomerName = valRes.data.account_name || valRes.data.display_name;
            }
        } else if (actualVendor === 'sekalipay' && matchedVariant.validation?.available && mandatoryValidation) {
            try {
                const svcCheck = await adapter.checkValidationServices({
                    product_name: dbProduct.name,
                    search: dbProduct.name,
                });
                if (svcCheck.success && Array.isArray(svcCheck.data)) {
                    const matchedSvc = svcCheck.data.find(s =>
                        s.product_id === parseInt(dbProduct.external_id) ||
                        s.product_name?.toLowerCase() === dbProduct.name?.toLowerCase()
                    );
                    if (matchedSvc?.variants && Array.isArray(matchedSvc.variants)) {
                        const vItem = matchedSvc.variants.find(v => String(v.item_id) === targetVariantId);
                        if (vItem) {
                            const vstatus = String(vItem.status).toLowerCase();
                            if (vstatus !== 'active' && vstatus !== 'on' && vstatus !== 'true') {
                                return res.status(400).json({
                                    error: 'Varian produk ini sedang tidak aktif di penyedia. Silakan pilih varian lain.'
                                });
                            }
                        }
                    }
                }
            } catch (valErr) {
                logger.warn('sekalipay_validation_check_failed_open', { message: valErr.message });
            }
        }


        // 7. Generate order ID & unique code
        const orderId = generateOrderId();
        const orderAccessToken = generateOrderAccessToken();
        
        const variantIdForOrder = matchedVariant.vendor_variant_id || targetVariantId;

        const releaseFlashReservation = async (reason) => {
            if (!flashReservationActive) return;
            flashReservationActive = false;
            pendingFlashOrderId = null;
            try {
                await flashSaleService.releaseReservation(orderId, reason);
            } catch (releaseErr) {
                logger.warn('flash_sale_release_failed', {
                    orderId,
                    reason,
                    message: releaseErr.message,
                });
            }
        };

        // Kunci kuota Flash Sale secara atomik SEBELUM saldo didebit / invoice
        // gateway dibuat, supaya dua pembeli terakhir tidak bisa sama-sama lolos.
        if (flashSale && flashSaleItemId) {
            const reservation = await flashSaleService.reserveForOrder({
                orderId,
                itemId: flashSaleItemId,
                flashPrice: flashSale.flashPrice,
            });
            if (!reservation.success) {
                return res.status(reservation.status || 409).json({
                    error: reservation.message || 'Kuota Flash Sale tidak tersedia. Silakan refresh halaman.',
                    code: reservation.code || 'FLASH_SALE_UNAVAILABLE',
                });
            }
            flashReservationActive = true;
            pendingFlashOrderId = orderId;
        }
        
        // --- BALANCE PAYMENT FLOW ---
        if (payment_type === 'balance') {
            if (!req.user || !req.user.id) {
                await releaseFlashReservation('balance_login_required');
                return res.status(401).json({ error: 'Harap login untuk menggunakan saldo' });
            }
            
            try {
                await balanceService.debitBalance(req.user.id, amount, orderId, `Pembelian ${product_name || dbProduct.name}`);
            } catch (balErr) {
                await releaseFlashReservation('balance_debit_failed');
                return res.status(400).json({ error: balErr.message || 'Saldo tidak mencukupi atau terjadi kesalahan' });
            }
            
            // Simpan order
            const { error: dbError } = await supabase.from('orders').insert([
                {
                    id: orderId,
                    product: product_name || dbProduct.name,
                    variant: variant_name || matchedVariant.name || '-',
                    price: amount,
                    // Modal internal untuk laporan harian — tidak pernah dikirim ke API.
                    base_price: resolveOrderBasePrice(matchedVariant, provider_qty),
                    wa_number,
                    email,
                    customer_name: resolvedCustomerName,
                    payment_method: 'BALANCE',
                    payment_type: 'balance',
                    user_id: req.user.id,
                    order_access_token: orderAccessToken,
                    status: 'PENDING',
                    channel: 'web',
                    order_type: 'prepaid',
                    pg_provider: 'balance',
                    vendor: actualVendor,
                    vendor_variant_id: variantIdForOrder,
                    vendor_status: 'none',
                    pg_paid_at: new Date().toISOString(),
                    account_details: (() => {
                        const rawZoneId = zone_id || (req.body.fieldData && req.body.fieldData.zone_id);
                        const rawUserId = customer_id || user_id || (req.body.fieldData && req.body.fieldData.customer_id);
                        const isMeterTarget = matchedVariant?.provider_meta?.target_type === 'meter';
                        const accountTarget = buildAccountTarget(note, matchedVariant);
                        let finalZoneId = rawZoneId ? String(rawZoneId).trim() : null;
                        let finalUserId = rawUserId ? String(rawUserId).trim() : null;
                        if (isMeterTarget && finalUserId) {
                            finalUserId = finalUserId.replace(/\D/g, '');
                        }
                        if (!finalZoneId && note && typeof note === 'string') {
                            const match = note.match(/^([^\(\)]+)\(([^\(\)]+)\)$/);
                            if (match) {
                                finalUserId = finalUserId || match[1].trim();
                                finalZoneId = match[2].trim();
                            }
                        }
                        return {
                            vendor: actualVendor,
                            note: accountTarget,
                            target: accountTarget,
                            customer_id: finalUserId,
                            user_id: finalUserId,
                            zone_id: finalZoneId,
                            provider_qty: provider_qty ? parseInt(provider_qty) : undefined,
                            ...(isMeterTarget ? { target_type: 'meter' } : {}),
                        };
                    })(),
                    timestamp: new Date().toISOString(),
                }
            ]);
            
            if (dbError) {
                logger.error('balance_order_insert_failed', { orderId, code: dbError.code });
                // Refund balance
                await balanceService.refundBalance(req.user.id, amount, orderId, 'Refund otomatis karena gagal simpan order');
                await releaseFlashReservation('order_insert_failed');
                return res.status(500).json({ error: 'Gagal menyimpan order' });
            }

            // Order saldo sudah dibayar saat dibuat: kuota Flash Sale tetap
            // terpakai (tidak dilepas walaupun order dibatalkan/refund).
            flashReservationActive = false;
            pendingFlashOrderId = null;
            
            // Ambil data terbaru untuk fulfillment
            const { data: latestOrder } = await supabase.from('orders').select('*').eq('id', orderId).single();
            
            // Jalankan fulfillment di background tanpa await
            orderFulfillmentService.fulfillOrder(latestOrder).catch(err => {
                logger.error('balance_order_fulfillment_failed', { orderId, error: err });
            });
            
            return res.status(201).json({
                success: true,
                data: {
                    order_id: orderId,
                    access_token: orderAccessToken,
                    amount,
                    status: 'PROCESSING',
                    pg_provider: 'balance'
                }
            });
        }
        
        // --- GATEWAY PAYMENT FLOW ---
        const uniqueCode = await generateUniqueCode();
        const totalWithUniqueCode = amount + uniqueCode;

        // 8. Tentukan Payment Gateway & Buat Invoice
        const pgProvider = await getActivePaymentGateway();
        logger.info('payment_gateway_selected', { orderId, pgProvider, uniqueCode });

        let pgData, pgFee, pgTotal, pgInvoice, pgPaymentLink, pgQrLink;

        if (pgProvider === 'dyqris') {
            const dyqrisResult = await dyqrisGatewayService.createTransaction({
                refId: orderId,
                amount: amount,
                expiryMinutes: 15,
                metadata: {
                    customer_name: resolvedCustomerName,
                    email: (email || 'customer@noxarianet.web.id').trim(),
                    product_name: product_name || dbProduct.name || 'NoxariaNet Store'
                }
            });
            if (!dyqrisResult.success) {
                await releaseFlashReservation('gateway_create_failed');
                return res.status(dyqrisResult.status || 502).json({ error: `Gagal membuat pembayaran Dyqris: ${dyqrisResult.message}` });
            }
            pgData = dyqrisResult.data;
            pgFee = 0;
            pgTotal = pgData.actual_amount || amount;
            pgInvoice = pgData.id;
            pgPaymentLink = pgData.qr_image_url || null;
            pgQrLink = pgData.qr_image_url || (pgData.qr_string ? `https://api.qrserver.com/v1/create-qr-code/?size=350x350&data=${encodeURIComponent(pgData.qr_string)}` : null);

        } else if (pgProvider === 'sekalipay') {
            const sekalipayResult = await sekalipayGatewayService.createPayment({
                merchant_ref_id: orderId,
                amount: amount,
                customer_name: resolvedCustomerName,
                customer_email: (email || 'customer@noxarianet.web.id').trim(),
                customer_phone: wa_number || '08123456789',
                access_token: orderAccessToken,
                metadata: {
                    source: 'website',
                    order_id: orderId,
                    product_name: product_name || dbProduct.name || 'NoxariaNet Store'
                }
            });
            if (!sekalipayResult.success) {
                await releaseFlashReservation('gateway_create_failed');
                return res.status(sekalipayResult.status || 502).json({ error: `Gagal membuat pembayaran Sekalipay: ${sekalipayResult.message}` });
            }
            pgData = sekalipayResult.data;
            pgFee = pgData.fee || 0;
            pgTotal = pgData.total || (amount + pgFee);
            pgInvoice = pgData.invoice || pgData.merchant_ref_id;
            pgPaymentLink = pgData.payment_link || pgData.checkout_url || null;
            pgQrLink = pgData.qr_link || pgData.payment_link || null;

        } else if (pgProvider === 'fincloud') {
            const pgResult = await paymentGatewayService.createInvoice({
                nominal: amount,
            });
            if (!pgResult.success) {
                await releaseFlashReservation('gateway_create_failed');
                return res.status(pgResult.status || 502).json({ error: `Gagal membuat pembayaran: ${pgResult.message}` });
            }
            pgData = pgResult.data;
            pgFee = pgData.fee || 0;
            pgTotal = pgData.total_bayar || (amount + pgFee);
            pgInvoice = String(pgData.trx_id);
            pgPaymentLink = pgData.qr_url || null;
            pgQrLink = pgData.qr_url || (pgData.qr_string ? `https://api.qrserver.com/v1/create-qr-code/?size=400x400&data=${encodeURIComponent(pgData.qr_string)}` : null);
        } else {
            await releaseFlashReservation('unknown_gateway');
            return res.status(500).json({ error: 'Payment gateway tidak dikenali' });
        }

        const effectiveUniqueCode = pgProvider === 'dyqris'
            ? (pgData.actual_amount ? (pgData.actual_amount - amount) : 0)
            : pgProvider === 'sekalipay' || pgProvider === 'fincloud'
                ? 0
                : uniqueCode;

        // Optimistically deduct vendor balance in cache
        if (actualVendor === 'okeconnect') {
            cacheService.deductCachedBalance('okeconnect', requiredVendorCost);
        }

        // 9. Simpan order ke Supabase
        const { error: dbError } = await supabase.from('orders').insert([
            {
                id: orderId,
                product: product_name || dbProduct.name,
                variant: variant_name || matchedVariant.name || '-',
                price: amount,
                // Modal internal untuk laporan harian — tidak pernah dikirim ke API.
                base_price: resolveOrderBasePrice(matchedVariant, provider_qty),
                wa_number,
                email,
                customer_name: resolvedCustomerName,
                payment_method: 'QRIS',
                payment_type: 'gateway',
                user_id: req.user ? req.user.id : null,
                order_access_token: orderAccessToken,
                status: 'PENDING',
                channel: 'web',
                order_type: 'prepaid',

                // PG fields
                pg_provider: pgProvider,
                pg_invoice: pgInvoice,
                pg_payment_link: pgPaymentLink,
                pg_qr_link: pgQrLink,
                pg_virtual_account: null,
                pg_payment_code: 'QRIS',
                pg_fee: pgFee,
                pg_total: pgTotal,
                pg_expired_at: pgData?.expired_at || null,
                unique_code: effectiveUniqueCode,

                // Generic Vendor Fields
                vendor: actualVendor,
                vendor_order_id: null,
                vendor_variant_id: variantIdForOrder,
                vendor_status: 'none',

                // Account details
                account_details: (() => {
                    const rawZoneId = zone_id || (req.body.fieldData && req.body.fieldData.zone_id);
                    const rawUserId = customer_id || user_id || (req.body.fieldData && req.body.fieldData.customer_id);
                    const isMeterTarget = matchedVariant?.provider_meta?.target_type === 'meter';
                    const accountTarget = buildAccountTarget(note, matchedVariant);

                    let finalZoneId = rawZoneId ? String(rawZoneId).trim() : null;
                    let finalUserId = rawUserId ? String(rawUserId).trim() : null;

                    if (isMeterTarget && finalUserId) {
                        finalUserId = finalUserId.replace(/\D/g, '');
                    }

                    if (!finalZoneId && note && typeof note === 'string') {
                        const match = note.match(/^([^\(\)]+)\(([^\(\)]+)\)$/);
                        if (match) {
                            finalUserId = finalUserId || match[1].trim();
                            finalZoneId = match[2].trim();
                        }
                    }

                    return {
                        vendor: actualVendor,
                        note: accountTarget,
                        target: accountTarget,
                        customer_id: finalUserId,
                        user_id: finalUserId,
                        zone_id: finalZoneId,
                        provider_qty: provider_qty ? parseInt(provider_qty) : undefined,
                        ...(isMeterTarget ? { target_type: 'meter' } : {}),
                    };
                })(),


                timestamp: new Date().toISOString(),
            },
        ]);

        if (dbError) {
            logger.error('gateway_order_insert_failed', { orderId, code: dbError.code });
            await releaseFlashReservation('order_insert_failed');
            return res.status(500).json({ error: 'Gagal menyimpan order' });
        }

        flashReservationActive = false;
        pendingFlashOrderId = null;

        logger.info('order_created', { orderId, pgProvider, vendor: actualVendor });

        return res.status(201).json({
            success: true,
            data: {
                order_id: orderId,
                access_token: orderAccessToken,
                invoice: pgInvoice,
                amount,
                unique_code: effectiveUniqueCode,
                fee: pgFee,
                total: pgTotal,
                payment_code: 'QRIS',
                payment_link: pgPaymentLink,
                qr_link: pgQrLink,
                status: 'PENDING',
                pg_provider: pgProvider,
            },
        });
    } catch (err) {
        logger.error('payment_create_failed', { error: err });
        if (flashReservationActive && pendingFlashOrderId) {
            try {
                await flashSaleService.releaseReservation(pendingFlashOrderId, 'create_payment_exception');
            } catch (releaseErr) {
                logger.warn('flash_sale_release_exception', {
                    orderId: pendingFlashOrderId,
                    message: releaseErr.message,
                });
            }
            flashReservationActive = false;
            pendingFlashOrderId = null;
        }
        return res.status(500).json({ error: 'Gagal membuat pembayaran' });
    }
}

// In-memory map to throttle upstream Payment Gateway checks (orderId -> timestamp)
const lastVendorCheckMap = new Map();

// Periodic cleanup of stale throttle entries (every 10 minutes). Do not keep a
// serverless process alive just for this timer.
const throttleCleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, timestamp] of lastVendorCheckMap.entries()) {
        if (now - timestamp > 3600000) { // older than 1 hour
            lastVendorCheckMap.delete(key);
        }
    }
}, 600000);
if (throttleCleanupTimer.unref) throttleCleanupTimer.unref();

// Columns needed by the storefront status page and by authorizeOrderAccess().
// Everything else (email, wa_number, proof_image, payment links, ...) is not
// required on every poll and only increases egress.
const ORDER_STATUS_FIELDS = [
    'id',
    'status',
    'product',
    'variant',
    'price',
    'payment_method',
    'payment_type',
    'pg_provider',
    'pg_invoice',
    'pg_paid_at',
    'pg_expired_at',
    'error_message',
    'account_details',
    'user_id',
    'order_access_token',
].join(',');

/**
 * Remove credentials and (for the slim view) customer PII before sending an
 * order row to the browser.
 */
function toSafeOrderResponse(order, { slim }) {
    const out = { ...order };
    delete out.order_access_token;
    // Modal internal — hanya untuk laporan admin, tidak boleh bocor ke pembeli.
    delete out.base_price;
    out.account_details = sanitizeAccountDetails(out.account_details);

    if (slim) {
        delete out.user_id;
        delete out.email;
        delete out.wa_number;
        delete out.customer_name;
    }

    return out;
}

// ══════════════════════════════════════════════════════════════════════════
// GET /api/payments/status/:orderId
// ══════════════════════════════════════════════════════════════════════════

async function getPaymentStatus(req, res) {
    try {
        const { orderId } = req.params;
        const force = req.query.force === 'true';
        const slim = req.query.view === 'slim';
        const columns = slim ? ORDER_STATUS_FIELDS : '*';

        res.set('Cache-Control', 'no-store');

        let { data, error } = await withReadRetry(async () => {
            const result = await supabase
                .from('orders')
                .select(columns)
                .eq('id', orderId)
                .maybeSingle();

            // Supabase resolves with { error }, it does not throw. Re-throw
            // only transient errors so withReadRetry can retry them.
            if (result.error && isTransientError(result.error)) throw result.error;
            return result;
        });

        if (error) {
            if (error.code === 'PGRST116') {
                return res.status(404).json({ error: 'Order tidak ditemukan' });
            }
            logger.error('order_status_read_failed', { orderId, code: error.code });
            return res.status(500).json({ error: 'Gagal memeriksa status pesanan' });
        }
        if (!data) {
            return res.status(404).json({ error: 'Order tidak ditemukan' });
        }

        // Akses harus dibuktikan: pemilik order (req.user.id) atau X-Order-Token.
        // Order ID bisa ditebak, jadi id saja tidak cukup.
        if (!authorizeOrderAccess(req, data)) {
            return res.status(404).json({ error: 'Order tidak ditemukan' });
        }

        // Jika order masih PENDING, throttle pengecekan ke API vendor Payment Gateway
        // Regular poll: minimal interval 60 detik (1 menit++)
        // Manual refresh (?force=true): minimal interval 15 detik
        if (data.status === 'PENDING' && data.pg_invoice) {
            const now = Date.now();
            const lastCheck = lastVendorCheckMap.get(orderId) || 0;
            const minInterval = force ? 15000 : 60000;

            if (now - lastCheck >= minInterval) {
                lastVendorCheckMap.set(orderId, now);
                try {
                    await paymentPollingService.processOrder(data);
                    const { data: updatedData } = await supabase
                        .from('orders')
                        .select(columns)
                        .eq('id', orderId)
                        .maybeSingle();

                    if (updatedData) {
                        return res.json({ data: toSafeOrderResponse(updatedData, { slim }) });
                    }
                } catch (vendorErr) {
                    logger.warn('order_vendor_status_check_failed', {
                        orderId,
                        code: vendorErr.code,
                        message: vendorErr.message,
                    });
                }
            }
        }

        // Orders that already reached the vendor have no PG invoice to poll
        // anymore. Ask the vendor for the latest status (throttled), including
        // paid QRIS orders, so a vendor-side failure triggers the automatic
        // refund even when the failure webhook never arrives.
        if (!slim && ['PROCESSING', 'PROCESSING_LOCK'].includes(data.status)) {
            const refreshed = await orderStatusService.refreshIfStale(data, { force });
            if (refreshed) data = refreshed;
        }

        return res.json({ data: toSafeOrderResponse(data, { slim }) });
    } catch (err) {
        logger.error('order_status_failed', { orderId: req.params.orderId, error: err });
        res.status(500).json({ error: 'Gagal memeriksa status pesanan' });
    }
}

// ══════════════════════════════════════════════════════════════════════════
// POST /api/payments/cancel
// ══════════════════════════════════════════════════════════════════════════

async function cancelPayment(req, res) {
    try {
        const { order_id } = req.body;
        if (!order_id) return res.status(400).json({ error: 'order_id wajib diisi' });

        const { data: order, error: fetchError } = await supabase
            .from('orders')
            .select('id, status, payment_type, price, pg_provider, pg_invoice, user_id, order_access_token, account_details')
            .eq('id', order_id)
            .single();

        if (fetchError || !order) return res.status(404).json({ error: 'Order tidak ditemukan' });

        // Cegah orang membatalkan invoice milik orang lain hanya dengan.order_id
        if (!authorizeOrderAccess(req, order)) {
            return res.status(404).json({ error: 'Order tidak ditemukan' });
        }

        if (order.status !== 'PENDING') {
            return res.status(400).json({ error: `Order tidak bisa dibatalkan (status: ${order.status})` });
        }

        // Balance orders were paid at creation time. Claim before refunding so
        // fulfillment cannot consume the order in between.
        if (order.payment_type === 'balance' && order.user_id) {
            const { data: claimed, error: claimError } = await supabase
                .from('orders')
                .update({
                    status: 'REFUND_PENDING',
                    error_message: 'Dibatalkan oleh pengguna; refund diproses',
                    account_details: {
                        ...(order.account_details || {}),
                        refund_intent: 'cancelled',
                    },
                })
                .eq('id', order.id)
                .eq('status', 'PENDING')
                .select('id');

            if (claimError) throw claimError;
            if (!claimed || claimed.length === 0) {
                return res.status(409).json({ error: 'Order sudah diproses dan tidak bisa dibatalkan' });
            }

            try {
                await balanceService.refundBalance(
                    order.user_id,
                    order.price,
                    order.id,
                    'Refund otomatis: pesanan dibatalkan oleh pengguna'
                );
            } catch (refundErr) {
                logger.error('payment_cancel_refund_failed', {
                    orderId: order.id,
                    message: refundErr.message,
                });
                return res.status(500).json({ error: 'Refund gagal diproses. Silakan hubungi CS.' });
            }

            await supabase
                .from('orders')
                .update({ status: 'CANCELLED' })
                .eq('id', order.id)
                .eq('status', 'REFUND_PENDING');

            return res.json({ success: true, message: 'Invoice berhasil dibatalkan dan saldo dikembalikan' });
        }

        // FinCloud tidak punya endpoint cancel. Cek status dulu: bila ternyata
        // sudah dibayar, jangan batalkan — proses fulfillment order tersebut.
        if (order.pg_provider === 'fincloud' && order.pg_invoice) {
            try {
                await paymentPollingService.processOrder({
                    id: order.id,
                    pg_provider: 'fincloud',
                    pg_invoice: order.pg_invoice,
                });
            } catch (checkErr) {
                logger.warn('fincloud_cancel_status_check_failed', {
                    orderId: order.id,
                    message: checkErr.message,
                });
            }

            const { data: latest } = await supabase
                .from('orders')
                .select('status')
                .eq('id', order.id)
                .maybeSingle();

            if (latest && latest.status !== 'PENDING') {
                if (latest.status === 'CANCELLED') {
                    await flashSaleService.releaseReservationForOrder(order.id, 'cancelled_by_user');
                    return res.json({ success: true, message: 'Invoice berhasil dibatalkan' });
                }
                return res.status(409).json({
                    error: 'Pembayaran sudah diterima. Pesanan sedang diproses dan tidak dapat dibatalkan.',
                });
            }
        }

        await supabase.from('orders').update({ status: 'CANCELLED' }).eq('id', order_id);
        await flashSaleService.releaseReservationForOrder(order.id, 'cancelled_by_user');
        return res.json({ success: true, message: 'Invoice berhasil dibatalkan' });
    } catch (err) {
        logger.error('payment_cancel_failed', { orderId: req.body?.order_id, error: err });
        res.status(500).json({ error: 'Gagal membatalkan pembayaran' });
    }
}

module.exports = { createPayment, getPaymentStatus, cancelPayment, getActivePaymentGateway };
