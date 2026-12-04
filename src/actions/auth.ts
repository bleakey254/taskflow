'use server';

import { redirect } from 'next/navigation';
import { cookies, headers } from 'next/headers';
import {
  hashPassword,
  verifyPassword,
  createSession,
  validateSession,
  deleteSession,
  normalizeEmail,
  createPasswordResetToken,
  resetPasswordWithToken,
} from '@/lib/auth';
import { consume, reset as resetRateLimit, retryMessage } from '@/lib/rate-limit';
import { sendEmail } from '@/lib/email';
import { prisma, INTERACTIVE_TRANSACTION_OPTIONS } from '@/lib/prisma';
import { Role, UserStatus } from '@/types/prisma';

const MIN_PASSWORD_LENGTH = 8;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LOGIN_LIMIT = 8;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const REGISTER_LIMIT = 10;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const RESET_REQUEST_LIMIT = 5;
const RESET_REQUEST_WINDOW_MS = 60 * 60 * 1000;
const RESET_SUBMIT_LIMIT = 10;
const RESET_SUBMIT_WINDOW_MS = 15 * 60 * 1000;

async function clientAddress(): Promise<string> {
  const headerStore = await headers();
  const forwarded = headerStore.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return headerStore.get('x-real-ip') ?? 'local';
}

// Registration action
export async function registerUser(
  prevState: unknown | undefined,
  formData: FormData
): Promise<void> {
  'use server';

  const rawEmail = formData.get('email') as string;
  const password = formData.get('password') as string;
  const name = formData.get('name') as string;
  const role = formData.get('role') as Role;

  const email = rawEmail ? normalizeEmail(rawEmail) : '';
  const trimmedName = name?.trim();

  // Basic validation
  if (!email || !password || !trimmedName || !role) {
    throw new Error('All fields are required');
  }

  if (!EMAIL_PATTERN.test(email)) {
    throw new Error('Enter a valid email address');
  }

  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }

  if (![Role.WORKER, Role.CLIENT].includes(role)) {
    throw new Error('Invalid role selected');
  }

  const limit = await consume(`register:${await clientAddress()}`, REGISTER_LIMIT, REGISTER_WINDOW_MS);
  if (!limit.allowed) {
    throw new Error(retryMessage(limit.retryAfterSeconds));
  }

  // Check if user already exists
  const existingUser = await prisma.user.findUnique({
    where: { email },
  });

  if (existingUser) {
    throw new Error('An account with this email already exists');
  }

  try {
    // Hash password
    const hashedPassword = await hashPassword(password);

    // User, profile and wallet are created together. Separate calls could
    // leave an account with no wallet, which breaks every earning path.
    const user = await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          email,
          password: hashedPassword,
          name: trimmedName,
          role: role as Role,
          status: UserStatus.ACTIVE,
        },
      });

      // Create profile based on role
      if (role === Role.WORKER) {
        await tx.workerProfile.create({
          data: {
            userId: created.id,
          },
        });

        // Every worker needs a wallet before they can earn or withdraw.
        await tx.wallet.create({
          data: {
            workerId: created.id,
          },
        });
      } else if (role === Role.CLIENT) {
        await tx.clientProfile.create({
          data: {
            userId: created.id,
          },
        });
      }

      return created;
    }, INTERACTIVE_TRANSACTION_OPTIONS);

    // Auto-login after registration
    const { session, token } = await createSession(user.id);

    // Set cookie
    const cookieStore = await cookies();
    cookieStore.set('session-token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
      expires: session.expiresAt,
    });
  } catch (error) {
    console.error('Registration error:', error);
    // Two signups racing for one address: the unique index decides, and the
    // loser should see the same message as the pre-check above.
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002') {
      throw new Error('An account with this email already exists');
    }
    throw new Error('An error occurred during registration');
  }

  // Redirect stays outside the try block: redirect() signals by throwing
  // NEXT_REDIRECT, which the catch above would swallow into a sign-up failure.
  redirect('/dashboard');
}

