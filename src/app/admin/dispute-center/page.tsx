import { redirect } from 'next/navigation';
import { requireRole } from '@/lib/middleware/auth';
import { prisma } from '@/lib/prisma';
import { formatMoney } from '@/lib/constants';
import { Role } from '@/types/prisma';
import { resolveDispute, startDisputeReview } from '@/actions/dispute';
import { AdminShell, AdminNotice, EmptyState } from '@/components/admin/AdminShell';
import { Card } from '@/components/layout';
import { Badge } from '@/components/layout';
import { Button } from '@/components/layout';

export const metadata = {
  title: 'Disputes - TaskFlow Admin',
  description: 'Arbitrate disputes raised on tasks and submissions',
};

export default async function DisputeCenterPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; done?: string }>;
}) {
  const admin = await requireRole([Role.ADMIN]);
  const { error, done } = await searchParams;

  const disputes = await prisma.dispute.findMany({
    include: {
      task: {
        select: {
          id: true,
          title: true,
          budget: true,
          fundedAt: true,
        },
      },
      submission: { select: { id: true, worker: { select: { name: true } } } },
      claimant: { select: { name: true, email: true, role: true } },
      respondent: { select: { name: true, email: true } },
    },
    orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
    take: 100,
  });

  const reviewAction = async (formData: FormData) => {
    'use server';

    try {
      await startDisputeReview(formData);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not update this dispute';
      redirect(`/admin/dispute-center?error=${encodeURIComponent(message)}`);
    }

    redirect('/admin/dispute-center?done=Dispute+is+under+review');
  };

  const resolveAction = async (formData: FormData) => {
    'use server';

    try {
      await resolveDispute(formData);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not resolve this dispute';
      redirect(`/admin/dispute-center?error=${encodeURIComponent(message)}`);
    }

    redirect('/admin/dispute-center?done=Dispute+resolved');
  };

  return (
    <AdminShell
      userName={admin.name}
      title="Disputes"
      description="Resolving a dispute either releases the escrowed budget to the worker or refunds the client. Tasks must be funded before either outcome is possible."
    >
      <AdminNotice error={error} done={done} />

      {disputes.length === 0 ? (
        <Card variant="outlined" padding="lg">
          <EmptyState
            icon="gavel"
            title="No disputes"
            hint="Disputes appear here when a worker or client files one against a task."
          />
        </Card>
      ) : (
        <div className="space-y-space-md">
          {disputes.map((dispute) => {
            const closed = dispute.status === 'RESOLVED' || dispute.status === 'CLOSED';

            return (
              <Card key={dispute.id} variant={closed ? 'outlined' : 'elevated'} padding="md">
                <div className="flex flex-wrap items-center gap-space-sm mb-space-xs">
                  <Badge
                    variant={dispute.status === 'OPEN' ? 'error' : dispute.status === 'IN_REVIEW' ? 'warning' : 'success'}
                    size="sm"
                  >
                    {dispute.status.replaceAll('_', ' ')}
                  </Badge>
                  <Badge variant="outline" size="sm">{dispute.createdAt.toLocaleDateString()}</Badge>
                  <Badge variant={dispute.task.fundedAt ? 'secondary' : 'neutral'} size="sm">
                    {dispute.task.fundedAt ? `Escrow ${formatMoney(dispute.task.budget)}` : 'Not funded'}
                  </Badge>
                </div>

                <p className="font-label-md text-label-md text-on-surface font-bold">{dispute.task.title}</p>
                <p className="font-body-sm text-body-sm text-on-surface-variant">
                  Claimant: {dispute.claimant.name} ({dispute.claimant.email})
                  {dispute.respondent ? ` · Respondent: ${dispute.respondent.name}` : ''}
                </p>
                <p className="font-body-sm text-body-sm text-on-surface-variant mt-1 whitespace-pre-wrap">{dispute.reason}</p>

                {dispute.resolution && (
                  <p className="font-body-xs text-body-xs text-secondary mt-1">Resolution: {dispute.resolution}</p>
                )}

                {!closed && (
                  <div className="mt-space-md space-y-space-sm border-t border-outline-variant/50 pt-space-md">
                    {dispute.status === 'OPEN' && (
                      <form action={reviewAction} className="flex justify-end">
                        <input type="hidden" name="disputeId" value={dispute.id} />
                        <Button type="submit" size="sm" variant="outlined">
                          Take under review
                        </Button>
                      </form>
                    )}

                    <form action={resolveAction} className="space-y-space-sm">
                      <input type="hidden" name="disputeId" value={dispute.id} />

                      <div className="flex flex-wrap items-end gap-space-sm">
                        <div>
                          <label
                            htmlFor={`outcome-${dispute.id}`}
                            className="block font-label-sm text-label-sm text-on-surface font-medium mb-1"
                          >
                            Outcome
                          </label>
                          <select
                            id={`outcome-${dispute.id}`}
                            name="outcome"
                            required
                            defaultValue=""
                            className="h-10 rounded-lg border border-outline-variant bg-surface-container-lowest px-3 font-body-sm text-body-sm text-on-surface"
                          >
                            <option value="" disabled>Choose an outcome</option>
                            <option value="PAY_WORKER">Release escrow to the worker</option>
                            <option value="REFUND_CLIENT">Refund the client</option>
                          </select>
                        </div>
                      </div>

                      <div>
                        <label
                          htmlFor={`resolution-${dispute.id}`}
                          className="block font-label-sm text-label-sm text-on-surface font-medium mb-1"
                        >
                          Resolution note
                        </label>
                        <textarea
                          id={`resolution-${dispute.id}`}
                          name="resolution"
                          rows={2}
                          required
                          placeholder="What was decided and why. Both parties see this."
                          className="w-full rounded-lg border border-outline-variant bg-surface-container-lowest px-3 py-2 font-body-sm text-body-sm text-on-surface"
                        />
                      </div>

                      <div className="flex justify-end">
                        <Button type="submit" size="sm" variant="secondary">
                          Resolve dispute
                        </Button>
                      </div>
                    </form>
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}
    </AdminShell>
  );
}
