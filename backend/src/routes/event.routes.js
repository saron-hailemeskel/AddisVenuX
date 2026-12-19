const express = require("express");
const eventController = require("../controllers/event.controller");
const validate = require("../middleware/validate");
const { optionalAuthenticate } = require("../middleware/auth");
const {
  eventIdParamSchema,
  publicEventsQuerySchema,
} = require("../validators/event.validator");

const router = express.Router();

// Public event discovery (PUBLISHED events only, no authentication required)
router.get(
  "/",
  validate(publicEventsQuerySchema),
  eventController.discoverPublicEvents
);

// Get event details (public for PUBLISHED; org members may view their own non-PUBLISHED events)
router.get(
  "/:eventId",
  optionalAuthenticate,
  validate(eventIdParamSchema),
  eventController.getEventById
);

module.exports = router;
