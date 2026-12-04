'use server';

import { revalidatePath } from 'next/cache';
import { requireAuth, requireRole } from '@/lib/middleware/auth';
import { prisma, INTERACTIVE_TRANSACTION_OPTIONS } from '@/lib/prisma';
import { MIN_TASK_BUDGET, CURRENCY } from '@/lib/constants';
import {
  Role,
  TaskStatus,
  SubmissionStatus,
  NotificationType,
  PaymentPurpose,
  PaymentStatus,
} from '@/types/prisma';

// Approval pays the worker, so the client's money must already be in escrow.
const TASK_NOT_FUNDED =
  'This task has no escrow funding yet. Fund the task budget before approving work.';

// A dispute freezes the task so the same escrow cannot be paid out here and
// again by the administrator arbitrating the dispute.
const TASK_DISPUTED =
  'This task is under dispute. An administrator must resolve it before the work can be approved.';

// Rejecting during a dispute would close the submission being arbitrated and
// reset progress on a task an administrator has frozen.
const TASK_DISPUTED_REJECTION =
  'This task is under dispute. An administrator must resolve it before the submission can be rejected.';

// Task creation action (creates a DRAFT: the client publishes it afterwards)
export async function createTask(
  prevState: unknown | undefined,
  formData: FormData
): Promise<void> {
  'use server';

  const user = await requireRole([Role.CLIENT]);

  const title = (formData.get('title') as string | null)?.trim();
  const description = (formData.get('description') as string | null)?.trim();
  const previewDescription = (formData.get('previewDescription') as string | null)?.trim();
  const categoryId = formData.get('categoryId') as string | null;
  const budget = formData.get('budget') as string | null;
  const deadlineStr = formData.get('deadline') as string | null;

  if (!title || !description || !previewDescription || !categoryId || !budget) {
    throw new Error('All fields are required');
  }

  if (previewDescription.length > 200) {
    throw new Error('Preview description must be 200 characters or fewer');
  }

  const budgetValue = Number(budget);
  if (!Number.isFinite(budgetValue) || budgetValue < MIN_TASK_BUDGET) {
    throw new Error(`Budget must be at least $${MIN_TASK_BUDGET.toFixed(2)}`);
  }

  // The category id comes from the database, so a stale or tampered value must
  // fail here with a readable message instead of a foreign-key error.
  const category = await prisma.taskCategory.findUnique({ where: { id: categoryId } });
  if (!category) {
    throw new Error('Choose a valid category');
  }

  let deadline: Date | undefined;
  if (deadlineStr) {
    deadline = new Date(deadlineStr);
    if (Number.isNaN(deadline.getTime())) {
      throw new Error('Invalid deadline date');
    }
  }

  try {
    await prisma.task.create({
      data: {
        title,
        description,
        previewDescription,
        categoryId: category.id,
        budget: budgetValue,
        currency: CURRENCY,
        clientId: user.id,
        status: TaskStatus.DRAFT,
        deadline,
      },
    });
  } catch (error) {
    console.error('Task creation error:', error);
    throw new Error('Could not create the task');
  }

  revalidatePath('/client/tasks');
}

// Publish a draft so workers can see and unlock it
export async function publishTask(formData: FormData): Promise<void> {
  'use server';

  const user = await requireRole([Role.CLIENT]);
  const taskId = formData.get('taskId') as string | null;

  if (!taskId) {
    throw new Error('Task id is required');
  }

  const task = await prisma.task.findFirst({ where: { id: taskId, clientId: user.id } });
  if (!task) {
    throw new Error('Task not found');
  }

  if (task.status !== TaskStatus.DRAFT) {
    throw new Error('Only draft tasks can be published');
  }

  await prisma.task.update({
    where: { id: task.id },
    data: { status: TaskStatus.PUBLISHED, publishedAt: new Date() },
  });

  revalidatePath('/client/tasks');
  revalidatePath('/worker/tasks');
  revalidatePath('/dashboard');
}

