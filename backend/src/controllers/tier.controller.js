const tierService = require("../services/tier.service");
const { sendCreated, sendSuccess } = require("../utils/response");

const createTier = async (req, res) => {
  const tier = await tierService.createTier(
    req.organization.id,
    req.params.eventId,
    req.body
  );
  return sendCreated(res, { tier }, "Ticket tier created successfully");
};

const listTiers = async (req, res) => {
  const tiers = await tierService.listTiers(
    req.organization.id,
    req.params.eventId
  );
  return sendSuccess(res, { tiers }, "Ticket tiers retrieved successfully");
};

const updateTier = async (req, res) => {
  const tier = await tierService.updateTier(
    req.organization.id,
    req.params.eventId,
    req.params.tierId,
    req.body
  );
  return sendSuccess(res, { tier }, "Ticket tier updated successfully");
};

const deleteTier = async (req, res) => {
  const result = await tierService.deleteTier(
    req.organization.id,
    req.params.eventId,
    req.params.tierId
  );
  return sendSuccess(res, result, "Ticket tier deleted successfully");
};

module.exports = {
  createTier,
  listTiers,
  updateTier,
  deleteTier,
};
