const prisma = require("../config/prisma");
const AppError = require("../utils/appError");

const SAFE_MEMBER_USER_SELECT = {
  id: true,
  fullName: true,
  email: true,
  phoneNumber: true,
};

const ORGANIZATION_SELECT = {
  id: true,
  name: true,
  slug: true,
  description: true,
  logoUrl: true,
  phoneNumber: true,
  email: true,
  createdAt: true,
  updatedAt: true,
};

const MEMBER_SELECT = {
  id: true,
  organizationId: true,
  userId: true,
  role: true,
  createdAt: true,
  updatedAt: true,
  user: {
    select: SAFE_MEMBER_USER_SELECT,
  },
};

const createOrganization = async (userId, payload) => {
  const slug = payload.slug.trim().toLowerCase();

  const existingOrg = await prisma.organization.findUnique({
    where: { slug },
    select: { id: true },
  });

  if (existingOrg) {
    throw new AppError("An organization with this slug already exists.", 409);
  }

  // Create organization and creator's OWNER membership atomically.
  return prisma.$transaction(async (tx) => {
    const organization = await tx.organization.create({
      data: {
        name: payload.name,
        slug,
        description: payload.description || null,
        logoUrl: payload.logoUrl || null,
        phoneNumber: payload.phoneNumber || null,
        email: payload.email || null,
      },
      select: ORGANIZATION_SELECT,
    });

    const membership = await tx.organizationMember.create({
      data: {
        organizationId: organization.id,
        userId,
        role: "OWNER",
      },
      select: {
        id: true,
        role: true,
        createdAt: true,
      },
    });

    return {
      organization,
      membership,
    };
  });
};

const listUserOrganizations = async (userId) => {
  const memberships = await prisma.organizationMember.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      role: true,
      createdAt: true,
      organization: {
        select: {
          ...ORGANIZATION_SELECT,
          _count: {
            select: {
              members: true,
              events: true,
            },
          },
        },
      },
    },
  });

  return memberships.map((membership) => ({
    ...membership.organization,
    myRole: membership.role,
    membershipId: membership.id,
    joinedAt: membership.createdAt,
  }));
};

const getOrganizationDetails = async (organizationId, orgMembership) => {
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: {
      ...ORGANIZATION_SELECT,
      _count: {
        select: {
          members: true,
          events: true,
        },
      },
    },
  });

  if (!organization) {
    throw new AppError("Organization not found.", 404);
  }

  return {
    ...organization,
    myRole: orgMembership.role,
  };
};

const listMembers = async (organizationId) => {
  return prisma.organizationMember.findMany({
    where: { organizationId },
    orderBy: [{ role: "asc" }, { createdAt: "asc" }],
    select: MEMBER_SELECT,
  });
};

const addMember = async (organizationId, actorRole, { email, role }) => {
  // ADMIN can only add STAFF members; only OWNER can add ADMIN or OWNER.
  if (actorRole === "ADMIN" && role !== "STAFF") {
    throw new AppError(
      "Admins can only add members with the STAFF role.",
      403
    );
  }

  const normalizedEmail = email.trim().toLowerCase();
  const user = await prisma.user.findUnique({
    where: { email: normalizedEmail },
    select: { id: true },
  });

  if (!user) {
    throw new AppError("No registered user found with that email address.", 404);
  }

  const existingMembership = await prisma.organizationMember.findUnique({
    where: {
      organizationId_userId: {
        organizationId,
        userId: user.id,
      },
    },
    select: { id: true },
  });

  if (existingMembership) {
    throw new AppError(
      "This user is already a member of the organization.",
      409
    );
  }

  return prisma.organizationMember.create({
    data: {
      organizationId,
      userId: user.id,
      role,
    },
    select: MEMBER_SELECT,
  });
};

const updateMemberRole = async (
  organizationId,
  memberId,
  actorRole,
  newRole
) => {
  return prisma.$transaction(async (tx) => {
    const targetMember = await tx.organizationMember.findFirst({
      where: { id: memberId, organizationId },
      select: {
        id: true,
        organizationId: true,
        userId: true,
        role: true,
      },
    });

    if (!targetMember) {
      throw new AppError("Member not found in this organization.", 404);
    }

    // ADMIN can only manage STAFF and cannot grant ADMIN or OWNER.
    if (actorRole === "ADMIN") {
      if (targetMember.role !== "STAFF") {
        throw new AppError(
          "Admins can only manage members with the STAFF role.",
          403
        );
      }
      if (newRole !== "STAFF") {
        throw new AppError(
          "Admins cannot promote members to ADMIN or OWNER.",
          403
        );
      }
    }

    if (targetMember.role === "OWNER" && newRole !== "OWNER") {
      const ownerCount = await tx.organizationMember.count({
        where: { organizationId, role: "OWNER" },
      });

      if (ownerCount <= 1) {
        throw new AppError(
          "Cannot demote the last OWNER of the organization.",
          409
        );
      }
    }

    return tx.organizationMember.update({
      where: { id: targetMember.id },
      data: { role: newRole },
      select: MEMBER_SELECT,
    });
  });
};

const removeMember = async (organizationId, memberId, actorRole) => {
  return prisma.$transaction(async (tx) => {
    const targetMember = await tx.organizationMember.findFirst({
      where: { id: memberId, organizationId },
      select: {
        id: true,
        organizationId: true,
        userId: true,
        role: true,
      },
    });

    if (!targetMember) {
      throw new AppError("Member not found in this organization.", 404);
    }

    // ADMIN can only remove STAFF members.
    if (actorRole === "ADMIN" && targetMember.role !== "STAFF") {
      throw new AppError(
        "Admins can only remove members with the STAFF role.",
        403
      );
    }

    if (targetMember.role === "OWNER") {
      const ownerCount = await tx.organizationMember.count({
        where: { organizationId, role: "OWNER" },
      });

      if (ownerCount <= 1) {
        throw new AppError(
          "Cannot remove the last OWNER of the organization.",
          409
        );
      }
    }

    await tx.organizationMember.delete({
      where: { id: targetMember.id },
    });

    return { removedMemberId: targetMember.id };
  });
};

module.exports = {
  createOrganization,
  listUserOrganizations,
  getOrganizationDetails,
  listMembers,
  addMember,
  updateMemberRole,
  removeMember,
};
