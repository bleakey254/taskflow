import bcrypt from 'bcrypt';
import { createHash } from 'crypto';
import { prisma } from './prisma';
import { UserStatus } from '@/types/prisma';

// Crypto is globally available in Node.js, no import needed

// Emails are stored and looked up in one canonical form, so "User@X.com" and
// "user@x.com" cannot become two separate accounts.
export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

// Password reset tokens live for an hour and are stored hashed, the same way
// session tokens are. A reset ends every session for the account.
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;
let lastSessionSweepAt = 0;
const SESSION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

// Password hashing and verification
export const hashPassword = async (password: string): Promise<string> => {
  const saltRounds = 12;
  return await bcrypt.hash(password, saltRounds);
};

export const verifyPassword = async (
  password: string,
  hashedPassword: string
): Promise<boolean> => {
  return await bcrypt.compare(password, hashedPassword);
};

// Session token generation and hashing
export const generateSessionToken = (): string => {
  // Generate a cryptographically secure random token
  return Array.from(
    crypto.getRandomValues(new Uint8Array(32))
  ).map(b => b.toString(16).padStart(2, '0')).join('');
};

export const hashSessionToken = async (token: string): Promise<string> => {
  // Deterministic hash: the same token must always produce the same value so
  // sessions can be looked up. bcrypt salts every hash, which made lookups
  // impossible and every session invalid.
  return createHash('sha256').update(token).digest('hex');
};

// Session creation
export const createSession = async (
  userId: string,
  ipAddress?: string,
  userAgent?: string
) => {
  // Generate session token
  const token = generateSessionToken();
  const tokenHash = await hashSessionToken(token);

  // Set expiration (e.g., 30 days from now)
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 30);

  // Create session record
  const session = await prisma.session.create({
    data: {
      userId,
      tokenHash,
      expiresAt,
      ipAddress,
      userAgent,
    },
  });

  return { session, token };
};

// Session validation
export const validateSession = async (token: string) => {  if (!token) return null;

  // Find session by token hash
  const tokenHash = await hashSessionToken(token);

  const session = await prisma.session.findUnique({
    where: { tokenHash },
    include: { user: true },
  });

  if (!session) return null;

  // Suspension must take effect immediately: end the account's sessions so a
  // cookie issued before the change cannot keep working (login re-checks too).
  if (session.user.status !== UserStatus.ACTIVE) {
    await prisma.session.deleteMany({ where: { userId: session.userId } });
    return null;
  }

  // Check if session has expired
  if (session.expiresAt < new Date()) {
    // Delete expired session
    await prisma.session.delete({ where: { id: session.id } });
    return null;
  }

  // Sweep expired sessions about once an hour. Until now nothing removed them,
  // so the table only ever grew. The write is best-effort: a failed sweep must
  // not break the request that happened to trigger it.
  if (Date.now() - lastSessionSweepAt > SESSION_SWEEP_INTERVAL_MS) {
    lastSessionSweepAt = Date.now();
    await prisma.session
      .deleteMany({ where: { expiresAt: { lt: new Date() } } })
      .catch((error) => console.error('Session sweep error:', error));
  }

  // Track activity, but do not write on every request: validateSession runs
  // several times per page render, and an unconditional update turned each
  // render into extra database writes. Once per 15 minutes is enough.
  const lastSeen = session.updatedAt.getTime();
  if (Date.now() - lastSeen > 15 * 60 * 1000) {
    await prisma.session.update({
      where: { id: session.id },
      data: { updatedAt: new Date() },
    });
  }

  // Return user without password
  const { password, ...userWithoutPassword } = session.user;
  return { user: userWithoutPassword, session };
};

// Session deletion (logout)
export const deleteSession = async (token: string) => {
  if (!token) return;

  const tokenHash = await hashSessionToken(token);
  await prisma.session.deleteMany({ where: { tokenHash } });
};

// Get user by ID
export const getUserById = async (userId: string) => {  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      name: true,
      role: true,
      status: true,
      createdAt: true,
      updatedAt: true,
    },
  });

  return user;
};
// Issue a single-use password reset token. The raw token goes to the user; only
// its hash is stored, so a database read cannot mint a working reset link.
export const createPasswordResetToken = async (userId: string): Promise<string> => {
  const token = generateSessionToken();
  const tokenHash = await hashSessionToken(token);

  await prisma.passwordResetToken.create({
    data: {
      userId,
      tokenHash,
      expiresAt: new Date(Date.now() + PASSWORD_RESET_TTL_MS),
    },
  });

  return token;
};

// Redeem a reset token and set a new password. Returns false for missing,
// expired or already-used tokens so the caller can show one message for all of
// those cases.
export const resetPasswordWithToken = async (
  token: string,
  newPassword: string
): Promise<boolean> => {
  const tokenHash = await hashSessionToken(token);
  const hashedPassword = await hashPassword(newPassword);

  return prisma.$transaction(async (tx) => {
    const record = await tx.passwordResetToken.findUnique({ where: { tokenHash } });

    if (!record || record.usedAt || record.expiresAt < new Date()) {
      return false;
    }

    await tx.passwordResetToken.update({
      where: { id: record.id },
      data: { usedAt: new Date() },
    });

    await tx.user.update({
      where: { id: record.userId },
      data: { password: hashedPassword },
    });

    // Anyone holding an old cookie is logged out by the reset.
    await tx.session.deleteMany({ where: { userId: record.userId } });

    // Other outstanding links for this account stop working too.
    await tx.passwordResetToken.updateMany({
      where: { userId: record.userId, usedAt: null },
      data: { usedAt: new Date() },
    });

    return true;
  });
};
