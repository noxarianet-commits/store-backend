const supabase = require('../supabase');
const vendorRegistry = require('./vendors/vendorRegistry');
const orderStatusService = require('./orderStatusService');
const cacheService = require('./cacheService');
const { normalizeNotePhoneNumber } = require('../utils/phoneUtils');
const { resolveOrderBasePrice } = require('../utils/orderCost');
const {
    findMeloNominalFallbackCandidates,
    isMeloSkuUnavailableError,
    markMeloSkuUnavailable,
    variantCost,
} = require('../utils/meloFallback');
const { logger } = require('../utils/logger');

const fulfillmentLog = logger.child({ job: 'order-fulfillment' });

/**
 * Service to handle order fulfillment centrally.
 * Implements atomic locking to prevent race conditions from multiple triggers
 * (webhook, cron polling, on-demand status check) causing duplicate transactions.
 */
class OrderFulfillmentService {
    /**
     * Build vendor-appropriate order payload from standard order record.
     */
    _buildOrderPayload(vendorName, order, variantId) {
        const isPostpaid = order.order_type === 'postpaid' ||
            order.account_details?.type === 'postpaid' ||
            order.account_details?.postpaid === true;
        // Meter / customer numbers (PLN token) are not phone numbers either.
        const isMeterTarget = order.account_details?.target_type === 'meter';

        const rawNote = order.account_details?.target || order.account_details?.sekalipay_note || order.account_details?.note || '-';
        // Bill customer numbers must be passed through exactly as entered.
        // Meter / customer numbers are digits only, never phone numbers.
        let note = isPostpaid
            ? String(rawNote)
            : (isMeterTarget ? String(rawNote).replace(/\D/g, '') : normalizeNotePhoneNumber(rawNote));
        let zoneId = isPostpaid
            ? null
            : (order.account_details?.zone_id || order.account_details?.zoneId || null);

        // Extract zone_id if formatted as USER_ID(ZONE_ID)
        if (!isPostpaid && !isMeterTarget && typeof note === 'string') {
            const match = note.match(/^([^\(\)]+)\(([^\(\)]+)\)$/);
            if (match) {
                note = match[1].trim();
                if (!zoneId) zoneId = match[2].trim();
            }
        }

        if (vendorName === 'sekalipay') {
            const cartItem = {
                item_id: parseInt(variantId) || variantId,
                quantity: 1,
                note,
            };
            if (zoneId) cartItem.zone_id = String(zoneId);

            return {
                carts: [cartItem],
                accountDetails: order.account_details,
            };
        }

        if (vendorName === 'okeconnect') {
            return {
                variantId,
                sku: variantId,
                product: variantId,
                dest: note,
                target: note,
                zoneId,
                qty: order.account_details?.provider_qty,
                accountDetails: order.account_details,
            };
        }

        if (vendorName === 'melo') {
            return {
                variantId,
                sku: variantId,
                target: note,
                zoneId,
                accountDetails: order.account_details,
            };
        }

        // Generic fallback for future vendors
        return {
            variantId,
            sku: variantId,
            product: variantId,
            dest: note,
            target: note,
            zoneId,
            accountDetails: order.account_details,
        };

    }

    /**
     * Refund saldo untuk order yang gagal. Guest checkout (tanpa user_id)
     * tidak punya saldo tujuan dan tetap dibiarkan FAILED.
     *
     * Order QRIS yang sudah dibayar ikut direfund sebesar pg_total; order
     * saldo memakai price. Status akhir diurus settleFailedOrder
     * (REFUNDED / REFUND_PENDING / FAILED).
     */
    async _refundIfEligible(order, message, reason) {
        const settled = await orderStatusService.settleFailedOrder(order, message, reason);

        if (settled.status === 'REFUND_PENDING') {
            fulfillmentLog.error('auto_refund_failed', {
                orderId: order.id,
                message: settled.refund?.error || settled.refund?.reason || 'unknown',
            });
        }

        return settled;
    }

    /**
     * Resolve the Melo product_variants row for an order's SKU. Orders only
     * store vendor_variant_id, so the product (brand) and nominal are looked
     * up here when a SKU becomes unavailable at the vendor.
     */
    async _resolveMeloVariantRow(order, variantId) {
        try {
            const { data, error } = await supabase
                .from('product_variants')
                .select('id, product_id, vendor_variant_id, name, base_price, sell_price, provider_meta, metadata, is_active, is_hidden, products(vendor)')
                .eq('vendor_variant_id', variantId)
                .limit(5);

            if (error) {
                fulfillmentLog.warn('melo_variant_lookup_failed', {
                    orderId: order.id,
                    variantId,
                    code: error.code,
                    message: error.message,
                });
                return null;
            }

            const rows = data || [];
            const expectedVendor = order.vendor || 'melo';
            return rows.find(row => row.products?.vendor === expectedVendor) || rows.find(row => !row.products) || rows[0] || null;
        } catch (err) {
            fulfillmentLog.warn('melo_variant_lookup_exception', {
                orderId: order.id,
                variantId,
                message: err.message,
            });
            return null;
        }
    }

