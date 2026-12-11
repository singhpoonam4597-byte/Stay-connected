import test from 'node:test';
import assert from 'node:assert/strict';
import { initChatHandler } from '../chatHandler.js';
import { initOneToOneCallHandler } from '../callSignals.js';

class FakeSocket {
  constructor(userId) {
    this.userId = userId;
    this.username = userId;
    this.rooms = new Set([`socket:${userId}`]);
    this.handlers = new Map();
    this.outgoing = [];
  }
  on(event, handler) { this.handlers.set(event, handler); }
  emit(event, payload) { this.outgoing.push({ event, payload }); }
  join(room) { this.rooms.add(room); }
  leave(room) { this.rooms.delete(room); }
  async fire(event, payload) { return this.handlers.get(event)?.(payload); }
}

class FakeIo {
  constructor() { this.connectionHandler = null; this.broadcasts = []; }
  on(event, handler) { if (event === 'connection') this.connectionHandler = handler; }
  connect(socket) { this.connectionHandler(socket); }
  to(room) {
    return { emit: (event, payload) => this.broadcasts.push({ room, event, payload }) };
  }
}

const quietPrisma = {
  conversation: { findUnique: async () => ({ id: 'c1', user1Id: 'alice', user2Id: 'bob' }) },
  groupMember: { findFirst: async () => null },
  blockedUser: { findFirst: async () => null },
  restrictedUser: { findFirst: async () => null },
  friendship: { findFirst: async () => null },
  userSettings: { findUnique: async () => ({ whoCanVoiceCall: 'everyone', whoCanVideoCall: 'everyone' }) },
  privacyException: { findMany: async () => [], findUnique: async () => null },
};

test('Socket.IO denies unauthorized conversation and group room joins', async () => {
  const io = new FakeIo();
  const socket = new FakeSocket('mallory');
  initChatHandler(io, quietPrisma);
  io.connect(socket);
  await socket.fire('join:conversation', 'c1');
  await socket.fire('join:group', 'g1');
  assert.equal(socket.rooms.has('conversation:c1'), false);
  assert.equal(socket.rooms.has('group:g1'), false);
  assert.equal(socket.outgoing.filter((entry) => entry.event === 'error').length, 2);
});

test('Socket.IO denies a conversation-room join after either participant blocks the other', async () => {
  const io = new FakeIo();
  const socket = new FakeSocket('alice');
  const prisma = {
    ...quietPrisma,
    blockedUser: { findFirst: async () => ({ id: 'block-id' }) },
  };
  initChatHandler(io, prisma);
  io.connect(socket);
  await socket.fire('join:conversation', 'c1');
  assert.equal(socket.rooms.has('conversation:c1'), false);
  assert.ok(socket.outgoing.some((entry) => entry.event === 'error' && entry.payload.code === 'USER_BLOCKED'));
});

test('Socket.IO message edits verify membership before exposing or mutating a message', async () => {
  const io = new FakeIo();
  const socket = new FakeSocket('mallory');
  let updateCount = 0;
  const prisma = {
    ...quietPrisma,
    message: {
      findUnique: async () => ({ id: 'm1', senderId: 'bob', conversationId: 'c1', groupId: null, isDeleted: false }),
      update: async () => { updateCount += 1; throw new Error('must not mutate'); },
    },
  };
  initChatHandler(io, prisma);
  io.connect(socket);
  await socket.fire('edit:message', { messageId: 'm1', content: 'unauthorized' });
  assert.equal(updateCount, 0);
  assert.ok(socket.outgoing.some((entry) => entry.event === 'error' && entry.payload.code === 'NO_ACCESS'));
});

test('WebRTC answers without an authorized active call session are rejected', async () => {
  const io = new FakeIo();
  const socket = new FakeSocket('bob');
  initOneToOneCallHandler(io, quietPrisma);
  io.connect(socket);
  await socket.fire('call:answer', { callId: 'forged', conversationId: 'c1', description: { type: 'answer', sdp: 'fake' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(socket.outgoing.some((entry) => entry.event === 'call:error'));
  assert.equal(io.broadcasts.some((entry) => entry.room === 'user:alice'), false);
});

test('video call invitations obey the callee video privacy setting', async () => {
  const io = new FakeIo();
  const socket = new FakeSocket('alice');
  const prisma = {
    ...quietPrisma,
    userSettings: { findUnique: async ({ where }) => where.userId === 'bob' ? { whoCanVoiceCall: 'everyone', whoCanVideoCall: 'nobody' } : {} },
  };
  initOneToOneCallHandler(io, prisma);
  io.connect(socket);
  await socket.fire('call:invite', { callId: 'video-1', conversationId: 'c1', mediaType: 'video' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(socket.outgoing.some((entry) => entry.event === 'call:error' && entry.payload.code === 'CALL_NOT_ALLOWED'));
  assert.equal(io.broadcasts.some((entry) => entry.room === 'user:bob' && entry.event === 'call:invite'), false);
});
