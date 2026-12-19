const crypto = require("node:crypto");
const prisma = require("../config/prisma");
const AppError = require("../utils/appError");

const ALLOWED_EVENT_TRANSITIONS = {
  DRAFT: ["PUBLISHED", "CANCELLED"],
  PUBLISHED: ["COMPLETED", "CANCELLED"],
  COMPLETED: [],
  CANCELLED: [],
};

const SORT_FIELD_MAP = {
  startDate: "startDateTime",
  startDateTime: "startDateTime",
  createdAt: "createdAt",
  title: "title",
};

const PUBLIC_EVENT_SELECT = {
  id: true,
  organizationId: true,
  title: true,
  slug: true,
  description: true,
  category: true,
  venueName: true,
  address: true,
  city: true,
  bannerUrl: true,
  startDateTime: true,
  endDateTime: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  organization: {
    select: {
      id: true,
      name: true,
      slug: true,
      logoUrl: true,
    },
  },
  ticketTiers: {
    orderBy: { price: "asc" },
    select: {
      id: true,
      name: true,
      description: true,
      price: true,
      availableCapacity: true,
      maxPerOrder: true,
      status: true,
    },
  },
};

const ORG_EVENT_SELECT = {
  id: true,
  organizationId: true,
  title: true,
  slug: true,
  description: true,
  category: true,
  venueName: true,
  address: true,
  city: true,
  bannerUrl: true,
  startDateTime: true,
  endDateTime: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  _count: {
    select: {
      ticketTiers: true,
      orders: true,
      tickets: true,
    },
  },
};

const generateEventSlug = (title) => {
  const base = title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 70);

  const suffix = crypto.randomBytes(3).toString("hex");
  return `${base || "event"}-${suffix}`;
};

const createEvent = async (organizationId, payload) => {
  const slug = payload.slug || generateEventSlug(payload.title);

  if (payload.slug) {
    const existingSlug = await prisma.event.findUnique({
      where: { slug },
      select: { id: true },
    });
    if (existingSlug) {
      throw new AppError("An event with this slug already exists.", 409);
    }
  }

  // Always scope organizationId from verified middleware context and start as DRAFT.
  return prisma.event.create({
    data: {
      organizationId,
      title: payload.title,
      slug,
      description: payload.description || null,
      category: payload.category,
      venueName: payload.venueName,
      address: payload.address || null,
      city: payload.city || "Addis Ababa",
      bannerUrl: payload.bannerUrl || null,
      startDateTime: payload.startDateTime,
      endDateTime: payload.endDateTime,
      status: "DRAFT",
    },
    select: ORG_EVENT_SELECT,
  });
};

const listOrganizationEvents = async (organizationId, { status, page, limit }) => {
  const where = {
    organizationId,
    ...(status && { status }),
  };

  const skip = (page - 1) * limit;

  const [events, total] = await Promise.all([
    prisma.event.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
      select: ORG_EVENT_SELECT,
    }),
    prisma.event.count({ where }),
  ]);

  return { events, total, page, limit };
};

const getEventById = async (eventId, userId) => {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: {
      ...PUBLIC_EVENT_SELECT,
      _count: {
        select: {
          ticketTiers: true,
          orders: true,
          tickets: true,
        },
      },
    },
  });

  if (!event) {
    throw new AppError("Event not found.", 404);
  }

  // Check membership only if a user is authenticated.
  let isOrgMember = false;
  if (userId) {
    const membership = await prisma.organizationMember.findUnique({
      where: {
        organizationId_userId: {
          organizationId: event.organizationId,
          userId,
        },
      },
      select: { id: true },
    });
    isOrgMember = Boolean(membership);
  }

  if (event.status !== "PUBLISHED" && !isOrgMember) {
    throw new AppError("Event not found.", 404);
  }

  // Return private management counts only to members of the owning organization.
  if (!isOrgMember) {
    const { _count, ...publicEvent } = event;
    return publicEvent;
  }

  return event;
};

const updateEvent = async (organizationId, eventId, payload) => {
  const existingEvent = await prisma.event.findFirst({
    where: { id: eventId, organizationId },
    select: {
      id: true,
      slug: true,
      startDateTime: true,
      endDateTime: true,
    },
  });

  if (!existingEvent) {
    throw new AppError("Event not found in this organization.", 404);
  }

  const nextStart = payload.startDateTime || existingEvent.startDateTime;
  const nextEnd = payload.endDateTime || existingEvent.endDateTime;

  if (nextEnd <= nextStart) {
    throw new AppError("endDateTime must be after startDateTime.", 422);
  }

  if (payload.slug && payload.slug !== existingEvent.slug) {
    const existingSlug = await prisma.event.findUnique({
      where: { slug: payload.slug },
      select: { id: true },
    });
    if (existingSlug) {
      throw new AppError("An event with this slug already exists.", 409);
    }
  }

  // Never allow status or organizationId updates here.
  const data = {
    ...(payload.title !== undefined && { title: payload.title }),
    ...(payload.slug !== undefined && { slug: payload.slug }),
    ...(payload.description !== undefined && { description: payload.description }),
    ...(payload.category !== undefined && { category: payload.category }),
    ...(payload.venueName !== undefined && { venueName: payload.venueName }),
    ...(payload.address !== undefined && { address: payload.address }),
    ...(payload.city !== undefined && { city: payload.city }),
    ...(payload.bannerUrl !== undefined && { bannerUrl: payload.bannerUrl }),
    ...(payload.startDateTime !== undefined && { startDateTime: payload.startDateTime }),
    ...(payload.endDateTime !== undefined && { endDateTime: payload.endDateTime }),
  };

  if (Object.keys(data).length === 0) {
    throw new AppError("No valid fields provided for update.", 400);
  }

  return prisma.event.update({
    where: { id: existingEvent.id },
    data,
    select: ORG_EVENT_SELECT,
  });
};

