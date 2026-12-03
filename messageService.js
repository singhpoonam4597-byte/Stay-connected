/**
 * Authoritative message creation + idempotency for Connect.
 * All HTTP and Socket send paths should go through createAndBroadcastMessage.
 */
import { notifyNewMessage } from './notifications.js';
import { canUserPerformAction } from './permissionService.js';

const MESSAGE_INCLUDE = {
  sender: {
    select: {
      id: true,
      username: true,
      displayName: true,
      avatar: true,
      avatarColor: true,
    },
  },
  replyTo: {
    select: {
      id: true,
      content: true,
      isDeleted: true,
      sender: { select: { displayName: true } },
    },
  },
  reactions: true,
  attachments: true,
};

export function serializeMessage(m) {
  if (!m || typeof m !== 'object') return m;
  const out = { ...m };
  if (Array.isArray(out.attachments)) {
    out.attachments = out.attachments.map((a) => ({
      ...a,
      fileSize: typeof a.fileSize === 'bigint' ? Number(a.fileSize) : a.fileSize,
    }));
  }
  return out;
}

function normalizeClientMessageId(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s || s.length > 64) return null;
  if (!/^[A-Za-z0-9._:-]+$/.test(s)) return null;
  return s;
}

/**
 * Create a message with optional clientMessageId idempotency.
 * Returns { message, duplicate, conversationId, groupId, peerIds }.
 *
 * Idempotency notes:
 * - DB unique is (senderId, clientMessageId) — sender-wide.
 * - Application ALWAYS validates that an existing row targets the same
 *   conversationId or groupId before treating the request as a duplicate.
 * - Cross-destination reuse returns 409 CLIENT_MESSAGE_ID_REUSED.
 * - Duplicate short-circuit and race recovery never broadcast or notify.
 * - Broadcast/notify run only after a successful transaction commit on a new row.
 */