// Login action
export async function loginUser(
  prevState: unknown | undefined,
  formData: FormData
): Promise<void> {
  'use server';

  const rawEmail = formData.get('email') as string;
  const password = formData.get('password') as string;

  // Basic validation
  if (!rawEmail || !password) {
    throw new Error('Email and password are required');
  }

  const email = normalizeEmail(rawEmail);
  const rateLimitKey = `login:${await clientAddress()}:${email}`;
  const limit = await consume(rateLimitKey, LOGIN_LIMIT, LOGIN_WINDOW_MS);
  if (!limit.allowed) {
    throw new Error(retryMessage(limit.retryAfterSeconds));
  }

  // Find user by email
  const user = await prisma.user.findUnique({
    where: { email },
  });

  if (!user) {
    // Return generic error to prevent email enumeration
    throw new Error('Invalid credentials');
  }

  // Verify password
  const isValidPassword = await verifyPassword(password, user.password);

  if (!isValidPassword) {
    throw new Error('Invalid credentials');
  }

  // Check if user is active
  if (user.status !== UserStatus.ACTIVE) {
    throw new Error('Account is deactivated');
  }

  // Successful login clears the failure window for this address.
  await resetRateLimit(rateLimitKey);

  try {
    // Create session
    const { session, token } = await createSession(user.id);

    // Set cookie
    const cookieStore = await cookies();
    cookieStore.set('session-token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
      expires: session.expiresAt,
    });

  } catch (error) {
    console.error('Login error:', error);
    throw new Error('An error occurred during login');
  }

  // Redirect stays outside the try block: redirect() signals by throwing
  // NEXT_REDIRECT, which the catch above would swallow into a login failure.
  if (user.role === Role.ADMIN) {
    redirect('/admin/dashboard');
  }

  redirect('/dashboard');
}

// Logout action
export async function logoutUser(
  _prevState: unknown | undefined,
  formData: FormData
): Promise<never> {
  'use server';

  const cookieStore = await cookies();
  const token = cookieStore.get('session-token')?.value;

  if (token) {
    await deleteSession(token);
    cookieStore.delete('session-token');
  }

  const result = redirect('/login');
  return result;
}

// Get current user action
export async function getCurrentUser(): Promise<{ user: null | { id: string; email: string; name: string; role: string; status: string; createdAt: Date; updatedAt: Date } }> {
  'use server';

  const cookieStore = await cookies();
  const token = cookieStore.get('session-token')?.value;

  if (!token) {
    return { user: null };
  }

  const validationResult = await validateSession(token);

  if (!validationResult) {
    return { user: null };
  }

  return { user: validationResult.user };
}

// Simple sign out action (no form data required)
export async function signOut(): Promise<void> {
  'use server';

  const cookieStore = await cookies();
  const token = cookieStore.get('session-token')?.value;

  if (token) {
    await deleteSession(token);
    cookieStore.delete('session-token');
  }
}

// Start a password reset. The response is deliberately identical whether or not
// the address belongs to an account, so this cannot be used to enumerate users.
export async function requestPasswordReset(
  prevState: unknown | undefined,
  formData: FormData
): Promise<void> {
  'use server';

  const rawEmail = (formData.get('email') as string | null) ?? '';
  const email = normalizeEmail(rawEmail);

  if (!EMAIL_PATTERN.test(email)) {
    throw new Error('Enter a valid email address');
  }

  const limit = await consume(
    `reset-request:${await clientAddress()}:${email}`,
    RESET_REQUEST_LIMIT,
    RESET_REQUEST_WINDOW_MS
  );

  if (!limit.allowed) {
    throw new Error(retryMessage(limit.retryAfterSeconds));
  }

  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, name: true, email: true, status: true },
  });

  if (user && user.status === UserStatus.ACTIVE) {
    const token = await createPasswordResetToken(user.id);
    const appUrl = process.env.APP_URL ?? 'http://127.0.0.1:3000';
    const resetUrl = `${appUrl.replace(/\/$/, '')}/reset-password?token=${token}`;

    await sendEmail({
      to: user.email,
      subject: 'Reset your TaskFlow password',
      text: [
        `Hi ${user.name},`,
        '',
        'Use this link within the next hour to choose a new password:',
        resetUrl,
        '',
        'If you did not ask for this, you can ignore this email.',
      ].join('\n'),
    });
  }

  redirect('/forgot-password?sent=1');
}

// Redeem a reset token. Returns success/error instead of throwing so the page
// can show the message inline; the caller redirects afterwards.
export async function resetPassword(
  prevState: unknown | undefined,
  formData: FormData
): Promise<{ success: boolean; error?: string }> {
  'use server';

  const token = (formData.get('token') as string | null)?.trim();
  const password = (formData.get('password') as string | null) ?? '';
  const confirmPassword = (formData.get('confirmPassword') as string | null) ?? '';

  if (!token) {
    return { success: false, error: 'This reset link is missing its token.' };
  }

  const limit = await consume(
    `reset-submit:${await clientAddress()}`,
    RESET_SUBMIT_LIMIT,
    RESET_SUBMIT_WINDOW_MS
  );

  if (!limit.allowed) {
    return { success: false, error: retryMessage(limit.retryAfterSeconds) };
  }

  if (password.length < MIN_PASSWORD_LENGTH) {
    return {
      success: false,
      error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters`,
    };
  }

  if (password !== confirmPassword) {
    return { success: false, error: 'Both passwords must match' };
  }

  const reset = await resetPasswordWithToken(token, password);

  if (!reset) {
    return { success: false, error: 'This reset link is invalid or has expired.' };
  }

  return { success: true };
}
