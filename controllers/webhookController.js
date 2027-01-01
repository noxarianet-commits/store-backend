const crypto = require('crypto');
const supabase = require('../supabase');
const paymentGatewayService = require('../services/paymentGatewayService');
const sekalipayGatewayService = require('../services/sekalipayGatewayService');
const dyqrisGatewayService = require('../services/dyqrisGatewayService');
const emailService = require('../services/emailService');
const orderFulfillmentService = require('../services/orderFulfillmentService');
const orderStatusService = require('../services/orderStatusService');
const pushService = require('../services/pushService');
const vendorRegistry = require('../services/vendors/vendorRegistry');
const { logger } = require('../utils/logger');

// ══════════════════════════════════════════════════════════════════════════
// HELPER — Sekalipay Reseller Webhook Signature Verification
// ══════════════════════════════════════════════════════════════════════════

function buildSekalipaySignature(refId, invoice, status, secret) {
    return crypto
        .createHash('sha256')
        .update(`${refId}:${invoice}:${status}:${secret}`)
        .digest('hex');
}

function timingSafeCompare(a, b) {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

// ══════════════════════════════════════════════════════════════════════════
// HANDLER 1 — POST /api/webhooks/payment-gateway
// Dipanggil FinCloud saat pembayaran QRIS user berhasil dikonfirmasi.
// ══════════════════════════════════════════════════════════════════════════

async function handlePaymentGatewayWebhook(req, res) {
    const payload = req.body || {};
    const reffId = String(payload.reff_id || payload.external_id || '').trim();
    const event = payload.event || '';
    const status = payload.status || (event === 'payment.success' ? 'success' : '');
    const signature = req.headers['x-signature'] || req.headers['signature'] || payload.signature || '';
    const isTest = payload.is_test === 'true' || payload.is_test === true || event === 'webhook.test';

    logger.debug('fincloud_callback_received', { reffId, event, status });

    // 1. Validasi signature jika disertakan
    if (signature) {
        const isValidSig = paymentGatewayService.verifyWebhookSignature({
            reffId,
            status: event || status,
            receivedSignature: signature,
            rawBody: req.rawBody || '',
        });

        if (!isValidSig) {
            logger.warn('fincloud_webhook_signature_invalid');
            return res.status(401).json({ error: 'Invalid signature' });
        }
    }

    if (isTest) {
        return res.status(200).send('TEST_OK');
    }

    const isSuccess = event === 'payment.success' || status === 'success' || status === 'paid';
    if (!isSuccess) {
        return res.status(200).json({ message: 'Event not payment.success, ignored' });
    }

    if (!reffId) {
        return res.status(400).json({ error: 'reff_id missing' });
    }

    // --- TOPUP FLOW ---
    if (reffId.startsWith('TOPUP-')) {
        const balanceService = require('../services/balanceService');
        const { data: tx, error: fetchTxErr } = await supabase
            .from('balance_transactions')
            .select('*')
            .or(`reference_id.eq.${reffId},pg_invoice.eq.${reffId}`)
            .maybeSingle();

        if (fetchTxErr) {
            logger.error('fincloud_topup_lookup_failed', {
                reffId,
                code: fetchTxErr.code,
                message: fetchTxErr.message,
            });
            return res.status(500).json({ error: 'Database error' });
        }

        if (!tx) {
            logger.sampled(
                'warn',
                `fincloud_topup_not_found:${reffId}`,
                60000,
                'fincloud_topup_not_found',
                { reffId }
            );
            return res.status(404).json({ error: 'Topup not found' });
        }

        if (tx.status !== 'pending') {
            return res.status(200).json({ message: 'Topup already processed' });
        }

        try {
            await balanceService.creditTopup(tx);
            logger.info('fincloud_topup_credited', { reffId });
            return res.status(200).json({ status: true, message: 'Topup success' });
        } catch (err) {
            logger.error('fincloud_topup_credit_failed', { reffId, error: err });
            return res.status(500).json({ error: 'Failed to credit balance' });
        }
    }
    // ------------------

    // 2. Ambil order dari Supabase (reff_id = orderId atau pg_invoice)
    const { data: order, error: fetchError } = await supabase
        .from('orders')
        .select('*')
        .or(`id.eq.${reffId},pg_invoice.eq.${reffId}`)
        .maybeSingle();

    if (fetchError) {
        logger.error('fincloud_order_lookup_failed', {
            reffId,
            code: fetchError.code,
            message: fetchError.message,
        });
        return res.status(500).json({ error: 'Database error' });
    }

    if (!order) {
        // Repeated callbacks for the same legacy ID are rate-limited to one
        // warning per minute per reference.
        logger.sampled(
            'warn',
            `fincloud_order_not_found:${reffId}`,
            60000,
            'fincloud_order_not_found',
            { reffId }
        );
        return res.status(404).json({ error: 'Order not found' });
    }

    if (order.status !== 'PENDING') {
        return res.status(200).json({ message: 'Order already processed' });
    }

    // 3. Simpan rrn & total_bayar jika ada ke account_details
    const updatedDetails = {
        ...(order.account_details || {}),
        ...(payload.rrn ? { rrn: payload.rrn } : {}),
        ...(payload.total_bayar ? { pg_total_paid: payload.total_bayar } : {}),
    };

    // 4. Update pg_paid_at & proses fulfillment
    const { error: updateError } = await supabase
        .from('orders')
        .update({
            pg_paid_at: payload.timestamp || new Date().toISOString(),
            account_details: updatedDetails,
        })
        .eq('id', order.id);

    if (updateError) {
        logger.error('fincloud_order_update_failed', {
            orderId: order.id,
            code: updateError.code,
            message: updateError.message,
        });
        return res.status(500).json({ error: 'Database error' });
    }

    const fulfillmentResult = await orderFulfillmentService.fulfillOrder(order);
    if (!fulfillmentResult.success && !fulfillmentResult.skipped) {
        logger.error('fincloud_fulfillment_failed', {
            orderId: order.id,
            message: fulfillmentResult.message,
        });
    }

    return res.status(200).json({ status: true, message: 'OK' });
}

// ══════════════════════════════════════════════════════════════════════════
// HANDLER 2 — POST /api/webhooks/sekalipay
// Dipanggil Sekalipay Reseller saat order selesai/gagal.
// ══════════════════════════════════════════════════════════════════════════

async function handleSekalipayWebhook(req, res) {
    const receivedSig = req.headers['x-signature'] || '';
    const event = req.headers['x-event'] || req.body?.event || '';

    console.log(`[Webhook/Sekalipay] Received event: ${event}`);

    const payload = req.body;
    const data = payload?.data || {};
    const refId = data.ref_id || '';
    const invoice = data.invoice || '';
    const dataStatus =
        event === 'webhook.test'
            ? 'test'
            : (data.status || data.item?.status || '');

    // 1. Verifikasi signature
    const webhookSecret = process.env.SEKALIPAY_WEBHOOK_SECRET || '';
    const expectedSig = buildSekalipaySignature(refId, invoice, dataStatus, webhookSecret);

    if (!timingSafeCompare(receivedSig, expectedSig)) {
        console.warn('[Webhook/Sekalipay] Invalid signature — request ditolak.');
        return res.status(401).json({ error: 'Invalid signature' });
    }

    if (event === 'webhook.test') {
        return res.sendStatus(200);
    }

    // 2. Ambil order dari Supabase
    const { data: order, error: fetchError } = await supabase
        .from('orders')
        .select('*')
        .or(`vendor_order_id.eq.${refId},id.eq.${refId}`)
        .maybeSingle();

    if (fetchError || !order) {
        console.error(`[Webhook/Sekalipay] Order ref_id=${refId} tidak ditemukan.`);
        return res.sendStatus(200);
    }

    // 3. order.completed
    if (event === 'order.completed') {
        if (order.status === 'COMPLETED') {
            return res.sendStatus(200);
        }

        const items = data.items || [];
        const allLicenses = [];

        items.forEach((item) => {
            if (Array.isArray(item.licenses)) {
                allLicenses.push(...item.licenses);
            }
        });

        const accountDetails = {
            ...order.account_details,
            type: 'auto',
            licenses: allLicenses,
            raw_items: items,
            completed_at: payload.timestamp || new Date().toISOString(),
        };

        // Vendor sukses terlambat setelah order sempat FAILED + direfund:
        // tarik kembali saldo refund supaya pembeli tidak gratis.
        const wasFailed = ['FAILED', 'REFUND_PENDING', 'REFUNDED'].includes(
            String(order.status || '').toUpperCase()
        );
        if (wasFailed) {
            const reversal = await orderStatusService.reverseAutoRefund(order);
            accountDetails.refund_reversed = reversal.reversed === true;
            if (reversal.reversed) {
                accountDetails.refund_reversed_at = new Date().toISOString();
            } else if (reversal.error) {
                accountDetails.balance_reconcile_pending = reversal.error;
            }
        }

        const { error: updateError } = await supabase
            .from('orders')
            .update({
                status: 'COMPLETED',
                account_details: accountDetails,
                vendor_status: 'success',
                vendor_invoice: invoice,
            })
            .eq('id', order.id);

        if (updateError) {
            console.error(`[Webhook/Sekalipay] Gagal update order ${order.id}:`, updateError.message);
        } else {
            console.log(`[Webhook/Sekalipay] Order ${order.id} COMPLETED. Licenses: ${allLicenses.length}`);
            emailService.sendOrderCompletedEmail({
                ...order,
                account_details: accountDetails,
                vendor_invoice: invoice,
            }).catch(err => console.error(`[Webhook/Sekalipay] Email completed gagal:`, err.message));

            await pushService.notifyOrderCompleted({
                ...order,
                status: 'COMPLETED',
                account_details: accountDetails,
                vendor_invoice: invoice,
            });
        }

        return res.sendStatus(200);
    }

    // 4. order.canceled / refunded
    if (event === 'order.canceled' || event === 'order.refunded') {
        const errorMsg = event === 'order.refunded'
            ? 'Nomor tujuan salah atau tidak valid (refund)'
            : 'Order dibatalkan oleh Sekalipay';

        const { data: failedRows, error: failedError } = await supabase
            .from('orders')
            .update({
                status: 'FAILED',
                error_message: errorMsg,
                vendor_status: 'failed',
                vendor_invoice: invoice,
            })
            .eq('id', order.id)
            .in('status', ['PROCESSING', 'PROCESSING_LOCK', 'FAILED', 'REFUND_PENDING'])
            .select('id');

        if (failedError) {
            console.error(`[Webhook/Sekalipay] Gagal menandai order ${order.id} FAILED:`, failedError.message);
            return res.sendStatus(200);
        }

        if (!failedRows || failedRows.length === 0) {
            console.warn(`[Webhook/Sekalipay] Order ${order.id} sudah final (${order.status}), event ${event} dilewati.`);
            return res.sendStatus(200);
        }

        const settled = await orderStatusService.settleFailedOrder(
            order,
            errorMsg,
            `Refund otomatis: ${errorMsg}`
        );

        if (settled.status === 'COMPLETED') {
            console.warn(`[Webhook/Sekalipay] Order ${order.id} sudah COMPLETED, notifikasi gagal dilewati.`);
            return res.sendStatus(200);
        }

        console.log(`[Webhook/Sekalipay] Order ${order.id} ${event} (status: ${settled.status}).`);
        emailService.sendOrderFailedEmail(order)
            .catch(err => console.error(`[Webhook/Sekalipay] Email failed gagal:`, err.message));

        await pushService.notifyOrderFailed({
            ...order,
            status: settled.status,
            error_message: errorMsg,
        });

        return res.sendStatus(200);
    }

    return res.sendStatus(200);
}

// ══════════════════════════════════════════════════════════════════════════
// HANDLER 3 — POST /api/webhooks/sekalipay-gateway
// Callback dari Sekalipay Payment Gateway (QRIS).
// ══════════════════════════════════════════════════════════════════════════

async function handleSekalipayGatewayWebhook(req, res) {
    try {
        const signature = req.headers['x-signature'] || req.headers['x-webhook-signature'] || '';
        const payloadString = req.rawBody || (typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
        
        const { secretKey } = await sekalipayGatewayService.getConfig();
        if (secretKey) {
            const isValid = sekalipayGatewayService.verifyWebhookSignature(payloadString, signature, secretKey);
            if (!isValid) {
                console.warn('[Webhook/SekalipayGateway] Invalid signature - request ditolak.');
                return res.status(401).json({ error: 'Invalid signature' });
            }
        }

        const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
        const data = body.data || body;
        const event = body.event || body.type || '';

        const merchantRefId = data.merchant_ref_id || data.ref_id || data.order_id || body.merchant_ref_id;
        const invoice = data.invoice || body.invoice;
        const status = String(data.status || body.status || '').toLowerCase();

        console.log(`[Webhook/SekalipayGateway] Received callback for ref=${merchantRefId}, invoice=${invoice}, status=${status}, event=${event}`);

        if (!merchantRefId && !invoice) {
            return res.status(400).json({ error: 'merchant_ref_id or invoice missing' });
        }

        // --- TOPUP FLOW ---
        const refForTopup = merchantRefId || invoice || '';
        if (refForTopup.startsWith('TOPUP-') || (invoice && invoice.startsWith('TOPUP-'))) {
             const balanceService = require('../services/balanceService');
             let tQuery = supabase.from('balance_transactions').select('*');
             if (merchantRefId && invoice) tQuery = tQuery.or(`reference_id.eq.${merchantRefId},pg_invoice.eq.${invoice}`);
             else if (merchantRefId) tQuery = tQuery.eq('reference_id', merchantRefId);
             else tQuery = tQuery.eq('pg_invoice', invoice);
             
             const { data: tx, error: fetchTxErr } = await tQuery.maybeSingle();

             if (fetchTxErr || !tx) {
                 console.error(`[Webhook/SekalipayGateway] Topup ${merchantRefId} tidak ditemukan.`);
                 return res.status(200).json({ received: true });
             }

             if (tx.status !== 'pending') {
                 return res.status(200).json({ received: true, message: 'Topup already processed' });
             }

             const isPaidTx = status === 'paid' || status === 'success' || status === 'completed' || event === 'payment.paid' || event === 'invoice.paid';
             
             if (isPaidTx) {
                 try {
                     // creditTopup (bukan creditBalance) — atomik & idempoten.
                     // creditBalance akan meng-INSERT baris ledger kedua untuk
                     // top-up yang sama dan tidak punya proteksi double-credit.
                     const creditRes = await balanceService.creditTopup(tx);
                     if (creditRes?.alreadyProcessed) {
                         console.log(`[Webhook/SekalipayGateway] Topup ${tx.reference_id} sudah pernah dikreditkan, diabaikan.`);
                     } else {
                         console.log(`[Webhook/SekalipayGateway] Topup ${tx.reference_id} berhasil dikreditkan.`);
                     }
                 } catch (err) {
                     console.error(`[Webhook/SekalipayGateway] Gagal kredit saldo untuk ${tx.reference_id}:`, err.message);
                 }
             } else if (status === 'expired' || status === 'cancelled' || status === 'failed') {
                 await supabase.from('balance_transactions').update({ status: 'cancelled' }).eq('id', tx.id);
             }
             return res.status(200).json({ received: true, status: 'OK' });
        }
        // ------------------

        // Cari order di Supabase
        let query = supabase.from('orders').select('*');
        if (merchantRefId && invoice) {
            query = query.or(`id.eq.${merchantRefId},pg_invoice.eq.${invoice}`);
        } else if (merchantRefId) {
            query = query.eq('id', merchantRefId);
        } else {
            query = query.eq('pg_invoice', invoice);
        }

        const { data: order, error: fetchError } = await query.maybeSingle();

        if (fetchError || !order) {
            console.error(`[Webhook/SekalipayGateway] Order ref=${merchantRefId} invoice=${invoice} tidak ditemukan.`);
            return res.status(200).json({ received: true });
        }

        if (order.status !== 'PENDING') {
            return res.status(200).json({ received: true, message: 'Order already processed' });
        }

        // Cek status keberhasilan bayar
        const isPaid = status === 'paid' || status === 'success' || status === 'completed' || event === 'payment.paid' || event === 'invoice.paid';

        if (isPaid) {
            const paidAt = data.paid_at || new Date().toISOString();
            await supabase
                .from('orders')
                .update({ pg_paid_at: paidAt })
                .eq('id', order.id);

            const fulfillmentResult = await orderFulfillmentService.fulfillOrder(order);
            if (!fulfillmentResult.success && !fulfillmentResult.skipped) {
                console.error(`[Webhook/SekalipayGateway] Fulfillment order gagal untuk ${order.id}:`, fulfillmentResult.message);
            }
        } else if (status === 'expired' || status === 'cancelled' || status === 'failed') {
            await supabase
                .from('orders')
                .update({ status: 'CANCELLED', error_message: `Pembayaran ${status} di Sekalipay Gateway` })
                .eq('id', order.id);
        }

        return res.status(200).json({ received: true, status: 'OK' });
    } catch (err) {
        console.error('[Webhook/SekalipayGateway] Internal error:', err);
        return res.status(500).json({ error: err.message });
    }
}

// ══════════════════════════════════════════════════════════════════════════
// HANDLER 5 — POST /api/webhooks/dyqris
// Callback dari Dyqris Mini QRIS Gateway (transaction.paid).
// ══════════════════════════════════════════════════════════════════════════

async function handleDyqrisWebhook(req, res) {
    try {
        const signature = req.headers['x-signature'];
        const payloadString = req.rawBody || (typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
        
        const { webhookSecret } = await dyqrisGatewayService.getConfig();
        if (webhookSecret) {
            const isValid = dyqrisGatewayService.verifyWebhookSignature(payloadString, signature, webhookSecret);
            if (!isValid) {
                console.warn('[Webhook/Dyqris] Invalid signature - request ditolak.');
                return res.status(401).json({ error: 'Invalid signature' });
            }
        }

        const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
        const { event, id, ref_id, status } = body || {};

        console.log(`[Webhook/Dyqris] Received event ${event || status} for id=${id}, ref_id=${ref_id}`);

        if (!id && !ref_id) {
            return res.status(400).json({ error: 'Payload transaction ID missing' });
        }

        // --- TOPUP FLOW ---
        const refForTopup = ref_id || id || '';
        if (refForTopup.startsWith('TOPUP-') || (id && id.startsWith('TOPUP-'))) {
            const balanceService = require('../services/balanceService');
            let tQuery = supabase.from('balance_transactions').select('*');
            if (id && ref_id) tQuery = tQuery.or(`pg_invoice.eq.${id},reference_id.eq.${ref_id}`);
            else if (id) tQuery = tQuery.or(`pg_invoice.eq.${id},reference_id.eq.${id}`);
            else tQuery = tQuery.eq('reference_id', ref_id);

            const { data: tx, error: fetchTxErr } = await tQuery.maybeSingle();

            if (fetchTxErr || !tx) {
                console.error(`[Webhook/Dyqris] Topup id=${id} ref_id=${ref_id} tidak ditemukan.`);
                return res.status(200).json({ received: true });
            }

            if (tx.status !== 'pending') {
                return res.status(200).json({ received: true });
            }

            if (event === 'transaction.paid' || status === 'paid') {
                try {
                    // creditTopup (bukan creditBalance) — atomik & idempoten.
                    const creditRes = await balanceService.creditTopup(tx);
                    if (creditRes?.alreadyProcessed) {
                        console.log(`[Webhook/Dyqris] Topup ${tx.reference_id} sudah pernah dikreditkan, diabaikan.`);
                    } else {
                        console.log(`[Webhook/Dyqris] Topup ${tx.reference_id} berhasil dikreditkan.`);
                    }
                } catch (err) {
                    console.error(`[Webhook/Dyqris] Gagal kredit saldo untuk ${tx.reference_id}:`, err.message);
                }
            } else if (status === 'expired' || status === 'cancelled') {
                 await supabase.from('balance_transactions').update({ status: 'cancelled' }).eq('id', tx.id);
            }
            return res.status(200).json({ received: true });
        }
        // ------------------

        let query = supabase.from('orders').select('*');
        if (id && ref_id) {
            query = query.or(`pg_invoice.eq.${id},id.eq.${ref_id}`);
        } else if (id) {
            query = query.or(`pg_invoice.eq.${id},id.eq.${id}`);
        } else {
            query = query.eq('id', ref_id);
        }

        const { data: order, error: fetchError } = await query.maybeSingle();

        if (fetchError || !order) {
            console.error(`[Webhook/Dyqris] Order id=${id} ref_id=${ref_id} tidak ditemukan.`);
            return res.status(200).json({ received: true });
        }

        if (order.status !== 'PENDING') {
            return res.status(200).json({ received: true });
        }

        if (event === 'transaction.paid' || status === 'paid') {
            await supabase
                .from('orders')
                .update({ pg_paid_at: body.paid_at || new Date().toISOString() })
                .eq('id', order.id);

            const fulfillmentResult = await orderFulfillmentService.fulfillOrder(order);
            if (!fulfillmentResult.success && !fulfillmentResult.skipped) {
                console.error(`[Webhook/Dyqris] Fulfillment order gagal untuk ${order.id}:`, fulfillmentResult.message);
            }
        } else if (status === 'expired' || status === 'cancelled') {
            await supabase
                .from('orders')
                .update({ status: 'CANCELLED', error_message: `Transaksi Dyqris ${status}` })
                .eq('id', order.id);
        }

        return res.status(200).json({ received: true });
    } catch (err) {
        console.error('[Webhook/Dyqris] Internal error:', err);
        return res.status(500).json({ error: err.message });
    }
}

// ══════════════════════════════════════════════════════════════════════════
// HANDLER 6 — GET / POST /api/webhooks/okeconnect
// Callback dari OkeConnect saat transaksi Sukses/Gagal.
// ══════════════════════════════════════════════════════════════════════════

async function handleOkeconnectWebhook(req, res) {
    try {
        const queryParams = req.method === 'GET' ? req.query : { ...req.query, ...req.body };
        const refId = queryParams.refid || queryParams.refID || '';
        const message = queryParams.message || '';

        console.log(`[Webhook/OkeConnect] Received callback for refId=${refId}, message=${message}`);

        if (!refId && !message) {
            return res.status(400).json({ error: 'Parameter refid atau message missing' });
        }

        let adapter;
        try {
            adapter = vendorRegistry.get('okeconnect');
        } catch (err) {
            return res.status(500).json({ error: 'Vendor adapter okeconnect missing' });
        }

        const isValid = adapter.verifyWebhookSignature(req, null, process.env.OKECONNECT_CALLBACK_SECRET);
        if (!isValid) {
            console.warn('[Webhook/OkeConnect] Invalid secret token — request ditolak.');
            return res.status(401).json({ error: 'Invalid secret token' });
        }

        const event = adapter.parseWebhookEvent(req.body, req.headers, queryParams);

        // Postpaid bill inquiry callback (refId starts with BILLINQ).
        if (refId.startsWith('BILLINQ') && typeof adapter.handleBillInquiryCallback === 'function') {
            adapter.handleBillInquiryCallback(refId, event);
            console.log(`[Webhook/OkeConnect] Dispatched bill inquiry callback for ${refId} (status: ${event.status}).`);
            return res.status(200).json({ refid: refId, message: message || 'OK', status: 'bill_inquiry_processed' });
        }

        // Check if this is an account inquiry callback (refId starts with INQ)
        if (refId.startsWith('INQ') && typeof adapter.handleInquiryCallback === 'function') {
            adapter.handleInquiryCallback(refId, event);
            console.log(`[Webhook/OkeConnect] Dispatched inquiry callback for ${refId} (status: ${event.status}).`);
            return res.status(200).json({ refid: refId, message: message || 'OK', status: 'inquiry_processed' });
        }

        // Cari order di Supabase
        const { data: order, error: fetchError } = await supabase
            .from('orders')
            .select('*')
            .or(`vendor_order_id.eq.${refId},id.eq.${refId}`)
            .eq('vendor', 'okeconnect')
            .maybeSingle();

        if (fetchError || !order) {
            console.warn(`[Webhook/OkeConnect] Order refId=${refId} tidak ditemukan di database.`);
            return res.status(200).json({ refid: refId, message, status: 'order_not_found' });
        }


        if (order.status === 'COMPLETED') {
            return res.status(200).json({ refid: refId, message, status: 'already_processed' });
        }

        // Order yang sempat ditandai FAILED (mis. karena check status memakai
        // refID yang salah) tidak boleh menutupi callback sukses dari vendor.
        // Rekonsiliasi: tandai COMPLETED dan batalkan refund otomatisnya.
        const orderWasFailed = ['FAILED', 'REFUND_PENDING', 'REFUNDED'].includes(String(order.status || '').toUpperCase());

        if (event.status === 'success' && orderWasFailed) {
            try {
                const reconciled = await orderStatusService.markCompleted(order, {
                    sn: event.sn || null,
                    data: { raw: message },
                });

                console.log(`[Webhook/OkeConnect] Order ${order.id} direkonsiliasi ke COMPLETED (sebelumnya ${order.status}).`);
                emailService.sendOrderCompletedEmail({
                    ...reconciled,
                    account_details: reconciled.account_details,
                    vendor_invoice: reconciled.vendor_invoice,
                }).catch(err => console.error(`[Webhook/OkeConnect] Email completed gagal:`, err.message));

                return res.status(200).json({ refid: refId, message, status: 'reconciled' });
            } catch (reconcileErr) {
                console.error(`[Webhook/OkeConnect] Rekonsiliasi order ${order.id} gagal:`, reconcileErr.message);
                return res.status(500).json({ error: reconcileErr.message });
            }
        }

        if (orderWasFailed) {
            return res.status(200).json({ refid: refId, message, status: 'already_processed' });
        }

        if (event.status === 'success') {
            const sn = event.sn || order.vendor_invoice || null;
            const accountDetails = {
                ...order.account_details,
                type: 'auto',
                sn: sn,
                serial_number: sn,
                licenses: sn ? [sn] : [],
                raw_callback_message: message,
                completed_at: new Date().toISOString(),
            };


            const { error: updateError } = await supabase
                .from('orders')
                .update({
                    status: 'COMPLETED',
                    account_details: accountDetails,
                    vendor_status: 'success',
                    vendor_invoice: sn,
                })
                .eq('id', order.id);

            if (!updateError) {
                console.log(`[Webhook/OkeConnect] Order ${order.id} COMPLETED (SN: ${sn}).`);
                emailService.sendOrderCompletedEmail({
                    ...order,
                    account_details: accountDetails,
                    vendor_invoice: sn,
                }).catch(err => console.error(`[Webhook/OkeConnect] Email completed gagal:`, err.message));

                await pushService.notifyOrderCompleted({
                    ...order,
                    status: 'COMPLETED',
                    account_details: accountDetails,
                    vendor_invoice: sn,
                });
            }
        } else if (event.status === 'failed') {
            const errorMsg = message || 'Transaksi gagal di OkeConnect';

            const { data: failedRows, error: failedError } = await supabase
                .from('orders')
                .update({
                    status: 'FAILED',
                    error_message: errorMsg,
                    vendor_status: 'failed',
                })
                .eq('id', order.id)
                .in('status', ['PROCESSING', 'PROCESSING_LOCK', 'FAILED', 'REFUND_PENDING'])
                .select('id');

            if (failedError) {
                console.error(`[Webhook/OkeConnect] Gagal menandai order ${order.id} FAILED:`, failedError.message);
                return res.status(500).json({ error: failedError.message });
            }

            if (!failedRows || failedRows.length === 0) {
                console.warn(`[Webhook/OkeConnect] Order ${order.id} sudah final (${order.status}), callback gagal dilewati.`);
                return res.status(200).json({ refid: refId, message: message || 'OK', status: 'already_processed' });
            }

            const settled = await orderStatusService.settleFailedOrder(
                order,
                errorMsg,
                'Refund otomatis: Transaksi gagal di OkeConnect'
            );

            if (settled.status === 'COMPLETED') {
                console.warn(`[Webhook/OkeConnect] Order ${order.id} sudah COMPLETED, notifikasi gagal dilewati.`);
                return res.status(200).json({ refid: refId, message: message || 'OK' });
            }

            console.log(`[Webhook/OkeConnect] Order ${order.id} ${settled.status}.`);
            emailService.sendOrderFailedEmail(order)
                .catch(err => console.error(`[Webhook/OkeConnect] Email failed gagal:`, err.message));

            await pushService.notifyOrderFailed({
                ...order,
                status: settled.status,
                error_message: errorMsg,
            });
        }

        return res.status(200).json({ refid: refId, message: message || 'OK' });
    } catch (err) {
        console.error('[Webhook/OkeConnect] Internal error:', err);
        return res.status(500).json({ error: err.message });
    }
}

// ══════════════════════════════════════════════════════════════════════════
// HANDLER 7 — POST /api/webhooks/melo
// Callback final Melo H2H (success/failed). Verifikasi HMAC-SHA256 hex
// (header X-H2H-Signature) terhadap raw body dengan MELO_WEBHOOK_SECRET.
// Event non-final (action_change, follow_up_change, complaint_offer,
// product.*) di-ack 200 saja pada fase ini dan tidak menyentuh order.
// ══════════════════════════════════════════════════════════════════════════

async function handleMeloWebhook(req, res) {
    try {
        let adapter;
        try {
            adapter = vendorRegistry.get('melo');
        } catch (err) {
            return res.status(500).json({ error: 'Vendor adapter melo missing' });
        }

        const webhookSecret = process.env.MELO_WEBHOOK_SECRET || '';
        if (!webhookSecret) {
            logger.error('melo_webhook_secret_missing');
            return res.status(401).json({ error: 'Webhook secret not configured' });
        }

        const signature = req.headers['x-h2h-signature'] || '';
        const rawBody = req.rawBody || (Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '');
        if (!adapter.verifyWebhookSignature(rawBody, signature, webhookSecret)) {
            logger.warn('melo_webhook_signature_invalid');
            return res.status(401).json({ error: 'Invalid signature' });
        }

        let body;
        try {
            body = (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body))
                ? req.body
                : JSON.parse(rawBody || '{}');
        } catch {
            return res.status(400).json({ error: 'Invalid JSON body' });
        }

        const eventName = body.event || '';
        if (eventName && eventName !== 'transaction.result') {
            logger.debug('melo_webhook_event_ignored', { event: eventName, id: body.id || null });
            return res.status(200).json({ received: true });
        }

        const refId = body.buyer_trx_id || '';
        const status = String(body.status || '').toLowerCase();
        if (!refId || !['success', 'failed'].includes(status)) {
            return res.status(200).json({ received: true, ignored: true });
        }

        const { data: order, error: fetchError } = await supabase
            .from('orders')
            .select('*')
            .or(`vendor_order_id.eq.${refId},id.eq.${refId}`)
            .eq('vendor', 'melo')
            .maybeSingle();

        if (fetchError || !order) {
            logger.warn('melo_webhook_order_not_found', { refId, status });
            return res.status(200).json({ received: true, order_not_found: true });
        }

        if (String(order.status || '').toUpperCase() === 'COMPLETED') {
            return res.status(200).json({ received: true, already_processed: true });
        }

        // Simpan UUID transaksi Melo untuk rekonsiliasi manual bila perlu.
        if (body.id && order.account_details?.transaction_id !== body.id) {
            const details = { ...(order.account_details || {}), transaction_id: body.id };
            await supabase.from('orders').update({ account_details: details }).eq('id', order.id);
            order.account_details = details;
        }

        if (status === 'success') {
            // markCompleted juga membalik refund otomatis bila order sempat
            // FAILED/REFUNDED (vendor sukses terlambat).
            const completed = await orderStatusService.markCompleted(order, {
                sn: body.serial_number || null,
                data: { raw: JSON.stringify(body) },
            });

            emailService.sendOrderCompletedEmail({
                ...completed,
                account_details: completed.account_details,
                vendor_invoice: completed.vendor_invoice,
            }).catch(err => logger.error('melo_email_completed_failed', { message: err.message }));

            return res.status(200).json({ received: true, status: 'completed' });
        }

        // status === 'failed'
        const wasFailed = ['FAILED', 'REFUND_PENDING', 'REFUNDED'].includes(String(order.status || '').toUpperCase());
        if (wasFailed) {
            return res.status(200).json({ received: true, already_processed: true });
        }

        const errorMsg = body.message || body.error_code || 'Transaksi gagal di Melo';

        const { data: failedRows, error: failedError } = await supabase
            .from('orders')
            .update({
                status: 'FAILED',
                error_message: errorMsg,
                vendor_status: 'failed',
            })
            .eq('id', order.id)
            .in('status', ['PROCESSING', 'PROCESSING_LOCK', 'FAILED', 'REFUND_PENDING'])
            .select('id');

        if (failedError) {
            logger.error('melo_webhook_failed_update_failed', { orderId: order.id, message: failedError.message });
            return res.status(500).json({ error: failedError.message });
        }

        if (!failedRows || failedRows.length === 0) {
            return res.status(200).json({ received: true, already_processed: true });
        }

        const settled = await orderStatusService.settleFailedOrder(
            order,
            errorMsg,
            'Refund otomatis: Transaksi gagal di Melo'
        );

        if (settled.status !== 'COMPLETED') {
            emailService.sendOrderFailedEmail(order)
                .catch(err => logger.error('melo_email_failed_failed', { message: err.message }));

            await pushService.notifyOrderFailed({
                ...order,
                status: settled.status,
                error_message: errorMsg,
            });
        }

        return res.status(200).json({ received: true, status: settled.status });
    } catch (err) {
        logger.error('melo_webhook_failed', { error: err });
        return res.status(500).json({ error: err.message });
    }
}

module.exports = {
    handlePaymentGatewayWebhook,
    handleSekalipayWebhook,
    handleSekalipayGatewayWebhook,
    handleDyqrisWebhook,
    handleOkeconnectWebhook,
    handleMeloWebhook,
};

