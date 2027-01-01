const express = require('express');
const router = express.Router();
const adminProductController = require('../controllers/adminProductController');
const verifyAdmin = require('../middleware/verifyAdmin');

// Guard all admin product routes
router.use(verifyAdmin);

// Sync operations
router.post('/sync', adminProductController.sync);
router.get('/sync-status', adminProductController.syncStatus);

// Vendor info
router.get('/balance', adminProductController.getBalance);

// Products & Variants CRUD / Management
router.get('/products', adminProductController.getProducts);
router.get('/featured', adminProductController.getFeatured);
router.get('/featured-options', adminProductController.getFeaturedOptions);
router.patch('/products/:id/markup', adminProductController.updateMarkup);
router.patch('/products/:id/toggle', adminProductController.toggleActive);
router.patch('/products/:id/featured', adminProductController.toggleFeatured);
router.patch('/products/:id/channels', adminProductController.updateChannels);

// Variant hidden toggle & note (support both route patterns)
router.patch('/variants/:id/toggle-hidden', adminProductController.toggleVariantHidden);
router.patch('/products/:productId/variant/:variantId/toggle-hidden', adminProductController.toggleVariantHidden);
router.patch('/products/:productId/variant/:variantId/note', adminProductController.updateVariantNote);

// Global markup
router.post('/global-markup', adminProductController.globalMarkup);

// Markup by range (tiers per vendor, matched by base_price)
router.get('/markup-tiers', adminProductController.getMarkupTiers);
router.put('/markup-tiers', adminProductController.saveMarkupTiers);
router.post('/markup-tiers/apply', adminProductController.applyMarkupTiers);

// Markup by range per product (matched by base_price within that product only)
router.get('/products/:id/markup-tiers', adminProductController.getProductMarkupTiers);
router.put('/products/:id/markup-tiers', adminProductController.saveProductMarkupTiers);
router.post('/products/:id/markup-tiers/apply', adminProductController.applyProductMarkupTiers);

module.exports = router;
