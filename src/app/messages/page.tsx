import Link from 'next/link';
import { requireAuth } from '@/lib/middleware/auth';
import { prisma } from '@/lib/prisma';
import { startConversation } from '@/actions/messages';
import { PageShell, HeaderUser } from '@/components/layout';
import { Card } from '@/components/layout';
import { Button } from '@/components/layout';
import { Badge } from '@/components/layout';
import { Input } from '@/components/layout';

export const metadata = {
  title: 'Messages - TaskFlow',
  description: 'Conversations with clients and workers',
};

export default async function MessagesPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const user = await requireAuth();
  const { error } = await searchParams;

  const [conversations, unreadNotifications] = await Promise.all([
    prisma.conversation.findMany({
      where: { participants: { some: { id: user.id } } },
      include: {
        participants: { select: { id: true, name: true, email: true } },
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { content: true, createdAt: true, senderId: true },
        },
      },
      orderBy: { updatedAt: 'desc' },
      take: 50,
    }),
    prisma.notification.count({ where: { recipientId: user.id, read: false } }),
  ]);

  return (
    <PageShell
      header={
        <>
          <Link href="/" className="flex items-center gap-space-sm" data-path="find-tasks">
            <img alt="TaskFlow Logo" className="h-8 w-auto object-contain" src="/taskflow-logo.svg" />
            <span className="font-headline-sm text-headline-sm text-on-surface tracking-tight font-bold">TaskFlow</span>
          </Link>
          <HeaderUser name={user.name} notifications={unreadNotifications} />
        </>
      }
      title="Messages"
      description="Talk directly with clients and workers about a task."
    >
      {error && (
        <p className="mb-space-md font-body-sm text-body-sm text-error" role="alert">{error}</p>
      )}

      <div className="grid gap-gutter lg:grid-cols-3">
        <div className="lg:col-span-2 space-y-space-md">
          {conversations.length === 0 ? (
            <Card variant="outlined" padding="lg" className="text-center">
              <span className="material-symbols-outlined text-[48px] text-on-surface-variant/30">forum</span>
              <p className="font-body-md text-body-md text-on-surface-variant mt-space-sm">No conversations yet</p>
              <p className="font-body-sm text-body-sm text-on-surface-variant/60 mt-1">
                Start one with the email address on the other person&apos;s account.
              </p>
            </Card>
          ) : (
            conversations.map((conversation) => {
              const other = conversation.participants.find((participant) => participant.id !== user.id);
              const last = conversation.messages[0];

              return (
                <Link key={conversation.id} href={`/messages/${conversation.id}`} className="block">
                  <Card variant="elevated" padding="md" hover>
                    <div className="flex items-start justify-between gap-space-md">
                      <div className="min-w-0">
                        <p className="font-label-md text-label-md text-on-surface font-bold truncate">
                          {other?.name ?? 'Conversation'}
                        </p>
                        <p className="font-body-xs text-body-xs text-on-surface-variant">{other?.email}</p>
                        <p className="font-body-sm text-body-sm text-on-surface-variant mt-space-xs line-clamp-1">
                          {last
                            ? `${last.senderId === user.id ? 'You: ' : ''}${last.content}`
                            : 'No messages yet'}
                        </p>
                      </div>
                      <div className="text-right flex-shrink-0">
                        {last && (
                          <p className="font-body-xs text-body-xs text-on-surface-variant">
                            {last.createdAt.toLocaleDateString()}
                          </p>
                        )}
                        {conversation.participants.length > 2 && (
                          <Badge variant="outline" size="sm" className="mt-space-xs">
                            Group
                          </Badge>
                        )}
                      </div>
                    </div>
                  </Card>
                </Link>
              );
            })
          )}
        </div>

        <Card variant="elevated" padding="lg" className="h-fit">
          <h2 className="font-headline-sm text-headline-sm text-on-surface font-bold mb-space-sm">New conversation</h2>
          <form action={startConversation} className="space-y-space-md">
            <Input
              label="Their email address"
              name="email"
              type="email"
              required
              placeholder="teammate@example.com"
              leftIcon={<span className="material-symbols-outlined text-[20px]">alternate_email</span>}
            />
            <Button type="submit" fullWidth leftIcon={<span className="material-symbols-outlined text-[18px]">send</span>}>
              Start chatting
            </Button>
          </form>
        </Card>
      </div>
    </PageShell>
  );
}
