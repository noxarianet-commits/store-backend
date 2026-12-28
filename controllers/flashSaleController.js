const flashSaleService = require('../services/flashSaleService');
const { logger } = require('../utils/logger');

async function sendActiveSessions(res, channel) {
    try {
        const sessions = await flashSaleService.listActiveSessions({ channel });
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, data: sessions });
    } catch (err) {
        logger.error('public_flash_sales_failed', { channel, message: err.message });
        res.status(500).json({ success: false, code: 'FLASH_SALES_FAILED', error: 'Gagal memuat Flash Sale' });
    }
}

/**
 * GET /api/flash-sales/active[?channel=web|app]
 * Publik: sesi Flash Sale yang belum berakhir + item yang masih layak untuk
 * channel yang diminta (default web). Harga normal selalu dibaca live dari
 * product_variants.sell_price.
 */
async function getActive(req, res) {
    const requested = String(req.query?.channel || 'web').trim().toLowerCase();
    const channel = requested === 'app' ? 'app' : 'web';
    return sendActiveSessions(res, channel);
}

/** GET /api/mobile/flash-sales/active — selalu channel app (di belakang verifyAppUser). */
async function getActiveForApp(req, res) {
    return sendActiveSessions(res, 'app');
}

module.exports = { getActive, getActiveForApp };
