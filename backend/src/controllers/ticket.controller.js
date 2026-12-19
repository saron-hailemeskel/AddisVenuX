const ticketService = require("../services/ticket.service");
const { sendSuccess, sendPaginated } = require("../utils/response");

const listMyTickets = async (req, res) => {
  const { tickets, total, page, limit } = await ticketService.listMyTickets(
    req.user.id,
    req.query
  );
  return sendPaginated(
    res,
    tickets,
    { page, limit, total },
    "Tickets retrieved successfully"
  );
};

const getTicketById = async (req, res) => {
  const ticket = await ticketService.getTicketById(
    req.user.id,
    req.params.ticketId
  );
  return sendSuccess(res, { ticket }, "Ticket retrieved successfully");
};

const validateTicket = async (req, res) => {
  const ticket = await ticketService.validateAndCheckInTicket(
    req.user.id,
    req.body
  );
  return sendSuccess(
    res,
    { ticket },
    "Ticket validated and checked in successfully"
  );
};

module.exports = {
  listMyTickets,
  getTicketById,
  validateTicket,
};
