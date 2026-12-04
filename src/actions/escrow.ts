'use server';

import { revalidatePath } from 'next/cache';
import { randomUUID } from 'crypto';
import { requireRole } from '@/lib/middleware/auth';
import { prisma, INTERACTIVE_TRANSACTION_OPTIONS } from '@/lib/prisma';
import { CURRENCY } from '@/lib/constants';
import { isPaymentSimulationEnabled } from '@/lib/payments';
import {
  Role,
  TaskStatus,
  PaymentPurpose,
  PaymentStatus,
  NotificationType,
} from '@/types/prisma';

// Statuses where the client's budget may still be paid into escrow.
const FUNDABLE_STATUSES: TaskStatus[] = [
  TaskStatus.DRAFT,
  TaskStatus.SUBMITTED_FOR_APPROVAL,
  TaskStatus.PUBLISHED,
  TaskStatus.VIEWED,
  TaskStatus.UNLOCKED,
  TaskStatus.IN_PROGRESS,
];

// Statuses a client may still cancel (and get escrow back from).
const CANCELLABLE_STATUSES: TaskStatus[] = [
  TaskStatus.DRAFT,
  TaskStatus.SUBMITTED_FOR_APPROVAL,
  TaskStatus.PUBLISHED,
  TaskStatus.VIEWED,
  TaskStatus.UNLOCKED,
  TaskStatus.IN_PROGRESS,
];

// Pay the task budget into escrow. Workers are only paid out of money the
// client has actually put up: approveTaskSubmission refuses to credit a wallet
// for a task without a succeeded TASK_FUNDING payment.
export async function fundTask(formData: FormData): Promise<void> {
  'use server';

  const user = await requireRole([Role.CLIENT]);

  const taskId = formData.get('taskId') as string | null;
  if (!taskId) {
    throw new Error('Task id is required');
  }

  const task = await prisma.task.findFirst({
    where: { id: taskId, clientId: user.id },
    select: { id: true, title: true, budget: true, status: true, fundedAt: true },
  });

  if (!task) {
    throw new Error('Task not found');
  }

  if (task.fundedAt) {
    throw new Error('This task is already funded');
  }

  if (!FUNDABLE_STATUSES.includes(task.status as TaskStatus)) {
    throw new Error('This task can no longer be funded');
  }

  // Development simulates the charge. A production deployment has no client
  // card/escrow provider wired up, so funding there is only allowed when an
  // operator explicitly turns it on (for example after receiving a bank
  // transfer out of band): ESCROW_FUNDING_ENABLED=true.
  const fundingEnabled =
    isPaymentSimulationEnabled() || process.env.ESCROW_FUNDING_ENABLED === 'true';

  if (!fundingEnabled) {
    throw new Error(
      'Escrow funding is not enabled in this deployment. No charge was made.'
    );
  }

  const internalTransactionId = `INT_${randomUUID()}`;

  try {
    await prisma.$transaction(async (tx) => {
      // The null check is the claim: two concurrent clicks cannot both fund.
      const claimed = await tx.task.updateMany({
        where: { id: task.id, fundedAt: null },
        data: { fundedAt: new Date() },
      });

      if (claimed.count === 0) {
        throw new Error('This task is already funded');
      }

      await tx.payment.create({
        data: {
          userId: user.id,
          taskId: task.id,
          amount: task.budget,
          currency: CURRENCY,
          purpose: PaymentPurpose.TASK_FUNDING,
          provider: 'ESCROW_SIMULATION',
          providerTransactionId: `ESCROW_${randomUUID()}`,
          internalTransactionId,
          status: PaymentStatus.SUCCEEDED,
          idempotencyKey: `task:${task.id}:funding`,
          metadata: {
            simulated: isPaymentSimulationEnabled(),
            fundedAt: new Date().toISOString(),
            note: 'Client budget held in escrow for this task',
          },
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: 'TASK_FUNDED',
          entityType: 'Task',
          entityId: task.id,
          metadata: { amount: Number(task.budget.toString()), currency: CURRENCY },
        },
      });
    }, INTERACTIVE_TRANSACTION_OPTIONS);
  } catch (error) {
    console.error('Task funding error:', error);
    if (
      error instanceof Error &&
      (error.message === 'This task is already funded' ||
        error.message === 'This task can no longer be funded')
    ) {
      throw error;
    }
    throw new Error('Could not fund this task');
  }

  revalidatePath('/client/tasks');
  revalidatePath(`/client/tasks/${task.id}/submissions`);
  revalidatePath('/admin/escrow-and-payouts');
}

