const webhookService = require("../services/webhook.service");
const { sendSuccess } = require("../utils/response");

const handleChapaWebhook = async (req, res) => {
  const result = await webhookService.receiveAndProcessWebhook({
    provider: "CHAPA",
    rawBody: req.rawBody,
    payload: req.body,
    headers: req.headers,
  });

  return sendSuccess(
    res,
    {
      webhookEventId: result.webhookEvent?.id || null,
      duplicate: result.duplicate,
      outcome: result.outcome,
    },
    "Webhook processed"
  );
};

module.exports = {
  handleChapaWebhook,
};
