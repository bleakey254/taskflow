'use server';

import { revalidatePath } from 'next/cache';
import { requireAuth, requireRole } from '@/lib/middleware/auth';
import { prisma, INTERACTIVE_TRANSACTION_OPTIONS } from '@/lib/prisma';
import {
  Role,
  TaskStatus,
  DisputeStatus,
  SubmissionStatus,
  PaymentPurpose,
  PaymentStatus,
  NotificationType,
} from '@/types/prisma';

const OPEN_DISPUTE_STATUSES = [DisputeStatus.OPEN, DisputeStatus.IN_REVIEW];

// A worker or the owning client files a dispute on a task. Filing freezes the
// task (status DISPUTED) so no approval can pay out while it is arbitrated.
export async function openDispute(
  prevState: unknown | undefined,
  formData: FormData
): Promise<void> {
  'use server';

  const user = await requireAuth();

  const taskId = formData.get('taskId') as string | null;
  const reason = (formData.get('reason') as string | null)?.trim();
  const submissionId = (formData.get('submissionId') as string | null) || null;

  if (!taskId || !reason) {
    throw new Error('A task and a reason are required');
  }

  if (reason.length > 2000) {
    throw new Error('Keep the reason under 2000 characters');
  }

  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { id: true, title: true, clientId: true, status: true },
  });

  if (!task) {
    throw new Error('Task not found');
  }

  const isClientOwner = user.role === Role.CLIENT && task.clientId === user.id;

  const claimantId = user.id;
  let respondentId: string | null = null;
  let linkedSubmissionId: string | null = null;

  if (isClientOwner) {
    // The client disputes a worker's delivery, so name that worker if there is
    // one on the task.
    const submission = submissionId
      ? await prisma.submission.findUnique({
          where: { id: submissionId },
          select: { id: true, taskId: true, workerId: true },
        })
      : await prisma.submission.findFirst({
          where: { taskId: task.id },
          orderBy: { submittedAt: 'desc' },
          select: { id: true, taskId: true, workerId: true },
        });

    if (submission && submission.taskId === task.id) {
      respondentId = submission.workerId;
      linkedSubmissionId = submission.id;
    }
  } else if (user.role === Role.WORKER) {
    const unlock = await prisma.taskUnlock.findFirst({
      where: { taskId: task.id, workerId: user.id },
      select: { id: true },
    });

    if (!unlock) {
      throw new Error('You must unlock this task before disputing it');
    }

    respondentId = task.clientId;

    const submission = submissionId
      ? await prisma.submission.findFirst({
          where: { id: submissionId, taskId: task.id, workerId: user.id },
          select: { id: true },
        })
      : await prisma.submission.findFirst({
          where: { taskId: task.id, workerId: user.id },
          orderBy: { submittedAt: 'desc' },
          select: { id: true },
        });

    linkedSubmissionId = submission?.id ?? null;
  } else {
    throw new Error('Only the client or a worker on this task can open a dispute');
  }

  if (task.status === TaskStatus.COMPLETED) {
    throw new Error('This task is already completed');
  }

  if (task.status === TaskStatus.CANCELLED) {
    throw new Error('This task was cancelled');
  }

  const existing = await prisma.dispute.findFirst({
    where: { taskId: task.id, claimantId, status: { in: OPEN_DISPUTE_STATUSES } },
    select: { id: true },
  });

  if (existing) {
    throw new Error('You already have an open dispute on this task');
  }

  try {
    await prisma.$transaction(async (tx) => {
      const dispute = await tx.dispute.create({
        data: {
          taskId: task.id,
          submissionId: linkedSubmissionId,
          claimantId,
          respondentId,
          status: DisputeStatus.OPEN,
          reason,
        },
      });

      // Freeze the task. A completed or cancelled task cannot be reopened.
      await tx.task.updateMany({
        where: {
          id: task.id,
          status: { notIn: [TaskStatus.COMPLETED, TaskStatus.CANCELLED] },
        },
        data: { status: TaskStatus.DISPUTED },
      });

      if (respondentId) {
        await tx.notification.create({
          data: {
            recipientId: respondentId,
            type: NotificationType.DISPUTE_OPENED,
            title: 'Dispute opened',
            message: `A dispute was opened on "${task.title}". An administrator will review it.`,
            relatedEntityType: 'Dispute',
            relatedEntityId: dispute.id,
          },
        });
      }

      await tx.adminAction.create({
        data: {
          actorId: claimantId,
          action: 'DISPUTE_OPENED',
          entityType: 'Dispute',
          entityId: dispute.id,
          metadata: { taskId: task.id, respondentId },
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: claimantId,
          action: 'DISPUTE_OPENED',
          entityType: 'Dispute',
          entityId: dispute.id,
          metadata: { taskId: task.id },
        },
      });
    }, INTERACTIVE_TRANSACTION_OPTIONS);
  } catch (error) {
    console.error('Dispute creation error:', error);
    throw new Error('Could not open this dispute');
  }

  revalidatePath(`/worker/tasks/${task.id}`);
  revalidatePath('/worker/submissions');
  revalidatePath('/client/tasks');
  revalidatePath('/admin/dispute-center');
  revalidatePath('/admin/dashboard');
}

