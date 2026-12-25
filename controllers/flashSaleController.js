const flashSaleService = require('../services/flashSaleService');
const { logger } = require('../utils/logger');

/**
 * GET /api/flash-sales/active
 * Publik: sesi Flash Sale yang belum berakhir + item yang masih layak untuk
 * channel web. Harga normal selalu dibaca live dari product_variants.sell_price.
 */
async function getActive(req, res) {
    try {
        const sessions = await flashSaleService.listActiveSessions();
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, data: sessions });
    } catch (err) {
        logger.error('public_flash_sales_failed', { message: err.message });
        res.status(500).json({ error: 'Gagal memuat Flash Sale' });
    }
}

module.exports = { getActive };