export async function createAndBroadcastMessage(prisma, io, opts) {
  const {
    userId,
    conversationId = null,
    groupId = null,
    content = '',
    replyToId = null,
    attachmentIds = [],
    clientMessageId: rawClientId = null,
    kind = 'text',
    expiresAt = null,
  } = opts || {};

  if (!userId) {
    const err = new Error('Unauthorized');
    err.code = 'UNAUTHORIZED';
    err.status = 401;
    throw err;
  }
  if (!conversationId && !groupId) {
    const err = new Error('Conversation or group required');
    err.code = 'MISSING_TARGET';
    err.status = 400;
    throw err;
  }
  if (conversationId && groupId) {
    const err = new Error('Provide either conversationId or groupId, not both');
    err.code = 'AMBIGUOUS_TARGET';
    err.status = 400;
    throw err;
  }

  const clientMessageId = normalizeClientMessageId(rawClientId);
  const hasText = content && String(content).trim().length > 0;
  const hasAttachments = Array.isArray(attachmentIds) && attachmentIds.length > 0;
  if (!hasText && !hasAttachments) {
    const err = new Error('Message content or attachment is required');
    err.code = 'EMPTY_CONTENT';
    err.status = 400;
    throw err;
  }
  if (hasText && String(content).length > 5000) {
    const err = new Error('Message is too long (max 5000 characters)');
    err.code = 'CONTENT_TOO_LONG';
    err.status = 400;
    throw err;
  }

  let conversation = null;
  let group = null;
  let peerIds = [];
  let otherId = null;

  if (conversationId) {
    conversation = await prisma.conversation.findUnique({ where: { id: conversationId } });
    if (!conversation) {
      const err = new Error('Conversation not found');
      err.code = 'NOT_FOUND';
      err.status = 404;
      throw err;
    }
    if (conversation.user1Id !== userId && conversation.user2Id !== userId) {
      const err = new Error('You do not have access to this conversation');
      err.code = 'NO_ACCESS';
      err.status = 403;
      throw err;
    }
    otherId = conversation.user1Id === userId ? conversation.user2Id : conversation.user1Id;
    peerIds = [conversation.user1Id, conversation.user2Id].filter(Boolean);

    const blocked = await prisma.blockedUser.findFirst({
      where: {
        OR: [
          { blockerId: userId, blockedId: otherId },
          { blockerId: otherId, blockedId: userId },
        ],
      },
    });
    if (blocked) {
      const err = new Error('You cannot message this user');
      err.code = 'USER_BLOCKED';
      err.status = 403;
      throw err;
    }
    if (!(await canUserPerformAction(prisma, { actorId: userId, ownerId: otherId, action: 'messages' }))) {
      const err = new Error('This user requires an accepted message request or connection before direct messaging');
      err.code = 'MESSAGE_REQUEST_REQUIRED';
      err.status = 403;
      throw err;
    }
  } else {
    group = await prisma.group.findUnique({
      where: { id: groupId },
      include: { members: true },
    });
    if (!group) {
      const err = new Error('Group not found');
      err.code = 'NOT_FOUND';
      err.status = 404;
      throw err;
    }
    if (!(group.members || []).some((m) => m.userId === userId)) {
      const err = new Error('You are not a member of this group');
      err.code = 'NOT_MEMBER';
      err.status = 403;
      throw err;
    }
    peerIds = (group.members || []).map((m) => m.userId).filter(Boolean);
  }

  // Authorization is verified before returning an idempotent duplicate.
  if (clientMessageId) {
    const existing = await prisma.message.findFirst({
      where: { senderId: userId, clientMessageId },
      include: MESSAGE_INCLUDE,
    });
    if (existing) {
      const sameTarget =
        (conversationId && existing.conversationId === conversationId) ||
        (groupId && existing.groupId === groupId);
      if (sameTarget) {
        return {
          message: serializeMessage(existing),
          duplicate: true,
          conversationId: existing.conversationId || null,
          groupId: existing.groupId || null,
          peerIds: [],
        };
      }
      const err = new Error('clientMessageId already used for another conversation');
      err.code = 'CLIENT_MESSAGE_ID_REUSED';
      err.status = 409;
      throw err;
    }
  }

  if (replyToId) {
    const replyMessage = await prisma.message.findUnique({ where: { id: replyToId } });
    const ok =
      replyMessage &&
      !replyMessage.isDeleted &&
      ((conversationId && replyMessage.conversationId === conversationId) ||
        (groupId && replyMessage.groupId === groupId));
    if (!ok) {
      const err = new Error('Reply message not found in this conversation');
      err.code = 'REPLY_NOT_FOUND';
      err.status = 404;
      throw err;
    }
  }

  const trimmed = hasText ? String(content).trim() : hasAttachments ? 'Photo' : '';
  const resolvedKind = kind || (hasAttachments ? 'file' : 'text');

  let message;
  try {
    message = await prisma.$transaction(async (tx) => {
      if (hasAttachments) {
        const attachments = await tx.attachment.findMany({
          where: { id: { in: attachmentIds }, uploadedBy: userId, messageId: null },
        });
        if (attachments.length !== attachmentIds.length) {
          const error = new Error('One or more attachments are unavailable');
          error.code = 'ATTACHMENT_UNAVAILABLE';
          error.status = 400;
          throw error;
        }
      }

      const created = await tx.message.create({
        data: {
          content: trimmed,
          kind: resolvedKind,
          senderId: userId,
          conversationId: conversationId || null,
          groupId: groupId || null,
          replyToId: replyToId || null,
          clientMessageId: clientMessageId || null,
          expiresAt: expiresAt || null,
        },
        include: MESSAGE_INCLUDE,
      });

      if (hasAttachments) {
        await tx.attachment.updateMany({
          where: { id: { in: attachmentIds }, uploadedBy: userId, messageId: null },
          data: { messageId: created.id },
        });
        const full = await tx.message.findUnique({
          where: { id: created.id },
          include: MESSAGE_INCLUDE,
        });
        if (full) Object.assign(created, full);
      }

      if (conversationId) {
        await tx.conversation.update({
          where: { id: conversationId },
          data: {
            lastMessage: trimmed.substring(0, 100),
            lastMessageAt: new Date(),
            lastMessageBy: userId,
          },
        });
      } else if (groupId) {
        try {
          await tx.group.update({
            where: { id: groupId },
            data: {
              updatedAt: new Date(),
              lastMessage: trimmed.substring(0, 100),
              lastMessageAt: new Date(),
            },
          });
        } catch {
          await tx.group.update({
            where: { id: groupId },
            data: { updatedAt: new Date() },
          });
        }
      }

      return created;
    });
  } catch (e) {
    // Concurrent insert of the same clientMessageId. Only treat as
    // idempotent success when the existing row targets the same chat;
    // otherwise it is a cross-destination conflict. No broadcast/notify.
    if (clientMessageId && (e?.code === 'P2002' || String(e?.message || '').includes('Unique'))) {
      const existing = await prisma.message.findFirst({
        where: { senderId: userId, clientMessageId },
        include: MESSAGE_INCLUDE,
      });
      if (existing) {
        const sameTarget =
          (conversationId && existing.conversationId === conversationId) ||
          (groupId && existing.groupId === groupId);
        if (sameTarget) {
          return {
            message: serializeMessage(existing),
            duplicate: true,
            conversationId: existing.conversationId || null,
            groupId: existing.groupId || null,
            peerIds: [],
          };
        }
        const conflict = new Error('clientMessageId already used for another conversation');
        conflict.code = 'CLIENT_MESSAGE_ID_REUSED';
        conflict.status = 409;
        throw conflict;
      }
    }
    if (e?.status) throw e;
    throw e;
  }

  // Broadcast + notify only after successful commit of a NEW message
  const safe = serializeMessage(message);
  const payload = conversationId
    ? { message: safe, conversationId }
    : { message: safe, groupId };

  try {
    if (io) {
      const room = conversationId ? `conversation:${conversationId}` : `group:${groupId}`;
      io.to(room).emit('message:new', payload);
      for (const uid of peerIds) {
        if (uid) io.to(`user:${uid}`).emit('message:new', payload);
      }
    }
  } catch (broadcastErr) {
    console.error('Socket broadcast failed:', broadcastErr?.message || broadcastErr);
  }

  try {
    const sName = safe.sender?.displayName || safe.sender?.username || 'Someone';
    if (conversationId && otherId) {
      notifyNewMessage(prisma, io, {
        recipientId: otherId,
        senderId: userId,
        senderName: sName,
        content: safe.content,
        conversationId,
      }).catch(() => {});
    } else if (groupId) {
      for (const mid of peerIds) {
        if (mid && mid !== userId) {
          notifyNewMessage(prisma, io, {
            recipientId: mid,
            senderId: userId,
            senderName: sName,
            content: safe.content,
            groupId,
          }).catch(() => {});
        }
      }
    }
  } catch (_) {}

  return {
    message: safe,
    duplicate: false,
    conversationId: conversationId || null,
    groupId: groupId || null,
    peerIds,
  };
}
