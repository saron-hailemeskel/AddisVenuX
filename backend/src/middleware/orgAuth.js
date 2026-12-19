const prisma = require("../config/prisma");
const AppError = require("../utils/appError");

const ORG_ROLES = {
  OWNER: "OWNER",
  ADMIN: "ADMIN",
  STAFF: "STAFF",
};

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Tenant-scoping middleware: verifies the authenticated user belongs to the
 * organization identified by `req.params.organizationId`.
 *
 * IMPORTANT:
 * - Reads `organizationId` exclusively from route parameters (never `req.body`).
 * - Completely separate from `PlatformRole` authorization (`authorize` in auth.js).
 * - Attaches verified context to `req.organization` and `req.orgMembership`.
 * - Returns 403 for non-members regardless of whether the organization exists,
 *   preventing tenant existence enumeration.
 */
const requireOrganizationMember = async (req, res, next) => {
  if (!req.user) {
    return next(new AppError("Authentication required.", 401));
  }

  const { organizationId } = req.params;
  if (!organizationId || !UUID_REGEX.test(organizationId)) {
    return next(new AppError("A valid organizationId parameter is required.", 400));
  }

  const membership = await prisma.organizationMember.findUnique({
    where: {
      organizationId_userId: {
        organizationId,
        userId: req.user.id,
      },
    },
    select: {
      id: true,
      organizationId: true,
      userId: true,
      role: true,
      organization: {
        select: {
          id: true,
          name: true,
          slug: true,
        },
      },
    },
  });

  if (!membership) {
    return next(
      new AppError("You do not have access to this organization.", 403)
    );
  }

  req.organization = membership.organization;
  req.orgMembership = {
    id: membership.id,
    organizationId: membership.organizationId,
    userId: membership.userId,
    role: membership.role,
  };

  return next();
};

/**
 * Organization-level role authorization middleware.
 * Must be placed after `requireOrganizationMember`.
 *
 * Checks `OrgRole` (OWNER, ADMIN, STAFF) for the current tenant organization.
 *
 * @param {...string} allowedRoles - Allowed OrgRole values
 */
const requireOrganizationRole = (...allowedRoles) => (req, res, next) => {
  if (!req.user) {
    return next(new AppError("Authentication required.", 401));
  }

  if (!req.orgMembership) {
    return next(
      new AppError("Organization membership context is required.", 403)
    );
  }

  if (!allowedRoles.includes(req.orgMembership.role)) {
    return next(
      new AppError(
        "You do not have permission to perform this action in this organization.",
        403
      )
    );
  }

  return next();
};

module.exports = {
  ORG_ROLES,
  requireOrganizationMember,
  requireOrganizationRole,
};