    /**
     * Melo rejected the SKU as inactive/unavailable. Try the next cheapest
     * active non-Potongan SKU with the same nominal in the same product,
     * staying within the price the customer already paid (base_price <= price).
     */
    async _retryMeloOrderWithFallback(order, vendorAdapter, initialVariantId, initialResult) {
        const triedSkus = [initialVariantId];
        markMeloSkuUnavailable(initialVariantId);

        const source = await this._resolveMeloVariantRow(order, initialVariantId);
        const nominalValue = source?.provider_meta?.nominal_value;
        if (!source || !nominalValue) {
            fulfillmentLog.warn('melo_sku_failover_no_source', {
                orderId: order.id,
                fromSku: initialVariantId,
                hasVariant: Boolean(source),
                nominalValue: nominalValue || null,
            });
            return {
                result: initialResult,
                variantId: initialVariantId,
                variantRow: null,
                triedSkus,
                productId: source?.product_id || null,
                nominalValue: nominalValue || null,
            };
        }

        const paidPrice = Number(order.price);
        const maxCost = Number.isFinite(paidPrice) && paidPrice > 0 ? paidPrice : Infinity;
        const { data: candidates, error } = await findMeloNominalFallbackCandidates(supabase, {
            productId: source.product_id,
            nominalValue,
            excludeVariantIds: [initialVariantId],
        });
        if (error) {
            fulfillmentLog.warn('melo_sku_failover_lookup_failed', {
                orderId: order.id,
                productId: source.product_id,
                nominalValue,
                code: error.code,
            });
        }

        const affordable = (candidates || [])
            .filter(candidate => variantCost(candidate) <= maxCost)
            .slice(0, 3);

        if (affordable.length === 0) {
            fulfillmentLog.warn('melo_sku_failover_exhausted', {
                orderId: order.id,
                fromSku: initialVariantId,
                triedSkus,
                nominalValue,
                candidateCount: (candidates || []).length,
                reason: 'no_affordable_candidate',
            });
            return {
                result: initialResult,
                variantId: initialVariantId,
                variantRow: null,
                triedSkus,
                productId: source.product_id,
                nominalValue,
            };
        }

        let lastResult = initialResult;
        for (let i = 0; i < affordable.length; i++) {
            const candidate = affordable[i];
            const sku = candidate.vendor_variant_id;
            const attemptNo = i + 1;
            const buyerTrxId = `${order.id}-M${attemptNo + 1}`;
            const nextBasePrice = resolveOrderBasePrice(candidate, order.account_details?.provider_qty);

            fulfillmentLog.warn('melo_sku_failover_attempt', {
                orderId: order.id,
                fromSku: initialVariantId,
                toSku: sku,
                attempt: attemptNo,
                buyerTrxId,
                paidPrice,
                nextBasePrice,
            });

            // Persist the attempt's SKU + buyer_trx_id first so an immediate
            // Melo webhook can find the order by vendor_order_id.
            await supabase
                .from('orders')
                .update({
                    vendor_variant_id: sku,
                    variant: candidate.name || order.variant,
                    ...(nextBasePrice !== null ? { base_price: nextBasePrice } : {}),
                    vendor_order_id: buyerTrxId,
                })
                .eq('id', order.id);

            const payload = this._buildOrderPayload('melo', order, sku);
            const attemptResult = await vendorAdapter.createOrder(buyerTrxId, payload);
            if (attemptResult.success) {
                fulfillmentLog.info('melo_sku_failover_succeeded', {
                    orderId: order.id,
                    fromSku: initialVariantId,
                    toSku: sku,
                    attempt: attemptNo,
                    buyerTrxId,
                });
                return {
                    result: attemptResult,
                    variantId: sku,
                    variantRow: candidate,
                    triedSkus,
                    productId: source.product_id,
                    nominalValue,
                };
            }

            lastResult = attemptResult;
            fulfillmentLog.warn('melo_sku_failover_attempt_failed', {
                orderId: order.id,
                fromSku: initialVariantId,
                toSku: sku,
                attempt: attemptNo,
                buyerTrxId,
                errorCode: attemptResult.error_code || null,
                message: attemptResult.message || null,
            });

            if (!isMeloSkuUnavailableError(attemptResult)) {
                return {
                    result: attemptResult,
                    variantId: initialVariantId,
                    variantRow: null,
                    triedSkus,
                    productId: source.product_id,
                    nominalValue,
                };
            }

            triedSkus.push(sku);
            markMeloSkuUnavailable(sku);
        }

        fulfillmentLog.warn('melo_sku_failover_exhausted', {
            orderId: order.id,
            fromSku: initialVariantId,
            triedSkus,
            nominalValue,
        });
        return {
            result: lastResult,
            variantId: initialVariantId,
            variantRow: null,
            triedSkus,
            productId: source.product_id,
            nominalValue,
        };
    }

