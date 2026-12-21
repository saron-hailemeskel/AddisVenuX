const express = require("express");
const webhookController = require("../controllers/webhook.controller");

const router = express.Router();

// Provider webhook endpoints authenticate via cryptographic provider signatures
// rather than JWT user sessions.
router.post("/chapa", webhookController.handleChapaWebhook);

module.exports = router;