// Submit a draft for admin review instead of publishing it directly
export async function submitTaskForApproval(formData: FormData): Promise<void> {
  'use server';

  const user = await requireRole([Role.CLIENT]);
  const taskId = formData.get('taskId') as string | null;

  if (!taskId) {
    throw new Error('Task id is required');
  }

  const task = await prisma.task.findFirst({ where: { id: taskId, clientId: user.id } });
  if (!task) {
    throw new Error('Task not found');
  }

  // A task already awaiting review is a no-op success, so a double click or a
  // stale tab does not report a failure for work that was already accepted.
  if (task.status !== TaskStatus.DRAFT && task.status !== TaskStatus.SUBMITTED_FOR_APPROVAL) {
    throw new Error('Only draft tasks can be submitted for approval');
  }

  if (task.status === TaskStatus.DRAFT) {
    try {
      await prisma.$transaction(async (tx) => {
        // The status change is the claim: only the request that moves the task
        // out of DRAFT records the audit row, so concurrent submissions cannot
        // create duplicates.
        const claimed = await tx.task.updateMany({
          where: { id: task.id, status: TaskStatus.DRAFT },
          data: { status: TaskStatus.SUBMITTED_FOR_APPROVAL },
        });

        if (claimed.count === 0) {
          return;
        }

        await tx.adminAction.create({
          data: {
            actorId: user.id,
            action: 'TASK_SUBMITTED_FOR_APPROVAL',
            entityType: 'Task',
            entityId: task.id,
            metadata: { from: task.status },
          },
        });
      }, INTERACTIVE_TRANSACTION_OPTIONS);
    } catch (error) {
      console.error('Task submit-for-approval error:', error);
      throw new Error('Could not submit this task for approval');
    }
  }

  revalidatePath('/client/tasks');
  revalidatePath('/admin/task-approval-center');
  revalidatePath('/admin/all-tasks');
  revalidatePath('/admin/dashboard');
}

