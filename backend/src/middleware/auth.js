const jwt = require("jsonwebtoken");
const env = require("../config/env");
const AppError = require("../utils/appError");

/**
 * Verifies the Bearer JWT from the Authorization header and attaches
 * the authenticated user identity to `req.user`.
 */
const authenticate = (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return next(new AppError("Authentication required. Please provide a Bearer token.", 401));
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    return next(new AppError("Authentication required. Bearer token is empty.", 401));
  }

  try {
    const decoded = jwt.verify(token, env.JWT_SECRET, {
      algorithms: ["HS256"],
    });

    if (
      !decoded ||
      typeof decoded !== "object" ||
      typeof decoded.sub !== "string" ||
      typeof decoded.role !== "string"
    ) {
      return next(new AppError("Invalid token payload. Please authenticate again.", 401));
    }

    req.user = {
      id: decoded.sub,
      role: decoded.role,
    };

    return next();
  } catch (error) {
    return next(error);
  }
};

/**
 * Platform-level role authorization middleware.
 *
 * IMPORTANT: This middleware checks `PlatformRole` (e.g. USER, PLATFORM_ADMIN)
 * which governs global SaaS privileges. It is intentionally separate from
 * `OrgRole` (OWNER, ADMIN, STAFF), which governs permissions within a specific
 * tenant organization and will be enforced by dedicated tenant-scoping
 * middleware in a later phase.
 *
 * @param {...string} allowedPlatformRoles - Allowed PlatformRole values
 */
const authorize = (...allowedPlatformRoles) => (req, res, next) => {
  if (!req.user) {
    return next(new AppError("Authentication required.", 401));
  }

  if (!allowedPlatformRoles.includes(req.user.role)) {
    return next(new AppError("You do not have permission to perform this action.", 403));
  }

  return next();
};

/**
 * Optional authentication middleware for mixed public/private read routes.
 * - No Authorization header: continues anonymously (`req.user` stays undefined).
 * - Authorization header provided: validates the Bearer JWT strictly and
 *   returns 401 if malformed, invalid, or expired.
 */
const optionalAuthenticate = (req, res, next) => {
  if (!req.headers.authorization) {
    return next();
  }
  return authenticate(req, res, next);
};

module.exports = {
  authenticate,
  optionalAuthenticate,
  authorize,
};
