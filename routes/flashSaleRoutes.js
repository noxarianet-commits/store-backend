const express = require('express');
const router = express.Router();
const flashSaleController = require('../controllers/flashSaleController');

router.get('/active', flashSaleController.getActive);

module.exports = router;