// Task submission action
export async function submitTask(
  prevState: unknown | undefined,
  formData: FormData
): Promise<void> {
  'use server';

  const user = await requireRole([Role.WORKER]);

  const taskId = formData.get('taskId') as string | null;
  const content = (formData.get('content') as string | null)?.trim();
  const attachmentsStr = formData.get('attachments') as string | null;

  if (!taskId || !content) {
    throw new Error('Task ID and content are required');
  }

  let attachments: unknown = undefined;
  if (attachmentsStr) {
    try {
      attachments = JSON.parse(attachmentsStr);
    } catch {
      throw new Error('Attachments must be a JSON array of URLs');
    }
  }

  const UNLOCK_REQUIRED = 'You must unlock this task before submitting work';
  const ALREADY_PENDING = 'You already have a submission waiting for review';

  try {
    await prisma.$transaction(async (tx) => {
      // Lock this worker's unlock row for the whole submission. A second
      // concurrent submit waits here until the first commits, so the pending
      // check below cannot let both through: no unique index guards an open
      // submission, only this row serializes them.
      const lockedUnlocks = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "TaskUnlock"
        WHERE "taskId" = ${taskId} AND "workerId" = ${user.id}
        FOR UPDATE
      `;

      if (lockedUnlocks.length === 0) {
        throw new Error(UNLOCK_REQUIRED);
      }

      const taskUnlock = await tx.taskUnlock.findFirst({
        where: { taskId, workerId: user.id },
        include: { task: true },
      });

      if (!taskUnlock) {
        throw new Error(UNLOCK_REQUIRED);
      }

      // Progress is tracked on the unlock, not on the shared task row.
      const unlockStatus = taskUnlock.status as TaskStatus;
      if (![TaskStatus.UNLOCKED, TaskStatus.IN_PROGRESS].includes(unlockStatus)) {
        throw new Error('Your submission for this task is already waiting for review');
      }

      const closedTaskStatuses = [TaskStatus.COMPLETED, TaskStatus.CANCELLED, TaskStatus.DISPUTED];
      if (closedTaskStatuses.includes(taskUnlock.task.status as TaskStatus)) {
        throw new Error('This task is no longer accepting work');
      }

      const pendingSubmission = await tx.submission.findFirst({
        where: { taskId, workerId: user.id, status: SubmissionStatus.PENDING },
      });

      if (pendingSubmission) {
        throw new Error(ALREADY_PENDING);
      }

      await tx.submission.create({
        data: {
          taskId,
          workerId: user.id,
          content,
          attachments: attachments as never,
          status: SubmissionStatus.PENDING,
        },
      });

      await tx.taskUnlock.update({
        where: { id: taskUnlock.id },
        data: { status: TaskStatus.IN_PROGRESS },
      });

      await tx.task.updateMany({
        where: {
          id: taskId,
          status: { in: [TaskStatus.PUBLISHED, TaskStatus.VIEWED, TaskStatus.UNLOCKED] },
        },
        data: { status: TaskStatus.IN_PROGRESS },
      });
    }, INTERACTIVE_TRANSACTION_OPTIONS);
  } catch (error) {
    console.error('Task submission error:', error);
    if (error instanceof Error) {
      // The checks above run inside the transaction now, so their messages
      // have to survive the catch to stay readable in the form.
      if (
        error.message === UNLOCK_REQUIRED ||
        error.message === ALREADY_PENDING ||
        error.message === 'Your submission for this task is already waiting for review' ||
        error.message === 'This task is no longer accepting work'
      ) {
        throw error;
      }
    }
    throw new Error('Could not submit your work');
  }

  revalidatePath(`/worker/tasks/${taskId}`);
  revalidatePath('/worker/submissions');
  revalidatePath('/client/tasks');
  revalidatePath('/dashboard');
}

// Task approval action (for clients/reviewers)
export async function approveTaskSubmission(
  prevState: unknown | undefined,
  formData: FormData
): Promise<void> {
  'use server';

  const user = await requireAuth();

  const submissionId = formData.get('submissionId') as string | null;
  const feedback = (formData.get('feedback') as string | null) ?? '';
  const ratingStr = formData.get('rating') as string | null;

  if (!submissionId) {
    throw new Error('Submission ID is required');
  }

  const submission = await prisma.submission.findUnique({
    where: { id: submissionId },
    include: { task: true },
  });

  if (!submission) {
    throw new Error('Submission not found');
  }

  const isTaskOwner = submission.task.clientId === user.id;
  const isAdmin = user.role === Role.ADMIN;

  if (!isTaskOwner && !isAdmin) {
    throw new Error('Unauthorized to approve this submission');
  }

  if (submission.status !== SubmissionStatus.PENDING) {
    throw new Error('Only pending submissions can be approved');
  }

  if (submission.task.status === TaskStatus.DISPUTED) {
    throw new Error(TASK_DISPUTED);
  }

  let rating: number | undefined;
  if (ratingStr) {
    const ratingNum = parseInt(ratingStr, 10);
    if (!Number.isNaN(ratingNum) && ratingNum >= 1 && ratingNum <= 5) {
      rating = ratingNum;
    }
  }

  const payout = submission.task.budget;
  const reviewerId = user.id;

  try {
    await prisma.$transaction(async (tx) => {
      // Atomically claim the submission: a second concurrent approval finds
      // nothing pending and must not credit the wallet twice.
      const claimed = await tx.submission.updateMany({
        where: { id: submissionId, status: SubmissionStatus.PENDING },
        data: {
          status: SubmissionStatus.APPROVED,
          reviewedAt: new Date(),
          reviewerId,
          feedback,
        },
      });

      if (claimed.count === 0) {
        throw new Error('Only pending submissions can be approved');
      }

      await tx.submissionReview.create({
        data: {
          submissionId,
          reviewerId,
          feedback,
          rating,
        },
      });

      // Mark the worker's own progress and complete the task.
      await tx.taskUnlock.updateMany({
        where: { taskId: submission.taskId, workerId: submission.workerId },
        data: { status: TaskStatus.COMPLETED },
      });

      // Claim the task itself. Two workers can each have a pending submission
      // for one task, and only the first approval may close it and pay out, so
      // the status condition is the claim.
      const taskClaimed = await tx.task.updateMany({
        where: {
          id: submission.taskId,
          status: { notIn: [TaskStatus.COMPLETED, TaskStatus.CANCELLED, TaskStatus.DISPUTED] },
        },
        data: { status: TaskStatus.COMPLETED, completedAt: new Date() },
      });

      if (taskClaimed.count === 0) {
        const current = await tx.task.findUnique({
          where: { id: submission.taskId },
          select: { status: true },
        });

        // A dispute opened between the checks above and this claim is the most
        // likely reason, and it needs its own message.
        throw new Error(current?.status === TaskStatus.DISPUTED ? TASK_DISPUTED : 'This task is already closed');
      }

      // Money first, earnings second: a wallet credit is only allowed when the
      // client actually put the budget into escrow. Throwing here rolls the
      // whole transaction back, including the claims above.
      const funding = await tx.payment.findFirst({
        where: {
          taskId: submission.taskId,
          purpose: PaymentPurpose.TASK_FUNDING,
          status: PaymentStatus.SUCCEEDED,
        },
        select: { id: true, metadata: true },
      });

      if (!funding) {
        throw new Error(TASK_NOT_FUNDED);
      }

      // Mark the escrow as released so the same budget cannot back a second
      // payout (for example through a later dispute).
      await tx.payment.update({
        where: { id: funding.id },
        data: {
          metadata: {
            ...(funding.metadata as Record<string, unknown> | null),
            releasedAt: new Date().toISOString(),
            releasedTo: submission.workerId,
            submissionId: submission.id,
          },
        },
      });

      // Pay the worker: balance and ledger move together, or not at all.
      const wallet = await tx.wallet.upsert({
        where: { workerId: submission.workerId },
        update: {},
        create: { workerId: submission.workerId },
      });

      await tx.wallet.update({
        where: { id: wallet.id },
        data: { balance: { increment: payout } },
      });

      await tx.walletTransaction.create({
        data: {
          walletId: wallet.id,
          type: 'TASK_EARNING',
          amount: payout,
          referenceId: submission.id,
          referenceType: 'Submission',
          metadata: { taskId: submission.taskId, title: submission.task.title },
        },
      });

      // The task is finished, so other workers cannot be paid for it too.
      const otherPending = await tx.submission.findMany({
        where: {
          taskId: submission.taskId,
          status: SubmissionStatus.PENDING,
          id: { not: submissionId },
        },
        select: { id: true, workerId: true },
      });

      if (otherPending.length > 0) {
        await tx.submission.updateMany({
          where: { id: { in: otherPending.map((item) => item.id) } },
          data: {
            status: SubmissionStatus.REJECTED,
            reviewedAt: new Date(),
            reviewerId,
            feedback: 'Another submission for this task was accepted.',
          },
        });

        await tx.taskUnlock.updateMany({
          where: {
            taskId: submission.taskId,
            workerId: { in: otherPending.map((item) => item.workerId) },
          },
          data: { status: TaskStatus.REJECTED },
        });

        await tx.notification.createMany({
          data: otherPending.map((item) => ({
            recipientId: item.workerId,
            type: NotificationType.TASK_REJECTED,
            title: 'Task already completed',
            message: `Another submission for "${submission.task.title}" was accepted, so your submission was closed.`,
            relatedEntityType: 'Submission',
            relatedEntityId: item.id,
          })),
        });
      }

      await tx.notification.create({
        data: {
          recipientId: submission.workerId,
          type: NotificationType.TASK_APPROVED,
          title: 'Submission approved',
          message: `Your work on "${submission.task.title}" was approved and $${Number(payout.toString()).toFixed(2)} was added to your wallet.`,
          relatedEntityType: 'Task',
          relatedEntityId: submission.taskId,
        },
      });

      // Durable trail for money moving, independent of the admin-only ledger.
      await tx.auditLog.create({
        data: {
          actorId: reviewerId,
          action: 'SUBMISSION_APPROVED',
          entityType: 'Submission',
          entityId: submissionId,
          metadata: {
            taskId: submission.taskId,
            workerId: submission.workerId,
            payout: Number(payout.toString()),
            rating: rating ?? null,
          },
        },
      });
    }, INTERACTIVE_TRANSACTION_OPTIONS);
  } catch (error) {
    console.error('Task approval error:', error);
    if (
      error instanceof Error &&
      (error.message.startsWith('Only pending') ||
        error.message === 'This task is already closed' ||
        error.message === TASK_NOT_FUNDED ||
        error.message === TASK_DISPUTED)
    ) {
      throw error;
    }
    throw new Error('Could not approve this submission');
  }

  revalidatePath(`/client/tasks/${submission.taskId}/submissions`);
  revalidatePath('/client/tasks');
  revalidatePath('/worker/wallet');
  revalidatePath('/worker/submissions');
  revalidatePath('/dashboard');
}

// Task rejection action (for clients/reviewers)
export async function rejectTaskSubmission(
  prevState: unknown | undefined,
  formData: FormData
): Promise<void> {
  'use server';

  const user = await requireAuth();

  const submissionId = formData.get('submissionId') as string | null;
  const feedback = (formData.get('feedback') as string | null) || '';

  if (!submissionId) {
    throw new Error('Submission ID is required');
  }

  const submission = await prisma.submission.findUnique({
    where: { id: submissionId },
    include: { task: true },
  });

  if (!submission) {
    throw new Error('Submission not found');
  }

  const isTaskOwner = submission.task.clientId === user.id;
  const isAdmin = user.role === Role.ADMIN;

  if (!isTaskOwner && !isAdmin) {
    throw new Error('Unauthorized to reject this submission');
  }

  if (submission.status !== SubmissionStatus.PENDING) {
    throw new Error('Only pending submissions can be rejected');
  }

  if (submission.task.status === TaskStatus.DISPUTED) {
    throw new Error(TASK_DISPUTED_REJECTION);
  }

  try {
    await prisma.$transaction(async (tx) => {
      // A dispute opened after the check above must not let this rejection
      // through either, so the status is re-read inside the transaction.
      const currentTask = await tx.task.findUnique({
        where: { id: submission.taskId },
        select: { status: true },
      });

      if (currentTask?.status === TaskStatus.DISPUTED) {
        throw new Error(TASK_DISPUTED_REJECTION);
      }

      const claimed = await tx.submission.updateMany({
        where: { id: submissionId, status: SubmissionStatus.PENDING },
        data: {
          status: SubmissionStatus.REJECTED,
          reviewedAt: new Date(),
          reviewerId: user.id,
          feedback,
        },
      });

      if (claimed.count === 0) {
        throw new Error('Only pending submissions can be rejected');
      }

      // Let this worker try again on the same unlock.
      await tx.taskUnlock.updateMany({
        where: { taskId: submission.taskId, workerId: submission.workerId },
        data: { status: TaskStatus.UNLOCKED },
      });

      await tx.task.updateMany({
        where: { id: submission.taskId, status: TaskStatus.IN_PROGRESS },
        data: { status: TaskStatus.UNLOCKED },
      });

      await tx.notification.create({
        data: {
          recipientId: submission.workerId,
          type: NotificationType.TASK_REJECTED,
          title: 'Submission rejected',
          message: feedback
            ? `Your work on "${submission.task.title}" was rejected: ${feedback}`
            : `Your work on "${submission.task.title}" was rejected. You can submit again.`,
          relatedEntityType: 'Submission',
          relatedEntityId: submission.id,
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: 'SUBMISSION_REJECTED',
          entityType: 'Submission',
          entityId: submission.id,
          metadata: { taskId: submission.taskId, workerId: submission.workerId },
        },
      });
    }, INTERACTIVE_TRANSACTION_OPTIONS);
  } catch (error) {
    console.error('Task rejection error:', error);
    if (
      error instanceof Error &&
      (error.message.startsWith('Only pending') || error.message === TASK_DISPUTED_REJECTION)
    ) {
      throw error;
    }
    throw new Error('Could not reject this submission');
  }

  revalidatePath(`/client/tasks/${submission.taskId}/submissions`);
  revalidatePath('/client/tasks');
  revalidatePath('/worker/submissions');
  revalidatePath('/worker/tasks');
}

// Unlockable statuses are the ones a worker may pay to open
const UNLOCKABLE_STATUSES = [
  TaskStatus.PUBLISHED,
  TaskStatus.VIEWED,
  TaskStatus.UNLOCKED,
  TaskStatus.IN_PROGRESS,
];

// Get task for preview (visible to any signed-in user, no full description)
export async function getTaskPreview(taskId: string) {
  'use server';

  // Signed-in only; keep this outside the try so the redirect is not swallowed.
  const user = await requireAuth();

  try {
    const task = await prisma.task.findFirst({
      where: { id: taskId, status: { in: UNLOCKABLE_STATUSES } },
      select: {
        id: true,
        title: true,
        previewDescription: true,
        budget: true,
        currency: true,
        status: true,
        client: {
          select: {
            id: true,
            name: true,
          },
        },
        category: {
          select: {
            name: true,
          },
        },
        createdAt: true,
        _count: {
          select: {
            unlocks: true,
          },
        },
      },
    });

    if (!task) {
      return null;
    }

    // Record that this worker looked at the task. TaskView was defined but
    // never written, which left the view analytics empty. Best effort: a
    // failed tracking write must not hide the task.
    if (user.role === Role.WORKER) {
      await prisma.taskView
        .upsert({
          where: { taskId_workerId: { taskId: task.id, workerId: user.id } },
          update: { viewedAt: new Date() },
          create: { taskId: task.id, workerId: user.id },
        })
        .catch((error) => console.error('Task view tracking error:', error));
    }

    return task;
  } catch (error) {
    console.error('Get task preview error:', error);
    return null;
  }
}

// Get full task details for the current session user (requires unlock)
export async function getTaskDetails(taskId: string) {
  'use server';

  // Derive the worker from the session. Never trust a caller-supplied id.
  const user = await requireAuth();

  try {
    const taskUnlock = await prisma.taskUnlock.findFirst({
      where: {
        taskId,
        workerId: user.id,
      },
      include: {
        task: {
          include: {
            client: {
              select: {
                id: true,
                name: true,
              },
            },
            category: {
              select: {
                name: true,
              },
            },
          },
        },
      },
    });

    if (!taskUnlock) {
      return null; // Not authorized
    }

    const pendingSubmission = await prisma.submission.findFirst({
      where: { taskId, workerId: user.id, status: SubmissionStatus.PENDING },
      select: { id: true, submittedAt: true },
    });

    return {
      ...taskUnlock.task,
      unlockStatus: taskUnlock.status as TaskStatus,
      pendingSubmission,
    };
  } catch (error) {
    console.error('Get task details error:', error);
    return null;
  }
}
