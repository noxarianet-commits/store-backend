const supabase = require('../supabase');
const vendorRegistry = require('./vendors/vendorRegistry');
const orderStatusService = require('./orderStatusService');
const { normalizeNotePhoneNumber } = require('../utils/phoneUtils');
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
            const vendorResult = await vendorAdapter.createOrder(orderId, orderPayload);

            if (!vendorResult.success) {
                const errMsg = vendorResult.message || `Pesanan gagal di vendor ${vendorName}`;
                fulfillmentLog.error('vendor_order_failed', { orderId, vendor: vendorName, message: errMsg });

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

            // 5. Update order to PROCESSING
            await supabase
                .from('orders')
                .update({
                    status: 'PROCESSING',
                    vendor_status: 'pending',
                    vendor_order_id: vendorOrderId,
                    vendor_invoice: vendorInvoice || sn,
                    account_details: updatedAccountDetails,
                })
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
