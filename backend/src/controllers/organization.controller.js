const organizationService = require("../services/organization.service");
const { sendCreated, sendSuccess } = require("../utils/response");

const createOrganization = async (req, res) => {
  const result = await organizationService.createOrganization(
    req.user.id,
    req.body
  );
  return sendCreated(res, result, "Organization created successfully");
};

const listMyOrganizations = async (req, res) => {
  const organizations = await organizationService.listUserOrganizations(
    req.user.id
  );
  return sendSuccess(
    res,
    { organizations },
    "Organizations retrieved successfully"
  );
};

const getOrganizationDetails = async (req, res) => {
  const organization = await organizationService.getOrganizationDetails(
    req.organization.id,
    req.orgMembership
  );
  return sendSuccess(
    res,
    { organization },
    "Organization details retrieved successfully"
  );
};

const listMembers = async (req, res) => {
  const members = await organizationService.listMembers(req.organization.id);
  return sendSuccess(
    res,
    { members },
    "Organization members retrieved successfully"
  );
};

const addMember = async (req, res) => {
  const member = await organizationService.addMember(
    req.organization.id,
    req.orgMembership.role,
    req.body
  );
  return sendCreated(res, { member }, "Member added successfully");
};

const updateMemberRole = async (req, res) => {
  const member = await organizationService.updateMemberRole(
    req.organization.id,
    req.params.memberId,
    req.orgMembership.role,
    req.body.role
  );
  return sendSuccess(res, { member }, "Member role updated successfully");
};

const removeMember = async (req, res) => {
  const result = await organizationService.removeMember(
    req.organization.id,
    req.params.memberId,
    req.orgMembership.role
  );
  return sendSuccess(res, result, "Member removed successfully");
};

module.exports = {
  createOrganization,
  listMyOrganizations,
  getOrganizationDetails,
  listMembers,
  addMember,
  updateMemberRole,
  removeMember,
};