// Cancel a task. If it was funded, the held budget is returned to the client:
// the funding payment is marked REFUNDED and a REFUND row is written so the
// ledger shows where the money went.
export async function cancelTask(formData: FormData): Promise<void> {
  'use server';

  const user = await requireRole([Role.CLIENT]);

  const taskId = formData.get('taskId') as string | null;
  if (!taskId) {
    throw new Error('Task id is required');
  }

  const task = await prisma.task.findFirst({
    where: { id: taskId, clientId: user.id },
    select: { id: true, title: true, budget: true, status: true, fundedAt: true },
  });

  if (!task) {
    throw new Error('Task not found');
  }

  if (!CANCELLABLE_STATUSES.includes(task.status as TaskStatus)) {
    throw new Error('This task can no longer be cancelled');
  }

  try {
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.task.updateMany({
        where: { id: task.id, status: { in: CANCELLABLE_STATUSES } },
        data: { status: TaskStatus.CANCELLED },
      });

      if (claimed.count === 0) {
        throw new Error('This task can no longer be cancelled');
      }

      const unlocks = await tx.taskUnlock.findMany({
        where: { taskId: task.id },
        select: { workerId: true },
      });

      await tx.taskUnlock.updateMany({
        where: { taskId: task.id },
        data: { status: TaskStatus.REJECTED },
      });

      if (task.fundedAt) {
        const funding = await tx.payment.findFirst({
          where: {
            taskId: task.id,
            purpose: PaymentPurpose.TASK_FUNDING,
            status: PaymentStatus.SUCCEEDED,
          },
        });

        if (funding) {
          await tx.payment.update({
            where: { id: funding.id },
            data: {
              status: PaymentStatus.REFUNDED,
              metadata: {
                ...(funding.metadata as Record<string, unknown> | null),
                refundedAt: new Date().toISOString(),
              },
            },
          });

          // Separate row so the money trail is visible without reading metadata.
          await tx.payment.create({
            data: {
              userId: user.id,
              taskId: task.id,
              amount: task.budget,
              currency: CURRENCY,
              purpose: PaymentPurpose.REFUND,
              provider: 'ESCROW_SIMULATION',
              providerTransactionId: `REFUND_${randomUUID()}`,
              internalTransactionId: `INT_${randomUUID()}`,
              status: PaymentStatus.SUCCEEDED,
              idempotencyKey: `task:${task.id}:refund`,
              metadata: { reason: 'Task cancelled by the client' },
            },
          });
        }
      }

      if (unlocks.length > 0) {
        await tx.notification.createMany({
          data: unlocks.map((unlock) => ({
            recipientId: unlock.workerId,
            type: NotificationType.SYSTEM_UPDATE,
            title: 'Task cancelled',
            message: `"${task.title}" was cancelled by the client and is no longer accepting work.`,
            relatedEntityType: 'Task',
            relatedEntityId: task.id,
          })),
        });
      }

      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: 'TASK_CANCELLED',
          entityType: 'Task',
          entityId: task.id,
          metadata: { refunded: Boolean(task.fundedAt) },
        },
      });
    }, INTERACTIVE_TRANSACTION_OPTIONS);
  } catch (error) {
    console.error('Task cancellation error:', error);
    if (error instanceof Error && error.message === 'This task can no longer be cancelled') {
      throw error;
    }
    throw new Error('Could not cancel this task');
  }

  revalidatePath('/client/tasks');
  revalidatePath('/worker/tasks');
  revalidatePath('/admin/escrow-and-payouts');
  revalidatePath('/dashboard');
}
