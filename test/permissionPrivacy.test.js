import test from 'node:test';
import assert from 'node:assert/strict';
import { canCreateMessageRequest, canUserPerformAction } from '../permissionService.js';
import { validateSettingsPayload } from '../settings.js';

function mockPrisma({ blocked = null, restricted = null, connected = false, settings = {}, exceptions = [], exception = null, acceptedMessageRequest = false } = {}) {
  return {
    blockedUser: { findFirst: async () => blocked },
    restrictedUser: { findFirst: async () => restricted },
    friendship: { findFirst: async () => connected ? { id: 'friendship' } : null },
    userSettings: { findUnique: async () => settings },
    privacyException: {
      findMany: async () => exceptions,
      findUnique: async () => exception,
    },
    messageRequest: { findFirst: async () => acceptedMessageRequest ? { id: 'accepted-request' } : null },
  };
}

test('blocks override explicit allow exceptions', async () => {
  const prisma = mockPrisma({ blocked: { id: 'b' }, exceptions: [{ effect: 'allow' }] });
  assert.equal(await canUserPerformAction(prisma, { actorId: 'a', ownerId: 'b', action: 'messages' }), false);
});

test('explicit deny takes precedence over explicit allow', async () => {
  const prisma = mockPrisma({ exceptions: [{ effect: 'allow' }, { effect: 'deny' }] });
  assert.equal(await canUserPerformAction(prisma, { actorId: 'a', ownerId: 'b', action: 'messages' }), false);
});

test('explicit allow overrides the selected audience when no block exists', async () => {
  const prisma = mockPrisma({ settings: { whoCanMessage: 'nobody' }, exceptions: [{ effect: 'allow' }] });
  assert.equal(await canUserPerformAction(prisma, { actorId: 'a', ownerId: 'b', action: 'messages' }), true);
});

test('message and connection-request audiences remain independent', async () => {
  const prisma = mockPrisma({ settings: { whoCanMessage: 'nobody', whoCanSendConnectionRequests: 'everyone' } });
  assert.equal(await canUserPerformAction(prisma, { actorId: 'a', ownerId: 'b', action: 'messages' }), false);
  assert.equal(await canUserPerformAction(prisma, { actorId: 'a', ownerId: 'b', action: 'connectionRequests' }), true);
});

test('custom audiences deny without an explicit allow', async () => {
  const prisma = mockPrisma({ settings: { whoCanMessage: 'custom' } });
  assert.equal(await canUserPerformAction(prisma, { actorId: 'a', ownerId: 'b', action: 'messages' }), false);
});

test('restrictions deny first-contact messages and group invitations', async () => {
  const prisma = mockPrisma({ restricted: { id: 'r' }, settings: { whoCanMessage: 'everyone', whoCanInviteToGroups: 'everyone' } });
  assert.equal(await canUserPerformAction(prisma, { actorId: 'a', ownerId: 'b', action: 'messages' }), false);
  assert.equal(await canUserPerformAction(prisma, { actorId: 'a', ownerId: 'b', action: 'groupInvitations' }), false);
  assert.equal(await canCreateMessageRequest(prisma, { senderId: 'a', recipientId: 'b' }), false);
});

test('group invitations require the target user’s audience consent', async () => {
  const nobody = mockPrisma({ settings: { whoCanInviteToGroups: 'nobody' } });
  const connectionOnly = mockPrisma({ connected: true, settings: { whoCanInviteToGroups: 'connections' } });
  const customWithoutAllow = mockPrisma({ settings: { whoCanInviteToGroups: 'custom' } });
  assert.equal(await canUserPerformAction(nobody, { actorId: 'a', ownerId: 'b', action: 'groupInvitations' }), false);
  assert.equal(await canUserPerformAction(connectionOnly, { actorId: 'a', ownerId: 'b', action: 'groupInvitations' }), true);
  assert.equal(await canUserPerformAction(customWithoutAllow, { actorId: 'a', ownerId: 'b', action: 'groupInvitations' }), false);
});

