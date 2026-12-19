const express = require("express");
const ticketController = require("../controllers/ticket.controller");
const validate = require("../middleware/validate");
const { authenticate } = require("../middleware/auth");
const {
  ticketIdParamSchema,
  listMyTicketsSchema,
  validateTicketSchema,
} = require("../validators/ticket.validator");

const router = express.Router();

// All ticket routes require authentication.
router.use(authenticate);

// Retrieve authenticated customer's own tickets (declared before /:ticketId)
router.get(
  "/my-tickets",
  validate(listMyTicketsSchema),
  ticketController.listMyTickets
);

// Gate check-in & single-use QR validation (authorized org OWNER/ADMIN/STAFF only)
router.post(
  "/validate",
  validate(validateTicketSchema),
  ticketController.validateTicket
);

// Retrieve a specific ticket owned by the authenticated customer
router.get(
  "/:ticketId",
  validate(ticketIdParamSchema),
  ticketController.getTicketById
);

module.exports = router;
