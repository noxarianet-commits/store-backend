/**
 * Read the active payment gateway setting.
 *
 * DYQRIS is the safe default. FinCloud can be activated explicitly via the
 * `payment_gateway` setting; it uses Deposit Dynamic QRIS and confirms
 * payments by polling `GET /deposit/status/:trx_id` (no webhook required).
 *
 * Returns 'dyqris' (default) | 'sekalipay' | 'fincloud'.
 */
const DEFAULT_PAYMENT_GATEWAY = 'dyqris';

async function getActivePaymentGateway() {
    try {
        // Resolve at call time so tests can replace the Supabase module
        // without having to invalidate this module's cache.
        const supabase = require('../supabase');

        const { data, error } = await supabase
            .from('settings')
            .select('value')
            .eq('key', 'payment_gateway')
            .maybeSingle();

        if (error || !data || !data.value) return DEFAULT_PAYMENT_GATEWAY;

        let val = data.value;
        if (typeof val === 'string') {
            try { val = JSON.parse(val); } catch (e) { /* keep string */ }
        }
        if (typeof val === 'object' && val !== null) {
            val = val.provider || val.value || val.gateway || DEFAULT_PAYMENT_GATEWAY;
        }

        const strVal = String(val).toLowerCase().trim();
        if (strVal === 'sekalipay') return 'sekalipay';
        if (strVal === 'dyqris') return 'dyqris';
        if (strVal === 'fincloud') return 'fincloud';
        return DEFAULT_PAYMENT_GATEWAY;
    } catch {
        return DEFAULT_PAYMENT_GATEWAY;
    }
}

module.exports = { getActivePaymentGateway, DEFAULT_PAYMENT_GATEWAY };