// Admin arbitrates an open dispute. PAY_WORKER releases the escrowed budget to
// the worker's wallet; REFUND_CLIENT returns it to the client and closes the
// task. Both paths require the task to have been funded.
export async function resolveDispute(formData: FormData): Promise<void> {
  'use server';

  const admin = await requireRole([Role.ADMIN]);

  const disputeId = formData.get('disputeId') as string | null;
  const outcome = formData.get('outcome') as string | null;
  const resolution = (formData.get('resolution') as string | null)?.trim();

  if (!disputeId || !['PAY_WORKER', 'REFUND_CLIENT'].includes(outcome ?? '')) {
    throw new Error('Dispute id and a valid outcome are required');
  }

  if (!resolution) {
    throw new Error('Add a short resolution note');
  }

  const dispute = await prisma.dispute.findUnique({
    where: { id: disputeId },
    include: {
      task: { select: { id: true, title: true, budget: true, clientId: true, fundedAt: true } },
      submission: { select: { id: true, workerId: true, status: true } },
    },
  });

  if (!dispute) {
    throw new Error('Dispute not found');
  }

  if (!OPEN_DISPUTE_STATUSES.includes(dispute.status as DisputeStatus)) {
    throw new Error('This dispute has already been resolved');
  }

  const payWorker = outcome === 'PAY_WORKER';
  const workerId = dispute.submission?.workerId ?? null;

  if (payWorker && !workerId) {
    throw new Error('This dispute has no worker submission to pay');
  }

  const funding = await prisma.payment.findFirst({
    where: {
      taskId: dispute.taskId,
      purpose: PaymentPurpose.TASK_FUNDING,
      status: PaymentStatus.SUCCEEDED,
    },
  });

  if (!funding) {
    throw new Error('This task has no escrowed funds to release');
  }

  // The escrow leaves exactly once. If it was already paid out or returned
  // (for example by an approval that raced this dispute), arbitrating it again
  // must not move money a second time.
  const fundingMetadata = (funding.metadata as Record<string, unknown> | null) ?? {};
  if (fundingMetadata.releasedAt || fundingMetadata.refundedAt) {
    throw new Error('The escrow for this task has already been settled');
  }

  try {
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.dispute.updateMany({
        where: { id: dispute.id, status: { in: OPEN_DISPUTE_STATUSES } },
        data: { status: DisputeStatus.RESOLVED, resolution },
      });

      if (claimed.count === 0) {
        throw new Error('This dispute has already been resolved');
      }

      await tx.payment.update({
        where: { id: funding.id },
        data: {
          status: payWorker ? PaymentStatus.SUCCEEDED : PaymentStatus.REFUNDED,
          metadata: {
            ...(funding.metadata as Record<string, unknown> | null),
            disputeId: dispute.id,
            outcome,
            settledAt: new Date().toISOString(),
            // Same marker approval writes, so a settlement is visible no matter
            // which path moved the money.
            ...(payWorker
              ? { releasedAt: new Date().toISOString(), releasedTo: workerId }
              : { refundedAt: new Date().toISOString() }),
          },
        },
      });

      if (payWorker && workerId) {
        const wallet = await tx.wallet.upsert({
          where: { workerId },
          update: {},
          create: { workerId },
        });

        await tx.wallet.update({
          where: { id: wallet.id },
          data: { balance: { increment: dispute.task.budget } },
        });

        await tx.walletTransaction.create({
          data: {
            walletId: wallet.id,
            type: 'TASK_EARNING',
            amount: dispute.task.budget,
            referenceId: dispute.id,
            referenceType: 'Dispute',
            metadata: { taskId: dispute.taskId, title: dispute.task.title },
          },
        });

        if (dispute.submission) {
          await tx.submission.updateMany({
            where: { id: dispute.submission.id, status: SubmissionStatus.PENDING },
            data: { status: SubmissionStatus.APPROVED, reviewedAt: new Date(), reviewerId: admin.id },
          });
        }

        await tx.taskUnlock.updateMany({
          where: { taskId: dispute.taskId, workerId },
          data: { status: TaskStatus.COMPLETED },
        });

        await tx.task.updateMany({
          where: { id: dispute.taskId },
          data: { status: TaskStatus.COMPLETED, completedAt: new Date() },
        });
      } else {
        await tx.payment.create({
          data: {
            userId: dispute.task.clientId,
            taskId: dispute.taskId,
            amount: dispute.task.budget,
            currency: 'USD',
            purpose: PaymentPurpose.REFUND,
            provider: 'ESCROW_SIMULATION',
            providerTransactionId: `REFUND_${dispute.id}`,
            internalTransactionId: `INT_REFUND_${dispute.id}`,
            status: PaymentStatus.SUCCEEDED,
            idempotencyKey: `dispute:${dispute.id}:refund`,
            metadata: { disputeId: dispute.id, reason: 'Dispute resolved for the client' },
          },
        });

        await tx.task.updateMany({
          where: { id: dispute.taskId },
          data: { status: TaskStatus.CANCELLED },
        });

        await tx.taskUnlock.updateMany({
          where: { taskId: dispute.taskId },
          data: { status: TaskStatus.REJECTED },
        });
      }

      const recipients = [dispute.claimantId, dispute.respondentId].filter(
        (id): id is string => Boolean(id)
      );

      if (recipients.length > 0) {
        await tx.notification.createMany({
          data: recipients.map((recipientId) => ({
            recipientId,
            type: NotificationType.DISPUTE_RESOLVED,
            title: 'Dispute resolved',
            message: `The dispute on "${dispute.task.title}" was resolved: ${resolution}`,
            relatedEntityType: 'Dispute',
            relatedEntityId: dispute.id,
          })),
        });
      }

      await tx.adminAction.create({
        data: {
          actorId: admin.id,
          action: 'DISPUTE_RESOLVED',
          entityType: 'Dispute',
          entityId: dispute.id,
          metadata: { outcome, resolution },
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: admin.id,
          action: 'DISPUTE_RESOLVED',
          entityType: 'Dispute',
          entityId: dispute.id,
          metadata: { outcome, taskId: dispute.taskId },
        },
      });
    }, INTERACTIVE_TRANSACTION_OPTIONS);
  } catch (error) {
    console.error('Dispute resolution error:', error);
    if (
      error instanceof Error &&
      (error.message === 'This dispute has already been resolved' ||
        error.message === 'This task has no escrowed funds to release' ||
        error.message === 'The escrow for this task has already been settled')
    ) {
      throw error;
    }
    throw new Error('Could not resolve this dispute');
  }

  revalidatePath('/admin/dispute-center');
  revalidatePath('/admin/dashboard');
  revalidatePath('/admin/escrow-and-payouts');
  revalidatePath('/worker/wallet');
  revalidatePath('/worker/submissions');
  revalidatePath('/client/tasks');
}

// Take a dispute under review without resolving it.
export async function startDisputeReview(formData: FormData): Promise<void> {
  'use server';

  const admin = await requireRole([Role.ADMIN]);
  const disputeId = formData.get('disputeId') as string | null;

  if (!disputeId) {
    throw new Error('Dispute id is required');
  }

  const updated = await prisma.dispute.updateMany({
    where: { id: disputeId, status: DisputeStatus.OPEN },
    data: { status: DisputeStatus.IN_REVIEW },
  });

  if (updated.count === 0) {
    throw new Error('Only open disputes can be taken under review');
  }

  await prisma.auditLog.create({
    data: {
      actorId: admin.id,
      action: 'DISPUTE_IN_REVIEW',
      entityType: 'Dispute',
      entityId: disputeId,
    },
  });

  revalidatePath('/admin/dispute-center');
}
