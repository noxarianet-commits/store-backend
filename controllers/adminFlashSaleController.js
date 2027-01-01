const flashSaleService = require('../services/flashSaleService');
const { logger } = require('../utils/logger');

function handleError(res, err, context) {
    if (err instanceof flashSaleService.FlashSaleError) {
        return res.status(err.status).json({ error: err.message, code: err.code });
    }
    logger.error(`${context}_failed`, { message: err.message, code: err.code });
    return res.status(500).json({ error: 'Terjadi kesalahan pada Flash Sale' });
}

async function listSessions(req, res) {
    try {
        const sessions = await flashSaleService.listAdminSessions();
        res.json({ success: true, data: sessions });
    } catch (err) {
        handleError(res, err, 'admin_flash_sales_list');
    }
}

async function createSession(req, res) {
    try {
        const session = await flashSaleService.createSession(req.body || {});
        res.status(201).json({ success: true, data: session });
    } catch (err) {
        handleError(res, err, 'admin_flash_sales_create_session');
    }
}

async function updateSession(req, res) {
    try {
        const session = await flashSaleService.updateSession(req.params.id, req.body || {});
        res.json({ success: true, data: session });
    } catch (err) {
        handleError(res, err, 'admin_flash_sales_update_session');
    }
}

async function deleteSession(req, res) {
    try {
        const result = await flashSaleService.deleteSession(req.params.id);
        res.json({ success: true, data: result });
    } catch (err) {
        handleError(res, err, 'admin_flash_sales_delete_session');
    }
}

async function addItem(req, res) {
    try {
        const item = await flashSaleService.addItem(req.params.id, req.body || {});
        res.status(201).json({ success: true, data: item });
    } catch (err) {
        handleError(res, err, 'admin_flash_sales_add_item');
    }
}

async function previewRangeItems(req, res) {
    try {
        const data = await flashSaleService.previewRangeItems(req.params.id, req.body || {});
        res.json({ success: true, data });
    } catch (err) {
        handleError(res, err, 'admin_flash_sales_preview_range_items');
    }
}

async function applyRangeItems(req, res) {
    try {
        const data = await flashSaleService.applyRangeItems(req.params.id, req.body || {});
        res.status(201).json({ success: true, data });
    } catch (err) {
        handleError(res, err, 'admin_flash_sales_apply_range_items');
    }
}

async function updateItem(req, res) {
    try {
        const item = await flashSaleService.updateItem(req.params.itemId, req.body || {});
        res.json({ success: true, data: item });
    } catch (err) {
        handleError(res, err, 'admin_flash_sales_update_item');
    }
}

async function deleteItem(req, res) {
    try {
        const result = await flashSaleService.deleteItem(req.params.itemId);
        res.json({ success: true, data: result });
    } catch (err) {
        handleError(res, err, 'admin_flash_sales_delete_item');
    }
}

async function addProductPromo(req, res) {
    try {
        const promo = await flashSaleService.addProductPromo(req.params.id, req.body || {});
        res.status(201).json({ success: true, data: promo });
    } catch (err) {
        handleError(res, err, 'admin_flash_sales_add_product_promo');
    }
}

async function updateProductPromo(req, res) {
    try {
        const promo = await flashSaleService.updateProductPromo(req.params.promoId, req.body || {});
        res.json({ success: true, data: promo });
    } catch (err) {
        handleError(res, err, 'admin_flash_sales_update_product_promo');
    }
}

async function deleteProductPromo(req, res) {
    try {
        const result = await flashSaleService.deleteProductPromo(req.params.promoId);
        res.json({ success: true, data: result });
    } catch (err) {
        handleError(res, err, 'admin_flash_sales_delete_product_promo');
    }
}

module.exports = {
    listSessions,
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
};
