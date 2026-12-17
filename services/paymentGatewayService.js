const crypto = require('crypto');
const { logger } = require('../utils/logger');

/**
 * PaymentGatewayService — Client untuk FinCloud REST API (Deposit Dynamic QRIS).
 *
 * Dokumentasi: docs/fincloud_api_docs.md
 * Base URL: https://fincloud.my.id/api
 * Auth: Header `X-API-Key: fc_live_...` (atau `Authorization: Bearer`)
 *
 * Endpoint yang dipakai:
 *   POST /deposit/create          — Buat tagihan deposit Dynamic QRIS
 *   GET  /deposit/status/:trx_id  — Cek status pembayaran deposit
 *   GET  /balance                 — Cek saldo & profil akun
 *
 * Catatan:
 * - Tidak ada webhook dan tidak ada endpoint cancel; konfirmasi pembayaran
 *   dilakukan dengan polling status deposit berdasarkan `trx_id`.
 * - Signature MD5/HMAC & verifyWebhookSignature dipertahankan hanya untuk
 *   endpoint webhook legacy (`/api/webhooks/payment-gateway`).
 */

const DEFAULT_BASE_URL = 'https://fincloud.my.id/api';
const MIN_NOMINAL = 1000;
const MAX_NOMINAL = 10000000;
const REQUEST_TIMEOUT_MS = 30000;

/**
 * FinCloud mengembalikan `expired_at` dalam format "YYYY-MM-DD HH:mm:ss"
 * (waktu WIB / Asia/Jakarta, UTC+7). Normalisasi ke ISO-8601 agar aman
 * dibandingkan dengan timestamp lain di database.
 *
 * @param {string|null|undefined} value
 * @returns {string|null} ISO string atau null bila tidak valid
 */
