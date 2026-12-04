import { requireRole } from '@/lib/middleware/auth';
import { prisma } from '@/lib/prisma';
import { formatMoney, UNLOCK_FEE } from '@/lib/constants';
import { Role, TaskStatus } from '@/types/prisma';
import { PageShell, HeaderUser } from '@/components/layout';
import { Card } from '@/components/layout';
import { Badge } from '@/components/layout';
import { LinkButton } from '@/components/layout/LinkButton';
import Link from 'next/link';

export const metadata = {
  title: 'Available Tasks - TaskFlow',
  description: 'Browse and complete micro-tasks',
};

const PAGE_SIZE = 9;

export default async function WorkerTasksPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; category?: string; page?: string }>;
}) {
  const user = await requireRole([Role.WORKER]);
  const { q, category, page } = await searchParams;

  const search = (q ?? '').trim().slice(0, 100);
  const categoryId = (category ?? '').trim();
  const requestedPage = Number.parseInt(page ?? '1', 10);
  const currentPage = Number.isFinite(requestedPage) && requestedPage > 0 ? requestedPage : 1;

  // Browse used to load every published task in one query. It is now filtered,
  // searched and paged at the database, so the page stays bounded as the
  // marketplace grows.
  const where = {
    status: { in: [TaskStatus.PUBLISHED, TaskStatus.VIEWED] },
    ...(categoryId ? { categoryId } : {}),
    ...(search
      ? {
          OR: [
            { title: { contains: search, mode: 'insensitive' as const } },
            { previewDescription: { contains: search, mode: 'insensitive' as const } },
          ],
        }
      : {}),
  };

  const [available, availableCount, categories, unlocked, wallet, unread] = await Promise.all([
    prisma.task.findMany({
      where,
      include: {
        category: { select: { name: true } },
        client: { select: { name: true } },
        _count: { select: { unlocks: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip: (currentPage - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
    }),
    prisma.task.count({ where }),
    prisma.taskCategory.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true } }),
    prisma.taskUnlock.findMany({
      where: {
        workerId: user.id,
        status: { in: [TaskStatus.UNLOCKED, TaskStatus.IN_PROGRESS] },
      },
      include: {
        task: {
          include: { category: { select: { name: true } } },
        },
      },
      orderBy: { unlockedAt: 'desc' },
    }),
    prisma.wallet.findUnique({ where: { workerId: user.id } }),
    prisma.notification.count({ where: { recipientId: user.id, read: false } }),
  ]);

  const balance = wallet ? formatMoney(wallet.balance) : undefined;
  const totalPages = Math.max(1, Math.ceil(availableCount / PAGE_SIZE));
  const firstOnPage = availableCount === 0 ? 0 : (currentPage - 1) * PAGE_SIZE + 1;
  const lastOnPage = Math.min(currentPage * PAGE_SIZE, availableCount);

  const pageHref = (target: number) => {
    const params = new URLSearchParams();
    if (search) params.set('q', search);
    if (categoryId) params.set('category', categoryId);
    if (target > 1) params.set('page', String(target));
    const query = params.toString();
    return query ? `/worker/tasks?${query}` : '/worker/tasks';
  };

  return (
    <PageShell
      header={
        <>
          <Link href="/" className="flex items-center gap-space-sm" data-path="find-tasks">
            <img alt="TaskFlow Logo" className="h-8 w-auto object-contain" src="/taskflow-logo.svg" />
            <span className="font-headline-sm text-headline-sm text-on-surface tracking-tight font-bold">TaskFlow</span>
          </Link>
          <HeaderUser name={user.name} balance={balance} notifications={unread} />
        </>
      }
      title="Available Tasks"
      description="Browse tasks available for completion"
    >
      {unlocked.length > 0 && (
        <section className="mb-space-xl">
          <h2 className="font-headline-sm text-headline-sm text-on-surface font-bold mb-space-md">
            Your unlocked tasks
          </h2>
          <div className="grid gap-gutter sm:grid-cols-2 lg:grid-cols-3">
            {unlocked.map((unlock) => (
              <Card key={unlock.id} variant="filled" padding="md">
                <div className="flex flex-wrap items-center gap-space-sm mb-space-xs">
                  <Badge variant="primary" size="sm">{unlock.task.category.name}</Badge>
                  <Badge variant="outline" size="sm">{unlock.status.replaceAll('_', ' ')}</Badge>
                </div>
                <h3 className="font-headline-sm text-headline-sm text-on-surface font-bold mb-space-xs">
                  {unlock.task.title}
                </h3>
                <p className="font-body-sm text-body-sm text-on-surface-variant line-clamp-2 mb-space-md">
                  {unlock.task.previewDescription}
                </p>
                <div className="flex items-center justify-between gap-space-sm">
                  <span className="font-currency-stat text-currency-stat text-on-surface font-extrabold">
                    {formatMoney(unlock.task.budget)}
                  </span>
                  <LinkButton href={`/worker/tasks/${unlock.taskId}`} size="sm">
                    Open task
                  </LinkButton>
                </div>
              </Card>
            ))}
          </div>
        </section>
      )}

      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-space-md mb-space-md">
        <h2 className="font-headline-sm text-headline-sm text-on-surface font-bold">Open tasks</h2>

        <form method="get" className="flex flex-wrap items-center gap-space-sm">
          <label htmlFor="q" className="sr-only">Search tasks</label>
          <input
            id="q"
            name="q"
            type="search"
            defaultValue={search}
            placeholder="Search tasks"
            className="h-10 rounded-lg border border-outline-variant bg-surface-container-lowest px-3 font-body-sm text-body-sm text-on-surface"
          />
          <label htmlFor="category" className="sr-only">Category</label>
          <select
            id="category"
            name="category"
            defaultValue={categoryId}
            className="h-10 rounded-lg border border-outline-variant bg-surface-container-lowest px-3 font-body-sm text-body-sm text-on-surface"
          >
            <option value="">All categories</option>
            {categories.map((option) => (
              <option key={option.id} value={option.id}>{option.name}</option>
            ))}
          </select>
          <button
            type="submit"
            className="h-10 rounded-lg bg-primary px-space-md font-label-md text-label-md font-bold text-on-primary"
          >
            Filter
          </button>
          {(search || categoryId) && (
            <Link href="/worker/tasks" className="font-body-sm text-body-sm text-on-surface-variant hover:text-on-surface">
              Clear
            </Link>
          )}
        </form>
      </div>

      {available.length === 0 ? (
        <Card variant="outlined" padding="lg" className="text-center flex flex-col items-center justify-center min-h-[240px]">
          <span className="material-symbols-outlined text-[48px] text-on-surface-variant/30">task_alt</span>
          <p className="font-body-md text-body-md text-on-surface-variant mt-space-sm">
            {search || categoryId ? 'No tasks match those filters' : 'No tasks available right now'}
          </p>
          <p className="font-body-sm text-body-sm text-on-surface-variant/60 mt-1">
            {search || categoryId ? 'Try a different search or category.' : 'Check back later for new opportunities'}
          </p>
        </Card>
      ) : (
        <div className="grid gap-gutter sm:grid-cols-2 lg:grid-cols-3">
          {available.map((task) => (
            <Card key={task.id} variant="elevated" padding="md" hover>
              <div className="flex flex-wrap items-center gap-space-sm mb-space-xs">
                <Badge variant="primary" size="sm">{task.category.name}</Badge>
                <Badge variant="outline" size="sm">Posted {task.createdAt.toLocaleDateString()}</Badge>
              </div>
              <h3 className="font-headline-sm text-headline-sm text-on-surface font-bold mb-space-xs">{task.title}</h3>
              <p className="font-body-sm text-body-sm text-on-surface-variant line-clamp-2 mb-space-md">
                {task.previewDescription}
              </p>
              <div className="flex flex-wrap items-center justify-between gap-space-sm mb-space-md">
                <div className="flex items-center gap-space-md text-on-surface-variant">
                  <div className="flex items-center gap-1">
                    <span className="material-symbols-outlined text-[16px]">person</span>
                    <span className="font-label-sm text-label-sm">{task.client.name}</span>
                  </div>
                  <div className="flex items-center gap-1">
                    <span className="material-symbols-outlined text-[16px]">group</span>
                    <span className="font-label-sm text-label-sm">{task._count.unlocks} Unlocked</span>
                  </div>
                </div>
                <div className="text-right">
                  <p className="font-currency-stat text-currency-stat text-on-surface font-extrabold leading-none">
                    {formatMoney(task.budget)}
                  </p>
                  <p className="font-body-xs text-body-xs text-on-surface-variant">Task budget</p>
                </div>
              </div>
              <LinkButton
                href={`/worker/tasks/${task.id}/lock`}
                fullWidth
                variant="tertiary"
                leftIcon={<span className="material-symbols-outlined text-[15px]">lock</span>}
              >
                Unlock Task ({formatMoney(UNLOCK_FEE)})
              </LinkButton>
            </Card>
          ))}
        </div>
      )}

      {availableCount > 0 && (
        <div className="mt-space-lg flex flex-wrap items-center justify-between gap-space-md">
          <p className="font-body-sm text-body-sm text-on-surface-variant">
            Showing {firstOnPage}–{lastOnPage} of {availableCount}
          </p>
          {totalPages > 1 && (
            <div className="flex items-center gap-space-sm">
              {currentPage > 1 && (
                <LinkButton href={pageHref(currentPage - 1)} size="sm" variant="outlined">
                  Previous
                </LinkButton>
              )}
              <span className="font-body-sm text-body-sm text-on-surface-variant">
                Page {currentPage} of {totalPages}
              </span>
              {currentPage < totalPages && (
                <LinkButton href={pageHref(currentPage + 1)} size="sm" variant="outlined">
                  Next
                </LinkButton>
              )}
            </div>
          )}
        </div>
      )}
    </PageShell>
  );
}
