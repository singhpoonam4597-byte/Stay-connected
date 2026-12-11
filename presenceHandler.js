/** Presence, typing and receipts are private room events; membership is rechecked per event. */
import { shouldWrite, rateLimit } from './scale.js';
import { canUserPerformAction, canSeePresence } from './permissionService.js';

async function canShowOnline(prisma, userId) {
  try {
    const settings = await prisma.userSettings.findUnique({ where: { userId }, select: { showOnlineStatus: true } });
    // Audience rules are per viewer and are applied when each event is delivered.
    return settings?.showOnlineStatus !== false;
  } catch {
    return false;
  }
}

async function authorizeRoom(prisma, userId, { conversationId, groupId }) {
  if (Boolean(conversationId) === Boolean(groupId)) return null;
  if (conversationId) {
    const conversation = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { user1Id: true, user2Id: true } });
    if (!conversation || (conversation.user1Id !== userId && conversation.user2Id !== userId)) return null;
    return { roomId: `conversation:${conversationId}`, conversation };
  }
  const member = await prisma.groupMember.findFirst({ where: { groupId, userId }, select: { id: true } });
  return member ? { roomId: `group:${groupId}`, groupId } : null;
}

export const initPresenceHandler = (io, prismaClient) => {
  const typingState = new Map();

  const emitAuthorized = async (roomId, event, payload, ownerId, action = 'onlineStatus') => {
    try {
      const sockets = await io.in(roomId).fetchSockets();
      await Promise.all(sockets.map(async (targetSocket) => {
        if (!targetSocket.userId) return;
        const roomAccess = roomId.startsWith('conversation:')
          ? await authorizeRoom(prismaClient, targetSocket.userId, { conversationId: roomId.slice('conversation:'.length) })
          : roomId.startsWith('group:')
            ? await authorizeRoom(prismaClient, targetSocket.userId, { groupId: roomId.slice('group:'.length) })
            : null;
        if (!roomAccess) return;
        let allowed = false;
        if (action === 'readReceipts') {
          const blocked = await prismaClient.blockedUser.findFirst({
            where: { OR: [{ blockerId: targetSocket.userId, blockedId: ownerId }, { blockerId: ownerId, blockedId: targetSocket.userId }] },
            select: { id: true },
          });
          if (!blocked) {
            const settings = await prismaClient.userSettings.findUnique({ where: { userId: ownerId }, select: { showReadReceipts: true } });
            allowed = settings?.showReadReceipts !== false;
          }
        } else {
          allowed = await canUserPerformAction(prismaClient, { actorId: targetSocket.userId, ownerId, action });
        }
        if (allowed) {
          const safePayload = { ...payload };
          if (safePayload.lastSeen !== undefined && !(await canSeePresence(prismaClient, { viewerId: targetSocket.userId, ownerId, field: 'lastSeen' }))) safePayload.lastSeen = null;
          io.to(targetSocket.id).emit(event, safePayload);
        }
      }));
    } catch (error) {
      console.warn('Privacy-filtered socket emit failed:', error?.message || error);
    }
  };

  const emitToJoinedRooms = async (socket, event, payload, ownerId, action = 'onlineStatus') => {
    for (const roomId of socket.rooms) {
      if (roomId === socket.id || roomId.startsWith('user:')) continue;
      await emitAuthorized(roomId, event, payload, ownerId, action);
    }
  };

  const setTyping = async (roomId, userId, username, data, active) => {
    let state = typingState.get(roomId);
    if (!state) { state = new Map(); typingState.set(roomId, state); }
    const prior = state.get(userId);
    if (prior?.timer) clearTimeout(prior.timer);
    if (!active) state.delete(userId);
    else {
      const timer = setTimeout(() => {
        state.delete(userId);
        if (!state.size) typingState.delete(roomId);
        void emitAuthorized(roomId, 'user:stopped-typing', { userId, conversationId: data.conversationId, groupId: data.groupId }, userId, 'typingIndicators');
      }, 7000);
      state.set(userId, { username, timer });
    }
    if (!state.size) typingState.delete(roomId);
    const event = active ? 'user:typing' : 'user:stopped-typing';
    const payload = { userId, ...(active ? { username } : {}), conversationId: data.conversationId, groupId: data.groupId };
    await emitAuthorized(roomId, event, payload, userId, 'typingIndicators');
  };

  io.on('connection', (socket) => {
    const userId = socket.userId;
    const username = socket.username;
    if (!userId) return;
    socket.join(`user:${userId}`);

    const markOnline = async () => {
      if (!(await canShowOnline(prismaClient, userId))) {
        if (shouldWrite(`offline:${userId}`, 45_000)) await prismaClient.user.update({ where: { id: userId }, data: { isOnline: false } }).catch(() => {});
        return;
      }
      if (shouldWrite(`online:${userId}`, 45_000)) await prismaClient.user.update({ where: { id: userId }, data: { isOnline: true, lastActive: new Date() } }).catch(() => {});
    };

    socket.on('user:online', async () => {
      await markOnline();
      if (!(await canShowOnline(prismaClient, userId))) return;
      await emitToJoinedRooms(socket, 'user:online', { userId, username, timestamp: new Date() }, userId);
    });

    const typingHandler = (active) => async (data = {}) => {
      try {
        const limit = rateLimit(`typing:${userId}`, { limit: 12, windowMs: 5000 });
        if (!limit.ok) return;
        const access = await authorizeRoom(prismaClient, userId, data);
        if (!access) return socket.emit('error', { message: 'No access to this chat', code: 'NO_ACCESS' });
        const allowed = await canUserPerformAction(prismaClient, { actorId: userId, ownerId: userId, action: 'typingIndicators' });
        if (!allowed) return;
        await setTyping(access.roomId, userId, username, data, active);
      } catch (error) {
        console.warn('Typing event rejected:', error?.message || error);
      }
    };
    socket.on('typing:start', typingHandler(true));
    socket.on('typing:stop', typingHandler(false));

    socket.on('get:active-users', async (data = {}) => {
      try {
        const access = await authorizeRoom(prismaClient, userId, data);
        if (!access) return socket.emit('error', { message: 'No access to this chat', code: 'NO_ACCESS' });
        let candidates = [];
        if (data.conversationId) {
          const conversation = await prismaClient.conversation.findUnique({ where: { id: data.conversationId }, include: { user1: { select: { id: true, username: true, displayName: true, isOnline: true, lastSeen: true } }, user2: { select: { id: true, username: true, displayName: true, isOnline: true, lastSeen: true } } } });
          candidates = [conversation?.user1, conversation?.user2].filter(Boolean);
        } else {
          const members = await prismaClient.groupMember.findMany({ where: { groupId: data.groupId }, include: { user: { select: { id: true, username: true, displayName: true, isOnline: true, lastSeen: true } } } });
          candidates = members.map((member) => member.user).filter(Boolean);
        }
        const users = [];
        for (const candidate of candidates) {
          if (!candidate.isOnline || !(await canSeePresence(prismaClient, { viewerId: userId, ownerId: candidate.id, field: 'onlineStatus' }))) continue;
          const user = { id: candidate.id, username: candidate.username, displayName: candidate.displayName, isOnline: true };
          if (await canSeePresence(prismaClient, { viewerId: userId, ownerId: candidate.id, field: 'lastSeen' })) user.lastSeen = candidate.lastSeen;
          users.push(user);
        }
        socket.emit('active:users', { users, conversationId: data.conversationId, groupId: data.groupId });
      } catch (error) {
        console.warn('Get active users failed:', error?.message || error);
        socket.emit('error', { message: 'Could not load active users', code: 'PRESENCE_ERROR' });
      }
    });

    socket.on('get:typing-users', async (data = {}) => {
      try {
        const access = await authorizeRoom(prismaClient, userId, data);
        if (!access) return socket.emit('error', { message: 'No access to this chat', code: 'NO_ACCESS' });
        const state = typingState.get(access.roomId) || new Map();
        const users = [];
        for (const [typingUserId, value] of state.entries()) {
          if (!(await authorizeRoom(prismaClient, typingUserId, data))) continue;
          if (await canUserPerformAction(prismaClient, { actorId: userId, ownerId: typingUserId, action: 'typingIndicators' })) users.push({ id: typingUserId, username: value.username });
        }
        socket.emit('typing:users', { users, conversationId: data.conversationId, groupId: data.groupId });
      } catch (_) {
        socket.emit('typing:users', { users: [], conversationId: data.conversationId, groupId: data.groupId });
      }
    });

    socket.on('message:read', async (data = {}) => {
      try {
        const access = await authorizeRoom(prismaClient, userId, data);
        if (!access || !data.messageId) return socket.emit('error', { message: 'Invalid read receipt target', code: 'NO_ACCESS' });
        const message = await prismaClient.message.findUnique({ where: { id: data.messageId }, select: { id: true, conversationId: true, groupId: true } });
        const matches = message && (data.conversationId ? message.conversationId === data.conversationId : message.groupId === data.groupId);
        if (!matches) return socket.emit('error', { message: 'Message not found in this chat', code: 'MESSAGE_NOT_FOUND' });
        const readAt = new Date();
        if (data.conversationId) {
          const conversation = access.conversation;
          await prismaClient.conversation.update({ where: { id: data.conversationId }, data: conversation.user1Id === userId ? { user1LastReadAt: readAt } : { user2LastReadAt: readAt } });
        } else {
          await prismaClient.groupMember.updateMany({ where: { groupId: data.groupId, userId }, data: { lastReadAt: readAt } });
        }
        const settings = await prismaClient.userSettings.findUnique({ where: { userId }, select: { showReadReceipts: true } });
        if (settings?.showReadReceipts === false) return;
        await emitAuthorized(access.roomId, 'message:read-receipt', { messageId: message.id, userId, username, timestamp: readAt }, userId, 'readReceipts');
      } catch (error) {
        console.warn('Message read rejected:', error?.message || error);
      }
    });

    socket.on('user:status-update', async (data = {}) => {
      try {
        const status = data?.status;
        if (!['online', 'idle', 'away', 'offline'].includes(status)) return;
        if (!(await canShowOnline(prismaClient, userId)) || status === 'offline') {
          if (shouldWrite(`offline:${userId}`, 30_000)) await prismaClient.user.update({ where: { id: userId }, data: { isOnline: false, lastSeen: new Date() } });
          if (await canShowOnline(prismaClient, userId)) await emitToJoinedRooms(socket, 'user:status-changed', { userId, username, status: 'offline', timestamp: new Date(), lastSeen: new Date() }, userId);
          return;
        }
        if (shouldWrite(`online:${userId}`, 45_000)) await prismaClient.user.update({ where: { id: userId }, data: { isOnline: true, lastActive: new Date() } });
        await emitToJoinedRooms(socket, 'user:status-changed', { userId, username, status, timestamp: new Date() }, userId);
      } catch (error) {
        console.warn('Status update rejected:', error?.message || error);
      }
    });

    socket.emit('connection:established', { userId, username, timestamp: new Date() });
    void markOnline();

    socket.on('disconnect', async () => {
      try {
        const room = io.sockets.adapter.rooms.get(`user:${userId}`);
        if (room && room.size > 0) return;
        const seenAt = new Date();
        const allowed = await canShowOnline(prismaClient, userId);
        if (shouldWrite(`offline:${userId}`, 15_000)) {
          await prismaClient.user.update({ where: { id: userId }, data: { isOnline: false, ...(allowed ? { lastSeen: seenAt } : {}) } });
        }
        if (allowed) await emitToJoinedRooms(socket, 'user:offline', { userId, username, timestamp: seenAt, lastSeen: seenAt }, userId);
        for (const [roomId, state] of typingState.entries()) {
          const active = state.get(userId);
          if (!active) continue;
          clearTimeout(active.timer);
          state.delete(userId);
          if (!state.size) typingState.delete(roomId);
          await emitAuthorized(roomId, 'user:stopped-typing', { userId }, userId, 'typingIndicators');
        }
      } catch (error) {
        console.warn('Disconnect cleanup error:', error?.message || error);
      }
    });
  });
};
