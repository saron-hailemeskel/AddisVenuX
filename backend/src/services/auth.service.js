const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const prisma = require("../config/prisma");
const env = require("../config/env");
const AppError = require("../utils/appError");

const SAFE_USER_SELECT = {
  id: true,
  fullName: true,
  email: true,
  phoneNumber: true,
  role: true,
  createdAt: true,
  updatedAt: true,
};

let dummyHashPromise = null;

const getDummyPasswordHash = () => {
  if (!dummyHashPromise) {
    dummyHashPromise = bcrypt.hash("addisvenux-timing-protection", env.BCRYPT_SALT_ROUNDS);
  }
  return dummyHashPromise;
};

const signAccessToken = (user) => {
  return jwt.sign(
    {
      sub: user.id,
      role: user.role,
    },
    env.JWT_SECRET,
    {
      algorithm: "HS256",
      expiresIn: env.JWT_EXPIRES_IN,
    }
  );
};

const toSafeUser = (user) => ({
  id: user.id,
  fullName: user.fullName,
  email: user.email,
  phoneNumber: user.phoneNumber,
  role: user.role,
  createdAt: user.createdAt,
  updatedAt: user.updatedAt,
});

const registerUser = async ({ name, fullName, email, password, phoneNumber }) => {
  const normalizedEmail = email.trim().toLowerCase();
  const resolvedFullName = (fullName || name).trim();

  const existingUser = await prisma.user.findUnique({
    where: { email: normalizedEmail },
    select: { id: true },
  });

  if (existingUser) {
    throw new AppError("An account with this email already exists", 409);
  }

  const passwordHash = await bcrypt.hash(password, env.BCRYPT_SALT_ROUNDS);

  // Role is hardcoded to USER regardless of request payload to prevent privilege escalation.
  const user = await prisma.user.create({
    data: {
      fullName: resolvedFullName,
      email: normalizedEmail,
      passwordHash,
      phoneNumber: phoneNumber || null,
      role: "USER",
    },
    select: SAFE_USER_SELECT,
  });

  const token = signAccessToken(user);

  return { user, token };
};

const loginUser = async ({ email, password }) => {
  const normalizedEmail = email.trim().toLowerCase();

  const user = await prisma.user.findUnique({
    where: { email: normalizedEmail },
    select: {
      ...SAFE_USER_SELECT,
      passwordHash: true,
    },
  });

  // Always run bcrypt.compare to keep response timing consistent and avoid user enumeration.
  const hashToCompare = user ? user.passwordHash : await getDummyPasswordHash();
  const isPasswordValid = await bcrypt.compare(password, hashToCompare);

  if (!user || !isPasswordValid) {
    throw new AppError("Invalid email or password", 401);
  }

  const safeUser = toSafeUser(user);
  const token = signAccessToken(safeUser);

  return { user: safeUser, token };
};

const getCurrentUser = async (userId) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: SAFE_USER_SELECT,
  });

  if (!user) {
    throw new AppError("User account no longer exists", 401);
  }

  return user;
};

module.exports = {
  registerUser,
  loginUser,
  getCurrentUser,
};
