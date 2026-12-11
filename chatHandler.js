import { rateLimit } from './scale.js';
import { createAndBroadcastMessage } from './messageService.js';
import { authorizeMessageAccess } from './permissionService.js';

export const initChatHandler = (io, prismaClient) => {
  io.on('connection', (socket) => {
    const userId = socket.userId;
    if (userId) {
      socket.join(`user:${userId}`);
    }

    socket.on('join:conversation', async (conversationId) => {
      try {
        const conversation = await prismaClient.conversation.findUnique({
          where: { id: conversationId },
        });

        if (!conversation) {
          socket.emit('error', { message: 'Conversation not found' });
          return;
        }

        if (conversation.user1Id !== userId && conversation.user2Id !== userId) {
          socket.emit('error', { message: 'No access to this conversation' });
          return;
        }

        const otherUserId = conversation.user1Id === userId ? conversation.user2Id : conversation.user1Id;
        const blocked = await prismaClient.blockedUser.findFirst({
          where: { OR: [{ blockerId: userId, blockedId: otherUserId }, { blockerId: otherUserId, blockedId: userId }] },
          select: { id: true },
        });
        if (blocked) {
          socket.emit('error', { message: 'You cannot access this conversation while blocked', code: 'USER_BLOCKED' });
          return;
        }

        socket.join(`conversation:${conversationId}`);
        socket.emit('joined:conversation', {
          conversationId,
          message: 'Joined conversation',
        });
      } catch (error) {
        console.error('Join conversation error:', error);
        socket.emit('error', { message: 'Failed to join conversation' });
      }
    });

    socket.on('leave:conversation', (conversationId) => {
      socket.leave(`conversation:${conversationId}`);
      socket.emit('left:conversation', { conversationId });
    });

    socket.on('send:message', async (data = {}) => {
      try {
        const rl = rateLimit(`socket-msg:${userId}`, { limit: 40, windowMs: 60_000 });
        if (!rl.ok) {
          socket.emit('error', { message: 'Sending too fast', code: 'RATE_LIMIT' });
          return;
        }

        const {
          conversationId,
          groupId,
          content,
          replyToId,
          attachmentIds,
          clientMessageId,
          kind,
        } = data;

        const result = await createAndBroadcastMessage(prismaClient, io, {
          userId,
          conversationId: conversationId || null,
          groupId: groupId || null,
          content: content || '',
          replyToId: replyToId || null,
          attachmentIds: attachmentIds || [],
          clientMessageId: clientMessageId || null,
          kind: kind || 'text',
        });

        socket.emit('message:sent', {
          messageId: result.message.id,
          clientMessageId: result.message.clientMessageId || clientMessageId || null,
          message: result.message,
          duplicate: !!result.duplicate,
          conversationId: result.conversationId,
          groupId: result.groupId,
        });
      } catch (error) {
        console.error('Send message error:', error);
        socket.emit('error', {
          message: error.message || 'Failed to send message',
          code: error.code || 'SEND_ERROR',
        });
      }
    });

    socket.on('edit:message', async (data) => {
      try {
        const { messageId, content } = data;

        if (typeof content !== 'string' || content.trim().length === 0 || content.length > 5000) {
          socket.emit('error', { message: 'Message content is required' });
          return;
        }

        const message = await prismaClient.message.findUnique({
          where: { id: messageId },
        });

        if (!message || message.isDeleted) {
          socket.emit('error', { message: 'Message not found' });
          return;
        }
        if (!(await authorizeMessageAccess(prismaClient, message, userId))) {
          socket.emit('error', { message: 'You do not have access to this message', code: 'NO_ACCESS' });
          return;
        }
        if (message.senderId !== userId) {
          socket.emit('error', { message: 'You can only edit your own messages' });
          return;
        }

        const updatedMessage = await prismaClient.message.update({
          where: { id: messageId },
          data: {
            content: content.trim(),
            isEdited: true,
            editedAt: new Date(),
          },
          include: {
            sender: {
              select: { id: true, username: true, displayName: true, avatar: true },
            },
          },
        });

        const roomId = message.conversationId
          ? `conversation:${message.conversationId}`
          : `group:${message.groupId}`;

        io.to(roomId).emit('message:edited', {
          message: updatedMessage,
          messageId,
        });
      } catch (error) {
        console.error('Edit message error:', error);
        socket.emit('error', { message: 'Failed to edit message' });
      }
    });

    socket.on('delete:message', async (data) => {
      try {
        const { messageId } = data;
        const message = await prismaClient.message.findUnique({
          where: { id: messageId },
        });

        if (!message || message.isDeleted) {
          socket.emit('error', { message: 'Message not found' });
          return;
        }
        if (!(await authorizeMessageAccess(prismaClient, message, userId))) {
          socket.emit('error', { message: 'You do not have access to this message', code: 'NO_ACCESS' });
          return;
        }
        if (message.senderId !== userId) {
          socket.emit('error', { message: 'You can only delete your own messages' });
          return;
        }

        await prismaClient.message.update({
          where: { id: messageId },
          data: { isDeleted: true, deletedAt: new Date(), content: '' },
        });

        const roomId = message.conversationId
          ? `conversation:${message.conversationId}`
          : `group:${message.groupId}`;

        io.to(roomId).emit('message:deleted', { messageId });
      } catch (error) {
        console.error('Delete message error:', error);
        socket.emit('error', { message: 'Failed to delete message' });
      }
    });

    socket.on('join:group', async (groupId) => {
      try {
        const member = await prismaClient.groupMember.findFirst({
          where: { groupId, userId },
        });
        if (!member) {
          socket.emit('error', { message: 'Not a group member' });
          return;
        }
        socket.join(`group:${groupId}`);
        socket.emit('joined:group', { groupId });
      } catch (error) {
        socket.emit('error', { message: 'Failed to join group' });
      }
    });

    socket.on('leave:group', (groupId) => {
      socket.leave(`group:${groupId}`);
    });
  });
};