test('a user’s own typing preference disables outgoing typing indicators', async () => {
  const prisma = mockPrisma({ settings: { showTypingIndicators: false } });
  assert.equal(await canUserPerformAction(prisma, { actorId: 'a', ownerId: 'a', action: 'typingIndicators' }), false);
});

test('connection-only audience allows a first-contact request but not direct messaging', async () => {
  const prisma = mockPrisma({ settings: { whoCanMessage: 'connections' } });
  assert.equal(await canUserPerformAction(prisma, { actorId: 'a', ownerId: 'b', action: 'messages' }), false);
  assert.equal(await canCreateMessageRequest(prisma, { senderId: 'a', recipientId: 'b' }), true);
});

test('accepting a message request enables continued messaging for that pair', async () => {
  const accepted = mockPrisma({ settings: { whoCanMessage: 'connections' }, acceptedMessageRequest: true });
  const blocked = mockPrisma({ blocked: { id: 'block' }, settings: { whoCanMessage: 'connections' }, acceptedMessageRequest: true });
  const denied = mockPrisma({ settings: { whoCanMessage: 'connections' }, exceptions: [{ effect: 'deny' }], acceptedMessageRequest: true });
  assert.equal(await canUserPerformAction(accepted, { actorId: 'a', ownerId: 'b', action: 'messages' }), true);
  assert.equal(await canUserPerformAction(blocked, { actorId: 'a', ownerId: 'b', action: 'messages' }), false);
  assert.equal(await canUserPerformAction(denied, { actorId: 'a', ownerId: 'b', action: 'messages' }), false);
});

test('accepted message requests work with legacy settings that lack whoCanMessage', async () => {
  const accepted = mockPrisma({ settings: { allowUnknownMessages: false }, acceptedMessageRequest: true });
  const stillDeniedWhenBlocked = mockPrisma({ blocked: { id: 'block' }, settings: { allowUnknownMessages: false }, acceptedMessageRequest: true });
  assert.equal(await canUserPerformAction(accepted, { actorId: 'a', ownerId: 'b', action: 'messages' }), true);
  assert.equal(await canUserPerformAction(stillDeniedWhenBlocked, { actorId: 'a', ownerId: 'b', action: 'messages' }), false);
});

test('custom message-request policy requires an explicit allow exception', async () => {
  const denied = mockPrisma({ settings: { whoCanMessage: 'custom' } });
  const allowed = mockPrisma({ settings: { whoCanMessage: 'custom' }, exception: { effect: 'allow' } });
  assert.equal(await canCreateMessageRequest(denied, { senderId: 'a', recipientId: 'b' }), false);
  assert.equal(await canCreateMessageRequest(allowed, { senderId: 'a', recipientId: 'b' }), true);
});

test('settings validation rejects invalid privacy audiences and maps legacy toggles', () => {
  assert.equal(validateSettingsPayload({ whoCanMessage: 'contacts' }).error.code, 'INVALID_PRIVACY_AUDIENCE');
  assert.deepEqual(validateSettingsPayload({ whoCanMessage: 'everyone' }).updateData, { whoCanMessage: 'everyone' });
  assert.deepEqual(validateSettingsPayload({ allowUnknownMessages: false }).updateData, { allowUnknownMessages: false, whoCanMessage: 'connections' });
  assert.deepEqual(validateSettingsPayload({ whoCanSeeOnlineStatus: 'nobody', showOnlineStatus: true }).updateData, { whoCanSeeOnlineStatus: 'nobody', showOnlineStatus: false });
  assert.deepEqual(validateSettingsPayload({ whoCanSeeOnlineStatus: 'connections', showOnlineStatus: false }).updateData, { whoCanSeeOnlineStatus: 'connections', showOnlineStatus: true });
  assert.deepEqual(validateSettingsPayload({ showTypingIndicators: false }).updateData, { showTypingIndicators: false });
  assert.equal(validateSettingsPayload({}).error.code, 'EMPTY_UPDATE');
});
