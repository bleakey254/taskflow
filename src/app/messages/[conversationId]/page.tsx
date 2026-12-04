import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { requireAuth } from '@/lib/middleware/auth';
import { prisma } from '@/lib/prisma';
import { sendMessage } from '@/actions/messages';
import { PageShell, HeaderUser } from '@/components/layout';
import { Card } from '@/components/layout';
import { Button } from '@/components/layout';
import { Textarea } from '@/components/layout';

export const metadata = {
  title: 'Conversation - TaskFlow',
  description: 'Read and reply to a conversation',
};

export default async function ConversationPage({
  params,
  searchParams,
}: {
  params: Promise<{ conversationId: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const user = await requireAuth();
  const { conversationId } = await params;
  const { error } = await searchParams;

  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, participants: { some: { id: user.id } } },
    include: {
      participants: { select: { id: true, name: true, email: true } },
      messages: {
        orderBy: { createdAt: 'asc' },
        take: 200,
        include: {
          sender: { select: { id: true, name: true } },
          reads: { select: { userId: true } },
        },
      },
    },
  });

  if (!conversation) {
    notFound();
  }

  // Mark the other person's messages as read. This is a write during render of
  // a dynamic page, which is allowed; it deliberately avoids revalidatePath.
  const unreadIds = conversation.messages
    .filter((message) => message.senderId !== user.id && !message.reads.some((read) => read.userId === user.id))
    .map((message) => message.id);

  if (unreadIds.length > 0) {
    await prisma.messageRead
      .createMany({
        data: unreadIds.map((messageId) => ({ messageId, userId: user.id })),
        skipDuplicates: true,
      })
      .catch((readError) => console.error('Message read tracking error:', readError));
  }

  const other = conversation.participants.find((participant) => participant.id !== user.id);

  const sendAction = async (formData: FormData) => {
    'use server';

    try {
      await sendMessage(formData);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not send that message';
      redirect(`/messages/${conversationId}?error=${encodeURIComponent(message)}`);
    }
  };

  return (
    <PageShell
      header={
        <>
          <Link href="/" className="flex items-center gap-space-sm" data-path="find-tasks">
            <img alt="TaskFlow Logo" className="h-8 w-auto object-contain" src="/taskflow-logo.svg" />
            <span className="font-headline-sm text-headline-sm text-on-surface tracking-tight font-bold">TaskFlow</span>
          </Link>
          <HeaderUser name={user.name} />
        </>
      }
      title={other?.name ?? 'Conversation'}
      description={other?.email}
    >
      <div className="max-w-2xl">
        <Card variant="elevated" padding="lg">
          <div className="space-y-space-md">
            {conversation.messages.length === 0 ? (
              <p className="font-body-sm text-body-sm text-on-surface-variant text-center py-space-lg">
                No messages yet. Say hello.
              </p>
            ) : (
              conversation.messages.map((message) => {
                const mine = message.senderId === user.id;

                return (
                  <div key={message.id} className={`flex ${mine ? 'justify-end' : 'justify-start'}`}>
                    <div
                      className={`max-w-[80%] rounded-lg px-space-md py-space-sm ${
                        mine ? 'bg-primary text-on-primary' : 'bg-surface-container-high text-on-surface'
                      }`}
                    >
                      {!mine && (
                        <p className="font-label-sm text-label-sm font-bold mb-0.5">{message.sender.name}</p>
                      )}
                      <p className="font-body-sm text-body-sm whitespace-pre-wrap">{message.content}</p>
                      <p className={`font-body-xs text-body-xs mt-1 ${mine ? 'text-on-primary/70' : 'text-on-surface-variant'}`}>
                        {message.createdAt.toLocaleString()}
                      </p>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </Card>

        <Card variant="elevated" padding="lg" className="mt-space-lg">
          {error && (
            <p className="mb-space-md font-body-sm text-body-sm text-error" role="alert">{error}</p>
          )}
          <form action={sendAction} className="space-y-space-md">
            <input type="hidden" name="conversationId" value={conversation.id} />
            <Textarea
              label="Message"
              name="content"
              required
              rows={4}
              placeholder="Write a reply..."
            />
            <div className="flex items-center justify-between gap-space-md">
              <Link href="/messages" className="font-body-sm text-body-sm text-on-surface-variant hover:text-on-surface">
                All conversations
              </Link>
              <Button type="submit" leftIcon={<span className="material-symbols-outlined text-[18px]">send</span>}>
                Send
              </Button>
            </div>
          </form>
        </Card>
      </div>
    </PageShell>
  );
}
