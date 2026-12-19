const express = require("express");
const organizationController = require("../controllers/organization.controller");
const orgEventRoutes = require("./orgEvent.routes");
const validate = require("../middleware/validate");
const { authenticate } = require("../middleware/auth");
const {
  ORG_ROLES,
  requireOrganizationMember,
  requireOrganizationRole,
} = require("../middleware/orgAuth");
const {
  organizationIdParamSchema,
  memberIdParamSchema,
  createOrganizationSchema,
  addMemberSchema,
  updateMemberRoleSchema,
} = require("../validators/organization.validator");

const router = express.Router();

// All organization routes require authentication.
router.use(authenticate);

// Create organization (creator automatically becomes OWNER)
router.post(
  "/",
  validate(createOrganizationSchema),
  organizationController.createOrganization
);

// List only organizations the authenticated user belongs to
router.get("/", organizationController.listMyOrganizations);

// Get organization details (members only)
router.get(
  "/:organizationId",
  validate(organizationIdParamSchema),
  requireOrganizationMember,
  organizationController.getOrganizationDetails
);

// Membership management (authorize tenant membership & role before validating payloads)
router.get(
  "/:organizationId/members",
  requireOrganizationMember,
  validate(organizationIdParamSchema),
  organizationController.listMembers
);

router.post(
  "/:organizationId/members",
  requireOrganizationMember,
  requireOrganizationRole(ORG_ROLES.OWNER, ORG_ROLES.ADMIN),
  validate(addMemberSchema),
  organizationController.addMember
);

router.patch(
  "/:organizationId/members/:memberId",
  requireOrganizationMember,
  requireOrganizationRole(ORG_ROLES.OWNER, ORG_ROLES.ADMIN),
  validate(updateMemberRoleSchema),
  organizationController.updateMemberRole
);

router.delete(
  "/:organizationId/members/:memberId",
  requireOrganizationMember,
  requireOrganizationRole(ORG_ROLES.OWNER, ORG_ROLES.ADMIN),
  validate(memberIdParamSchema),
  organizationController.removeMember
);

// Nested organization-scoped event routes: /api/organizations/:organizationId/events
router.use("/:organizationId/events", orgEventRoutes);

module.exports = router;