    /**
     * Hide SKUs that Melo rejected as unavailable and, if the nominal has no
     * visible active SKU left, promote the cheapest active non-Potongan one.
     * Best-effort: never throws into fulfillment.
     */
    async _demoteMeloUnavailableSkus(orderId, productId, nominalValue, failedSkus) {
        if (!productId || !Array.isArray(failedSkus) || failedSkus.length === 0) return;

        const uniqueSkus = [...new Set(failedSkus.map(sku => String(sku || '').trim()).filter(Boolean))];
        if (uniqueSkus.length === 0) return;

        let mutated = false;
        try {
            for (const sku of uniqueSkus) {
                const { error } = await supabase
                    .from('product_variants')
                    .update({ is_active: false, is_hidden: true })
                    .eq('product_id', productId)
                    .eq('vendor_variant_id', sku);
                if (error) {
                    fulfillmentLog.warn('melo_variant_auto_demote_failed', {
                        orderId, productId, sku, code: error.code,
                    });
                } else {
                    mutated = true;
                    fulfillmentLog.warn('melo_variant_auto_demoted', { orderId, productId, sku });
                }
            }

            if (nominalValue) {
                const { data: remaining } = await findMeloNominalFallbackCandidates(supabase, {
                    productId,
                    nominalValue,
                    excludeVariantIds: uniqueSkus,
                    includeRuntimeBlocked: true,
                    limit: 50,
                });
                const active = remaining || [];
                if (active.length > 0 && !active.some(v => v.is_hidden !== true)) {
                    const promote = active[0];
                    const { error: promoteError } = await supabase
                        .from('product_variants')
                        .update({ is_hidden: false })
                        .eq('id', promote.id);
                    if (promoteError) {
                        fulfillmentLog.warn('melo_variant_auto_promote_failed', {
                            orderId, productId, sku: promote.vendor_variant_id, code: promoteError.code,
                        });
                    } else {
                        mutated = true;
                        fulfillmentLog.info('melo_variant_auto_promoted', {
                            orderId,
                            productId,
                            nominalValue,
                            sku: promote.vendor_variant_id,
                        });
                    }
                }
            }
        } catch (err) {
            fulfillmentLog.warn('melo_variant_auto_demote_exception', {
                orderId, productId, message: err.message,
            });
        } finally {
            if (mutated) cacheService.invalidateHome();
        }
    }

