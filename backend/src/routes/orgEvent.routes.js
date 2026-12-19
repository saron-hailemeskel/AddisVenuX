const express = require("express");
const eventController = require("../controllers/event.controller");
const tierRoutes = require("./tier.routes");
const validate = require("../middleware/validate");
const {
  ORG_ROLES,
  requireOrganizationMember,
  requireOrganizationRole,
} = require("../middleware/orgAuth");
const {
  orgEventIdParamSchema,
  createEventSchema,
  updateEventSchema,
  updateEventStatusSchema,
  listOrgEventsSchema,
} = require("../validators/event.validator");

// mergeParams preserves :organizationId from the parent /api/organizations router.
const router = express.Router({ mergeParams: true });

// All organization-scoped event routes require membership.
router.use(requireOrganizationMember);

// List events belonging to this organization
router.get(
  "/",
  validate(listOrgEventsSchema),
  eventController.listOrganizationEvents
);

// Create event (OWNER & ADMIN only; STAFF cannot manage events)
router.post(
  "/",
  requireOrganizationRole(ORG_ROLES.OWNER, ORG_ROLES.ADMIN),
  validate(createEventSchema),
  eventController.createEvent
);

// Update event details (OWNER & ADMIN only; status changes rejected)
router.patch(
  "/:eventId",
  requireOrganizationRole(ORG_ROLES.OWNER, ORG_ROLES.ADMIN),
  validate(updateEventSchema),
  eventController.updateEvent
);

// Transition event lifecycle status (OWNER & ADMIN only)
router.patch(
  "/:eventId/status",
  requireOrganizationRole(ORG_ROLES.OWNER, ORG_ROLES.ADMIN),
  validate(updateEventStatusSchema),
  eventController.updateEventStatus
);

// Delete event (OWNER & ADMIN only; protected against deleting historical records)
router.delete(
  "/:eventId",
  requireOrganizationRole(ORG_ROLES.OWNER, ORG_ROLES.ADMIN),
  validate(orgEventIdParamSchema),
  eventController.deleteEvent
);

// Nested ticket tier management: /api/organizations/:organizationId/events/:eventId/tiers
router.use("/:eventId/tiers", tierRoutes);

module.exports = router;