const updateEventStatus = async (organizationId, eventId, nextStatus) => {
  const existingEvent = await prisma.event.findFirst({
    where: { id: eventId, organizationId },
    select: {
      id: true,
      title: true,
      category: true,
      venueName: true,
      startDateTime: true,
      endDateTime: true,
      status: true,
    },
  });

  if (!existingEvent) {
    throw new AppError("Event not found in this organization.", 404);
  }

  if (existingEvent.status === nextStatus) {
    throw new AppError(`Event is already in ${nextStatus} status.`, 409);
  }

  const allowedNextStatuses = ALLOWED_EVENT_TRANSITIONS[existingEvent.status] || [];
  if (!allowedNextStatuses.includes(nextStatus)) {
    throw new AppError(
      `Invalid status transition from ${existingEvent.status} to ${nextStatus}.`,
      409
    );
  }

  // Consistency checks before publishing
  if (nextStatus === "PUBLISHED") {
    if (
      !existingEvent.title ||
      !existingEvent.category ||
      !existingEvent.venueName ||
      !existingEvent.startDateTime ||
      !existingEvent.endDateTime
    ) {
      throw new AppError(
        "Event is missing required fields and cannot be published.",
        422
      );
    }

    if (existingEvent.endDateTime <= existingEvent.startDateTime) {
      throw new AppError(
        "Event endDateTime must be after startDateTime before publishing.",
        422
      );
    }

    if (existingEvent.endDateTime <= new Date()) {
      throw new AppError(
        "Cannot publish an event that has already ended.",
        422
      );
    }
  }

  return prisma.event.update({
    where: { id: existingEvent.id },
    data: { status: nextStatus },
    select: ORG_EVENT_SELECT,
  });
};

const deleteEvent = async (organizationId, eventId) => {
  return prisma.$transaction(async (tx) => {
    const existingEvent = await tx.event.findFirst({
      where: { id: eventId, organizationId },
      select: {
        id: true,
        status: true,
        _count: {
          select: {
            orders: true,
            tickets: true,
          },
        },
      },
    });

    if (!existingEvent) {
      throw new AppError("Event not found in this organization.", 404);
    }

    if (existingEvent._count.orders > 0 || existingEvent._count.tickets > 0) {
      throw new AppError(
        "Cannot delete an event with existing orders or tickets. Cancel the event instead to preserve historical records.",
        409
      );
    }

    if (existingEvent.status === "COMPLETED") {
      throw new AppError(
        "Completed events cannot be deleted to preserve event history.",
        409
      );
    }

    await tx.event.delete({
      where: { id: existingEvent.id },
    });

    return { deletedEventId: existingEvent.id };
  });
};

const discoverPublicEvents = async (query) => {
  const {
    search,
    category,
    city,
    startDate,
    endDate,
    minPrice,
    maxPrice,
    page,
    limit,
    sortBy,
    sortOrder,
  } = query;

  // Always enforce PUBLISHED status for public discovery.
  const where = {
    status: "PUBLISHED",
  };

  if (search) {
    where.OR = [
      { title: { contains: search, mode: "insensitive" } },
      { description: { contains: search, mode: "insensitive" } },
    ];
  }

  if (category) {
    where.category = { equals: category, mode: "insensitive" };
  }

  if (city) {
    where.city = { equals: city, mode: "insensitive" };
  }

  if (startDate || endDate) {
    where.startDateTime = {};
    if (startDate) {
      where.startDateTime.gte = new Date(startDate);
    }
    if (endDate) {
      where.startDateTime.lte = /^\d{4}-\d{2}-\d{2}$/.test(endDate)
        ? new Date(`${endDate}T23:59:59.999Z`)
        : new Date(endDate);
    }
  }

  if (minPrice !== undefined || maxPrice !== undefined) {
    where.ticketTiers = {
      some: {
        status: "ACTIVE",
        price: {
          ...(minPrice !== undefined && { gte: minPrice }),
          ...(maxPrice !== undefined && { lte: maxPrice }),
        },
      },
    };
  }

  const orderByField = SORT_FIELD_MAP[sortBy] || "startDateTime";
  const skip = (page - 1) * limit;

  const [events, total] = await Promise.all([
    prisma.event.findMany({
      where,
      orderBy: { [orderByField]: sortOrder },
      skip,
      take: limit,
      select: PUBLIC_EVENT_SELECT,
    }),
    prisma.event.count({ where }),
  ]);

  return { events, total, page, limit };
};

module.exports = {
  ALLOWED_EVENT_TRANSITIONS,
  createEvent,
  listOrganizationEvents,
  getEventById,
  updateEvent,
  updateEventStatus,
  deleteEvent,
  discoverPublicEvents,
};
