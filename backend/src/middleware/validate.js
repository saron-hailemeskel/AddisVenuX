const AppError = require("../utils/appError");

/**
 * Reusable Zod validation middleware.
 * @param {import("zod").ZodSchema} schema - Zod schema (supports body, query, params)
 */
const validate = (schema) => (req, res, next) => {
  try {
    const parsed = schema.parse({
      body: req.body,
      query: req.query,
      params: req.params,
    });

    // Replace request data with parsed/sanitized versions if specified in schema.
    if (parsed.body !== undefined) {
      req.body = parsed.body;
    }

    // Express 5 defines `req.query` as a getter-only prototype property.
    // Define a request-scoped own property so coerced/defaulted query values
    // are safely exposed on `req.query` without mutating `express.request`.
    if (parsed.query !== undefined) {
      Object.defineProperty(req, "query", {
        value: parsed.query,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }

    if (parsed.params !== undefined) {
      req.params = parsed.params;
    }

    next();
  } catch (error) {
    if (error.name === "ZodError" || error.issues) {
      const formattedErrors = error.issues.map((issue) => ({
        field: (issue.path.length > 1 ? issue.path.slice(1) : issue.path).join("."),
        message: issue.message,
      }));

      return next(new AppError("Validation failed", 422, formattedErrors));
    }
    next(error);
  }
};

module.exports = validate;
