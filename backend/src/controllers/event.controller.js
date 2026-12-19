const eventService = require("../services/event.service");
const {
  sendCreated,
  sendSuccess,
  sendPaginated,
} = require("../utils/response");

const createEvent = async (req, res) => {
  const event = await eventService.createEvent(req.organization.id, req.body);
  return sendCreated(res, { event }, "Event created successfully");
};

const listOrganizationEvents = async (req, res) => {
  const { events, total, page, limit } =
    await eventService.listOrganizationEvents(req.organization.id, req.query);
  return sendPaginated(
    res,
    events,
    { page, limit, total },
    "Organization events retrieved successfully"
  );
};

const updateEvent = async (req, res) => {
  const event = await eventService.updateEvent(
    req.organization.id,
    req.params.eventId,
    req.body
  );
  return sendSuccess(res, { event }, "Event updated successfully");
};

const updateEventStatus = async (req, res) => {
  const event = await eventService.updateEventStatus(
    req.organization.id,
    req.params.eventId,
    req.body.status
  );
  return sendSuccess(res, { event }, "Event status updated successfully");
};

const deleteEvent = async (req, res) => {
  const result = await eventService.deleteEvent(
    req.organization.id,
    req.params.eventId
  );
  return sendSuccess(res, result, "Event deleted successfully");
};

const discoverPublicEvents = async (req, res) => {
  const { events, total, page, limit } =
    await eventService.discoverPublicEvents(req.query);
  return sendPaginated(
    res,
    events,
    { page, limit, total },
    "Events retrieved successfully"
  );
};

const getEventById = async (req, res) => {
  const event = await eventService.getEventById(
    req.params.eventId,
    req.user?.id
  );
  return sendSuccess(res, { event }, "Event details retrieved successfully");
};

module.exports = {
  createEvent,
  listOrganizationEvents,
  updateEvent,
  updateEventStatus,
  deleteEvent,
  discoverPublicEvents,
  getEventById,
};