function parseFincloudDateTime(value) {
    if (!value) return null;
    const str = String(value).trim();

    // Sudah ISO-8601 dengan timezone eksplisit.
    if (/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:?\d{2})$/i.test(str)) {
        const parsed = new Date(str);
        return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
    }

    const match = str.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (match) {
        const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6] || '00'}+07:00`;
        const parsed = new Date(iso);
        return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
    }

    const fallback = new Date(str);
    return Number.isNaN(fallback.getTime()) ? null : fallback.toISOString();
}

class PaymentGatewayService {
    constructor() {
        const configuredBase = (process.env.FINCLOUD_BASE_URL || '').trim().replace(/\/+$/, '');

        // Host lama (api.fincloud.my.id/v1) sudah tidak dipakai; abaikan agar
        // konfigurasi .env lama tidak memutus endpoint baru.
        const isLegacyBase = /api\.fincloud\.my\.id/i.test(configuredBase);
        if (isLegacyBase) {
            logger.warn('fincloud_legacy_base_url_ignored', { fallback: DEFAULT_BASE_URL });
        }
        this.baseURL = (!configuredBase || isLegacyBase) ? DEFAULT_BASE_URL : configuredBase;

        this.apiKey = (process.env.FINCLOUD_API_KEY || '').trim();
        // Hanya dipakai untuk verifikasi signature webhook legacy.
        this.secretKey = (
            process.env.FINCLOUD_SECRET_KEY ||
            process.env.FINCLOUD_PPOB_WEBHOOK_SECRET ||
            ''
        ).trim();
        this.userAgent = (process.env.FINCLOUD_USER_AGENT || 'fincloud-api-client/2.0').trim();
    }

    /**
     * Header standar FinCloud API.
     */
    _getHeaders() {
        const headers = {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'User-Agent': this.userAgent,
        };
        if (this.apiKey) {
            headers['X-API-Key'] = this.apiKey;
        }
        return headers;
    }

    /**
     * Centralized request handler ke FinCloud API.
     * Menangani JSON parsing secara aman jika respons berupa text/HTML.
     */
    async _request(method, endpoint, payload) {
        const url = `${this.baseURL}${endpoint}`;
        const options = {
            method,
            headers: this._getHeaders(),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        };
        if (payload !== undefined) {
            options.body = JSON.stringify(payload);
        }

        const res = await fetch(url, options);
        const rawText = await res.text();
        let json;
        try {
            json = rawText ? JSON.parse(rawText) : {};
        } catch {
            json = {
                status: false,
                msg: rawText && rawText.length <= 200 ? rawText : `HTTP ${res.status} response error`,
            };
        }

        return { res, json };
    }

    // ══════════════════════════════════════════════════════════════
    // SIGNATURE HELPERS (LEGACY WEBHOOK ONLY)
    // ══════════════════════════════════════════════════════════════

    /**
     * Generate MD5 signature dari gabungan string.
     * @param {...string} parts
     * @returns {string} MD5 hex digest
     */
    generateMD5Signature(...parts) {
        const raw = parts.join('');
        return crypto.createHash('md5').update(raw).digest('hex');
    }

    /**
     * Generate HMAC-SHA256 signature jika SecretKey tersedia.
     * @param {string} data
     * @param {string} [secret]
     * @returns {string} HMAC-SHA256 hex digest
     */
    generateHmacSignature(data, secret = this.secretKey) {
        if (!secret) return '';
        return crypto.createHmac('sha256', secret).update(data).digest('hex');
    }

    /**
     * Verifikasi webhook signature dari callback FinCloud legacy.
     * Mendukung format HMAC-SHA256 dan MD5 fallback.
     *
     * @param {object} params
     * @param {string} params.reffId
     * @param {string} [params.status]
     * @param {string} [params.receivedSignature]
     * @param {string} [params.rawBody]
     * @returns {boolean}
     */
    verifyWebhookSignature({ reffId, status = '', receivedSignature = '', rawBody = '' }) {
        if (!receivedSignature) {
            return true;
        }

        const cleanSig = String(receivedSignature).trim().toLowerCase();

        if (this.secretKey) {
            const hmacCandidates = [
                this.generateHmacSignature(rawBody),
                this.generateHmacSignature(reffId),
                this.generateHmacSignature(`${reffId}:${status}`),
            ].map(s => s.toLowerCase());

            if (hmacCandidates.includes(cleanSig)) {
                return true;
            }
        }

        const md5Candidates = [
            this.generateMD5Signature(this.apiKey, reffId, status),
            this.generateMD5Signature(this.apiKey, reffId),
            this.generateMD5Signature(reffId, status),
        ].map(s => s.toLowerCase());

        if (md5Candidates.includes(cleanSig)) {
            return true;
        }

        logger.warn('fincloud_webhook_signature_mismatch');
        return false;
    }

    // ══════════════════════════════════════════════════════════════
    // ERROR HANDLER
    // ══════════════════════════════════════════════════════════════

    _handleError(error, context) {
        if (error && error.response) {
            const status = error.response.status;
            let data;
            try {
                data = typeof error.response.data === 'string'
                    ? JSON.parse(error.response.data)
                    : error.response.data;
            } catch {
                data = { msg: error.response.data };
            }
            logger.error('fincloud_request_failed', {
                context,
                status,
                message: data?.msg || data?.message || 'UNKNOWN_ERROR',
            });
            return {
                success: false,
                status,
                message: data?.msg || data?.message || 'UNKNOWN_ERROR',
            };
        }
        logger.error('fincloud_network_failed', { context, message: error?.message });
        return {
            success: false,
            status: 0,
            message: error?.name === 'TimeoutError' ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR',
        };
    }

    // ══════════════════════════════════════════════════════════════
    // CREATE DEPOSIT QRIS (Buat Tagihan)
    // ══════════════════════════════════════════════════════════════

    /**
     * POST /deposit/create
     * Buat tagihan deposit Dynamic QRIS baru.
     *
     * @param {object} params
     * @param {number} params.nominal - Nominal tagihan (Rp 1.000 – Rp 10.000.000)
     * @param {number} [params.amount] - Alias untuk nominal
     * @returns {Promise<{ success: boolean, data?: object, message?: string }>}
     */
    async createInvoice({ nominal, amount } = {}) {
        try {
            if (!this.apiKey) {
                logger.error('fincloud_api_key_missing');
                return {
                    success: false,
                    status: 500,
                    message: 'FINCLOUD_API_KEY belum dikonfigurasi',
                };
            }

            const finalNominal = parseInt(nominal ?? amount, 10);
            if (!Number.isFinite(finalNominal) || finalNominal < MIN_NOMINAL || finalNominal > MAX_NOMINAL) {
                return {
                    success: false,
                    status: 400,
                    message: `Nominal FinCloud harus antara Rp ${MIN_NOMINAL.toLocaleString('id-ID')} dan Rp ${MAX_NOMINAL.toLocaleString('id-ID')}`,
                };
            }

            const { res, json } = await this._request('POST', '/deposit/create', {
                nominal: finalNominal,
            });

            if (!res.ok || !json || json.status !== true) {
                logger.error('fincloud_create_invoice_failed', {
                    status: res.status,
                    message: json?.msg || json?.message,
                });
                return {
                    success: false,
                    status: res.status,
                    message: json?.msg || json?.message || 'Gagal membuat invoice',
                };
            }

            const d = json.data || {};
            const trxId = d.trx_id ? String(d.trx_id) : null;
            if (!trxId) {
                logger.error('fincloud_create_invoice_missing_trx_id');
                return {
                    success: false,
                    status: 502,
                    message: 'FinCloud tidak mengembalikan trx_id',
                };
            }

            const qrisString = d.qris_string || null;
            const qrImageUrl = d.qr_image_url || d.qr_url || (qrisString
                ? `https://api.qrserver.com/v1/create-qr-code/?size=400x400&data=${encodeURIComponent(qrisString)}`
                : null);
            const fee = Number(d.fee) || 0;
            const totalBayar = Number(d.total_bayar) || (finalNominal + fee);

            return {
                success: true,
                data: {
                    trx_id: trxId,
                    // Alias untuk kompatibilitas pemanggil lama.
                    reff_id: trxId,
                    external_id: trxId,
                    id_depo: trxId,
                    nominal: Number(d.nominal) || finalNominal,
                    fee,
                    total_bayar: totalBayar,
                    qr_string: qrisString,
                    qris_string: qrisString,
                    qr_url: d.qr_url || qrImageUrl,
                    qr_image_url: qrImageUrl,
                    qris_url: qrImageUrl,
                    checkout_url: null,
                    status: String(d.status || 'pending').toLowerCase(),
                    expired_at: parseFincloudDateTime(d.expired_at),
                    expired_at_raw: d.expired_at || null,
                },
                message: json.msg,
            };
        } catch (error) {
            return this._handleError(error, 'createInvoice');
        }
    }

    // ══════════════════════════════════════════════════════════════
    // CHECK DEPOSIT STATUS (Cek Status Tagihan)
    // ══════════════════════════════════════════════════════════════

    /**
     * GET /deposit/status/:trx_id
     * Cek status pembayaran deposit QRIS.
     *
     * @param {string} identifier - trx_id FinCloud (DEPO-...)
     * @returns {Promise<{ success: boolean, data?: object, message?: string }>}
     */
    async checkInvoiceStatus(identifier) {
        try {
            const trxId = String(identifier || '').trim();
            if (!trxId) {
                return { success: false, status: 400, message: 'trx_id wajib diisi' };
            }
            if (!this.apiKey) {
                logger.error('fincloud_api_key_missing');
                return { success: false, status: 500, message: 'FINCLOUD_API_KEY belum dikonfigurasi' };
            }

            const { res, json } = await this._request(
                'GET',
                `/deposit/status/${encodeURIComponent(trxId)}`
            );

            if (!res.ok || !json || json.status !== true || !json.data) {
                logger.error('fincloud_status_check_failed', {
                    status: res.status,
                    message: json?.msg || json?.message,
                });
                return {
                    success: false,
                    status: res.status,
                    message: json?.msg || json?.message || 'Gagal cek status',
                };
            }

            return {
                success: true,
                status: json.status,
                data: json.data,
                message: json.msg || '',
            };
        } catch (error) {
            return this._handleError(error, `checkInvoiceStatus(${identifier})`);
        }
    }

    // ══════════════════════════════════════════════════════════════
    // CANCEL INVOICE
    // ══════════════════════════════════════════════════════════════

    /**
     * API FinCloud baru tidak menyediakan endpoint pembatalan tagihan deposit.
     * Tagihan akan kedaluwarsa sendiri sesuai `expired_at`; pembatalan lokal
     * cukup menandai order CANCELLED.
     *
     * @returns {Promise<{ success: boolean, unsupported: boolean, message: string }>}
     */
    async cancelInvoice() {
        return {
            success: true,
            unsupported: true,
            message: 'FinCloud tidak menyediakan endpoint pembatalan tagihan',
        };
    }

    // ══════════════════════════════════════════════════════════════
    // CHECK BALANCE / PROFILE
    // ══════════════════════════════════════════════════════════════

    /**
     * GET /balance
     * Ambil informasi akun dan sisa saldo FinCloud.
     *
     * @returns {Promise<{ success: boolean, data?: object, message?: string }>}
     */
    async checkBalance() {
        try {
            if (!this.apiKey) {
                logger.error('fincloud_api_key_missing');
                return { success: false, status: 500, message: 'FINCLOUD_API_KEY belum dikonfigurasi' };
            }

            const { res, json } = await this._request('GET', '/balance');

            if (!res.ok || !json || json.status !== true) {
                logger.error('fincloud_balance_check_failed', {
                    status: res.status,
                    message: json?.msg || json?.message,
                });
                return {
                    success: false,
                    status: res.status,
                    message: json?.msg || json?.message || 'Gagal cek saldo',
                };
            }

            return { success: true, data: json.data };
        } catch (error) {
            return this._handleError(error, 'checkBalance');
        }
    }
}

module.exports = new PaymentGatewayService();