    /**
     * Claims the order atomically and processes fulfillment to vendor.
     * @param {Object} order The order object from database
     * @returns {Promise<{success: boolean, skipped?: boolean, message?: string}>}
     */
    async fulfillOrder(order) {
        const orderId = order.id;
        const variantId = order.vendor_variant_id || null;
        let vendorName = order.vendor || order.account_details?.vendor;

        // Auto-detect vendor if missing or misattributed
        if (!vendorName || (vendorName === 'sekalipay' && variantId && isNaN(variantId))) {
            try {
                const { data: vRow } = await supabase
                    .from('product_variants')
                    .select('product_id, products(vendor)')
                    .eq('vendor_variant_id', variantId)
                    .maybeSingle();

                if (vRow?.products?.vendor) {
                    vendorName = vRow.products.vendor;
                    fulfillmentLog.info('vendor_auto_corrected', { orderId, vendor: vendorName });
                }
            } catch (e) {
                fulfillmentLog.warn('vendor_auto_lookup_failed', { orderId, message: e.message });
            }
        }

        if (!vendorName) vendorName = 'sekalipay';
        fulfillmentLog.debug('claiming_order', { orderId, vendor: vendorName, variantId });

        try {
            // 1. Atomic Claim: UPDATE ... WHERE id = ? AND status = 'PENDING'
            const { data: updatedOrders, error: updateError } = await supabase
                .from('orders')
                .update({ status: 'PROCESSING_LOCK', vendor: vendorName })
                .eq('id', orderId)
                .eq('status', 'PENDING')
                .select('id');

            if (updateError) {
                fulfillmentLog.error('claim_failed', { orderId, code: updateError.code, message: updateError.message });
                return { success: false, message: 'Database error during claim' };
            }

            // 2. Skip if already claimed by another worker
            if (!updatedOrders || updatedOrders.length === 0) {
                fulfillmentLog.debug('order_already_claimed', { orderId });
                return { success: true, skipped: true };
            }

            fulfillmentLog.info('claim_succeeded', { orderId, vendor: vendorName });

            // 3. Resolve Vendor Adapter
            let vendorAdapter;
            try {
                vendorAdapter = vendorRegistry.get(vendorName);
            } catch (err) {
                fulfillmentLog.error('vendor_adapter_missing', { orderId, vendor: vendorName, message: err.message });
                await supabase
                    .from('orders')
                    .update({ status: 'FAILED', error_message: `Vendor ${vendorName} tidak didukung` })
                    .eq('id', orderId);

                await this._refundIfEligible(
                    order,
                    `Vendor ${vendorName} tidak didukung`,
                    `Refund otomatis: vendor ${vendorName} tidak didukung`
                );
                return { success: false, message: 'Unsupported vendor' };
            }

            if (!variantId) {
                const errMsg = 'variant_id / sku tidak ditemukan di order';
                await supabase.from('orders').update({ status: 'FAILED', error_message: errMsg }).eq('id', orderId);
                fulfillmentLog.error('variant_missing', { orderId, vendor: vendorName });

                await this._refundIfEligible(
                    order,
                    errMsg,
                    `Refund otomatis: ${errMsg}`
                );
                return { success: false, message: errMsg };
            }


            // 4. Delegate to vendor adapter
            const orderPayload = this._buildOrderPayload(vendorName, order, variantId);
            let vendorResult = await vendorAdapter.createOrder(orderId, orderPayload);
            let finalVariantId = variantId;
            let finalVariantRow = null;

            if (!vendorResult.success && vendorName === 'melo' && isMeloSkuUnavailableError(vendorResult)) {
                fulfillmentLog.warn('melo_order_sku_unavailable', {
                    orderId,
                    variantId,
                    errorCode: vendorResult.error_code || null,
                    message: vendorResult.message || null,
                });
                const failover = await this._retryMeloOrderWithFallback(order, vendorAdapter, variantId, vendorResult);
                vendorResult = failover.result;
                finalVariantId = failover.variantId;
                finalVariantRow = failover.variantRow;
                if (failover.productId && failover.triedSkus?.length) {
                    await this._demoteMeloUnavailableSkus(
                        orderId,
                        failover.productId,
                        failover.nominalValue,
                        failover.triedSkus
                    );
                }
            }

            if (!vendorResult.success) {
                const errMsg = vendorResult.message || `Pesanan gagal di vendor ${vendorName}`;
                fulfillmentLog.error('vendor_order_failed', {
                    orderId,
                    vendor: vendorName,
                    sku: finalVariantId,
                    errorCode: vendorResult.error_code || null,
                    message: errMsg,
                });

                await supabase
                    .from('orders')
                    .update({
                        status: 'FAILED',
                        error_message: errMsg,
                    })
                    .eq('id', orderId);

                await this._refundIfEligible(
                    order,
                    errMsg,
                    `Refund otomatis: transaksi vendor gagal untuk ${orderId}`
                );

                return { success: false, message: errMsg };
            }

            const vendorOrderId = vendorResult.vendorOrderId || vendorResult.data?.ref_id || orderId;
            const vendorInvoice = vendorResult.invoice || vendorResult.data?.invoice || null;

            fulfillmentLog.info('vendor_order_created', { orderId, vendor: vendorName, vendorOrderId });

            const sn = vendorResult.sn || null;
            const updatedAccountDetails = {
                ...order.account_details,
                ...(sn ? { sn, serial_number: sn, licenses: [sn] } : {}),
            };

            const processingUpdate = {
                status: 'PROCESSING',
                vendor_status: 'pending',
                vendor_order_id: vendorOrderId,
                vendor_invoice: vendorInvoice || sn,
                account_details: updatedAccountDetails,
            };
            if (String(finalVariantId) !== String(variantId)) {
                processingUpdate.vendor_variant_id = finalVariantId;
                if (finalVariantRow?.name) processingUpdate.variant = finalVariantRow.name;
                const finalBasePrice = resolveOrderBasePrice(finalVariantRow, order.account_details?.provider_qty);
                if (finalBasePrice !== null) processingUpdate.base_price = finalBasePrice;
            }

            // 5. Update order to PROCESSING
            await supabase
                .from('orders')
                .update(processingUpdate)
                .eq('id', orderId);

            return { success: true };


        } catch (err) {
            fulfillmentLog.error('order_fulfillment_exception', { orderId, error: err });
            await supabase
                .from('orders')
                .update({ status: 'FAILED', error_message: err.message })
                .eq('id', orderId);

            await this._refundIfEligible(
                order,
                err.message,
                `Refund otomatis: fulfillment error untuk ${orderId}`
            );

            return { success: false, message: err.message };
        }
    }
}

module.exports = new OrderFulfillmentService();
