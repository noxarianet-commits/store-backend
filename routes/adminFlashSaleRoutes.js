const express = require('express');
const router = express.Router();
const adminFlashSaleController = require('../controllers/adminFlashSaleController');
const verifyAdmin = require('../middleware/verifyAdmin');

router.use(verifyAdmin);

router.get('/', adminFlashSaleController.listSessions);
router.post('/sessions', adminFlashSaleController.createSession);
router.patch('/sessions/:id', adminFlashSaleController.updateSession);
router.delete('/sessions/:id', adminFlashSaleController.deleteSession);
router.post('/sessions/:id/items', adminFlashSaleController.addItem);
router.post('/sessions/:id/items/range-preview', adminFlashSaleController.previewRangeItems);
router.post('/sessions/:id/items/range', adminFlashSaleController.applyRangeItems);
router.patch('/items/:itemId', adminFlashSaleController.updateItem);
router.delete('/items/:itemId', adminFlashSaleController.deleteItem);
router.post('/sessions/:id/product-promos', adminFlashSaleController.addProductPromo);
router.patch('/product-promos/:promoId', adminFlashSaleController.updateProductPromo);
router.delete('/product-promos/:promoId', adminFlashSaleController.deleteProductPromo);

module.exports = router;
