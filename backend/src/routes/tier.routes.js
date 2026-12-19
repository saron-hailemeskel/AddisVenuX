const express = require("express");
const tierController = require("../controllers/tier.controller");
const validate = require("../middleware/validate");
const { ORG_ROLES, requireOrganizationRole } = require("../middleware/orgAuth");
const {
  eventTierParamsSchema,
  tierIdParamsSchema,
  createTierSchema,
  updateTierSchema,
} = require("../validators/tier.validator");

// mergeParams preserves :organizationId and :eventId from parent routers.
const router = express.Router({ mergeParams: true });

// List tiers for an event (OWNER, ADMIN, STAFF)
router.get("/", validate(eventTierParamsSchema), tierController.listTiers);

// Create, update, and delete tiers (OWNER & ADMIN only; STAFF blocked)
router.post(
  "/",
  requireOrganizationRole(ORG_ROLES.OWNER, ORG_ROLES.ADMIN),
  validate(createTierSchema),
  tierController.createTier
);

router.patch(
  "/:tierId",
  requireOrganizationRole(ORG_ROLES.OWNER, ORG_ROLES.ADMIN),
  validate(updateTierSchema),
  tierController.updateTier
);

router.delete(
  "/:tierId",
  requireOrganizationRole(ORG_ROLES.OWNER, ORG_ROLES.ADMIN),
  validate(tierIdParamsSchema),
  tierController.deleteTier
);

module.exports = router;
