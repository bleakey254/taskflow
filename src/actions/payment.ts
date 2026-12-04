'use server';

import { revalidatePath } from 'next/cache';
import { randomUUID } from 'crypto';
import { requireRole } from '@/lib/middleware/auth';
import { prisma, INTERACTIVE_TRANSACTION_OPTIONS } from '@/lib/prisma';
import { UNLOCK_FEE, CURRENCY } from '@/lib/constants';
import { isPaymentSimulationEnabled } from '@/lib/payments';
import { initiateStkPush, isMpesaConfigured, normalizeMpesaPhone } from '@/lib/mpesa-client';
import {
  Role,
  TaskStatus,
  PaymentPurpose,
  PaymentStatus,
  NotificationType,
} from '@/types/prisma';

const UNLOCKABLE_STATUSES = [
  TaskStatus.PUBLISHED,
  TaskStatus.VIEWED,
  TaskStatus.UNLOCKED,
  TaskStatus.IN_PROGRESS,
];

export type UnlockPaymentResult = { success: boolean; error?: string; redirectUrl?: string };

// Initiate task unlock payment
export async function initiateTaskUnlockPayment(
  prevState: unknown | undefined,
  formData: FormData
): Promise<UnlockPaymentResult> {
  'use server';

  const user = await requireRole([Role.WORKER]);

  const taskId = formData.get('taskId') as string | null;
  const phoneNumber = (formData.get('phoneNumber') as string | null)?.trim();

  if (!taskId || !phoneNumber) {
    return { success: false, error: 'Task ID and phone number are required' };
  }

  // Validate phone number format (basic E.164 check)
  if (!/^\+?[1-9]\d{1,14}$/.test(phoneNumber)) {
    return { success: false, error: 'Please enter a valid phone number' };
  }

  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { id: true, budget: true, status: true },
  });

  if (!task) {
    return { success: false, error: 'Task not found' };
  }

  if (!UNLOCKABLE_STATUSES.includes(task.status as TaskStatus)) {
    return { success: false, error: 'This task is not available for unlocking' };
  }

  const existingUnlock = await prisma.taskUnlock.findFirst({
    where: { taskId, workerId: user.id },
  });

  if (existingUnlock) {
    return { success: false, error: 'You have already unlocked this task' };
  }

  // The key is scoped to the attempt, not just the task: a worker whose charge
  // failed must be able to try again, and a key reused across attempts would
  // collide with the FAILED row and refuse the retry as a double submit. A
  // genuine double submit still produces the same key here, so the second one
  // fails on idempotency; the unique unlock below backstops that too.
  const previousAttempts = await prisma.payment.count({
    where: { userId: user.id, taskId: task.id, purpose: PaymentPurpose.TASK_UNLOCK },
  });
  const idempotencyKey = `${user.id}:${taskId}:unlock:${previousAttempts + 1}`;

  // Real STK push: the payment stays PENDING until /api/webhooks/mpesa records
  // the customer's result. Nothing here may mark it paid.
  if (!isPaymentSimulationEnabled()) {
    if (!isMpesaConfigured()) {
      return {
        success: false,
        error: 'M-Pesa checkout is not configured in this deployment yet. No charge was made.',
      };
    }

    const internalTransactionId = `INT_${randomUUID()}`;
    let payment: { id: string };

    try {
      payment = await prisma.payment.create({
        data: {
          userId: user.id,
          taskId: task.id,
          amount: UNLOCK_FEE,
          currency: CURRENCY,
          purpose: PaymentPurpose.TASK_UNLOCK,
          provider: 'MPESA',
          providerTransactionId: internalTransactionId,
          internalTransactionId,
          status: PaymentStatus.PENDING,
          idempotencyKey,
          metadata: { phoneNumber, channel: 'STK_PUSH' },
        },
        select: { id: true },
      });
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002') {
        return { success: false, error: 'You have already unlocked this task' };
      }
      console.error('Payment reservation error:', error);
      return { success: false, error: 'An error occurred while processing payment' };
    }

    try {
      const callbackUrl =
        process.env.MPESA_CALLBACK_URL ??
        `${(process.env.APP_URL ?? 'http://127.0.0.1:3000').replace(/\/$/, '')}/api/webhooks/mpesa`;

      const stk = await initiateStkPush({
        phoneNumber: normalizeMpesaPhone(phoneNumber),
        amount: UNLOCK_FEE,
        accountReference: `TASK-${task.id.slice(0, 8)}`,
        description: 'Task unlock',
        callbackUrl,
      });

      await prisma.payment.update({
        where: { id: payment.id },
        data: {
          // The webhook finds the row by either id, so store the provider's
          // checkout id as soon as it exists.
          providerTransactionId: stk.checkoutRequestId,
          metadata: {
            phoneNumber,
            channel: 'STK_PUSH',
            checkoutRequestId: stk.checkoutRequestId,
            merchantRequestId: stk.merchantRequestId ?? null,
            requestedAt: new Date().toISOString(),
          },
        },
      });
    } catch (error) {
      console.error('M-Pesa STK push error:', error);
      await prisma.payment.update({
        where: { id: payment.id },
        data: {
          status: PaymentStatus.FAILED,
          metadata: {
            phoneNumber,
            channel: 'STK_PUSH',
            failureReason: error instanceof Error ? error.message : 'STK push failed',
          },
        },
      });
      return {
        success: false,
        error: 'M-Pesa could not start the payment. You were not charged — please try again.',
      };
    }

    revalidatePath(`/worker/tasks/${taskId}/lock`);

    return { success: true, redirectUrl: `/worker/tasks/${taskId}/lock?pending=1` };
  }

  try {
    await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.create({
        data: {
          userId: user.id,
          taskId: task.id,
          amount: UNLOCK_FEE,
          currency: CURRENCY,
          purpose: PaymentPurpose.TASK_UNLOCK,
          provider: 'MPESA',
          providerTransactionId: `MPESA_SIM_${randomUUID()}`,
          internalTransactionId: `INT_${randomUUID()}`,
          status: PaymentStatus.SUCCEEDED,
          idempotencyKey,
          metadata: {
            phoneNumber,
            simulated: true,
            simulatedAt: new Date().toISOString(),
          },
        },
      });

      await tx.taskUnlock.create({
        data: {
          taskId: task.id,
          workerId: user.id,
          paymentId: payment.id,
          status: TaskStatus.UNLOCKED,
        },
      });

      await tx.notification.create({
        data: {
          recipientId: user.id,
          type: NotificationType.SYSTEM_UPDATE,
          title: 'Task unlocked',
          message: `You unlocked a task for $${UNLOCK_FEE.toFixed(2)} (development simulation, no money moved).`,
          relatedEntityType: 'Task',
          relatedEntityId: task.id,
        },
      });
    }, INTERACTIVE_TRANSACTION_OPTIONS);
  } catch (error) {
    console.error('Payment initiation error:', error);
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002') {
      return { success: false, error: 'You have already unlocked this task' };
    }
    return { success: false, error: 'An error occurred while processing payment' };
  }

  revalidatePath('/worker/tasks');
  revalidatePath(`/worker/tasks/${taskId}`);
  revalidatePath('/dashboard');

  return { success: true, redirectUrl: `/worker/tasks/${taskId}` };
}
