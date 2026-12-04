'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { requireAuth } from '@/lib/middleware/auth';
import { prisma } from '@/lib/prisma';
import { normalizeEmail } from '@/lib/auth';
import { NotificationType } from '@/types/prisma';

const MAX_MESSAGE_LENGTH = 4000;

// Find or create the one-to-one conversation between the signed-in user and the
// person they named by email, then open it.
export async function startConversation(formData: FormData): Promise<void> {
  'use server';

  const user = await requireAuth();
  const rawEmail = (formData.get('email') as string | null)?.trim();

  if (!rawEmail) {
    redirect('/messages?error=Enter+the+email+of+the+person+you+want+to+message');
  }

  const email = normalizeEmail(rawEmail);

  const other = await prisma.user.findUnique({
    where: { email },
    select: { id: true, name: true },
  });

  if (!other) {
    redirect('/messages?error=No+account+uses+that+email+address');
  }

  if (other.id === user.id) {
    redirect('/messages?error=You+cannot+message+yourself');
  }

  const existing = await prisma.conversation.findFirst({
    where: {
      AND: [
        { participants: { some: { id: user.id } } },
        { participants: { some: { id: other.id } } },
      ],
    },
    select: { id: true },
  });

  const conversation =
    existing ??
    (await prisma.conversation.create({
      data: { participants: { connect: [{ id: user.id }, { id: other.id }] } },
      select: { id: true },
    }));

  redirect(`/messages/${conversation.id}`);
}

// Post a message to a conversation the signed-in user belongs to.
export async function sendMessage(formData: FormData): Promise<void> {
  'use server';

  const user = await requireAuth();

  const conversationId = formData.get('conversationId') as string | null;
  const content = (formData.get('content') as string | null)?.trim();

  if (!conversationId || !content) {
    throw new Error('A conversation and a message are required');
  }

  if (content.length > MAX_MESSAGE_LENGTH) {
    throw new Error(`Keep messages under ${MAX_MESSAGE_LENGTH} characters`);
  }

  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, participants: { some: { id: user.id } } },
    select: { id: true, participants: { select: { id: true, name: true } } },
  });

  if (!conversation) {
    throw new Error('Conversation not found');
  }

  await prisma.$transaction([
    prisma.message.create({
      data: { conversationId: conversation.id, senderId: user.id, content },
    }),
    prisma.conversation.update({
      where: { id: conversation.id },
      data: { updatedAt: new Date() },
    }),
    prisma.notification.createMany({
      data: conversation.participants
        .filter((participant) => participant.id !== user.id)
        .map((participant) => ({
          recipientId: participant.id,
          type: NotificationType.NEW_MESSAGE,
          title: 'New message',
          message: `${user.name}: ${content.length > 80 ? `${content.slice(0, 77)}...` : content}`,
          relatedEntityType: 'Conversation',
          relatedEntityId: conversation.id,
        })),
    }),
  ]);

  revalidatePath(`/messages/${conversation.id}`);
  revalidatePath('/messages');
}

// Record that this user has read the other person's messages in a thread.
export async function markConversationRead(conversationId: string): Promise<number> {
  'use server';

  const user = await requireAuth();

  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, participants: { some: { id: user.id } } },
    select: { id: true },
  });

  if (!conversation) {
    return 0;
  }

  const unread = await prisma.message.findMany({
    where: {
      conversationId,
      senderId: { not: user.id },
      reads: { none: { userId: user.id } },
    },
    select: { id: true },
  });

  if (unread.length === 0) {
    return 0;
  }

  await prisma.messageRead.createMany({
    data: unread.map((message) => ({ messageId: message.id, userId: user.id })),
    skipDuplicates: true,
  });

  revalidatePath('/messages');
  revalidatePath(`/messages/${conversationId}`);

  return unread.length;
}
