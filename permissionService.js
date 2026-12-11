const AUDIENCES = new Set(['everyone', 'connections', 'nobody', 'custom']);

const SETTING_BY_ACTION = {
  messages: 'whoCanMessage',
  connectionRequests: 'whoCanSendConnectionRequests',
  groupInvitations: 'whoCanInviteToGroups',
  voiceCalls: 'whoCanVoiceCall',
  videoCalls: 'whoCanVideoCall',
  profile: 'whoCanSeeProfile',
  profilePhoto: 'whoCanSeeProfilePhoto',
  bio: 'whoCanSeeBio',
  onlineStatus: 'whoCanSeeOnlineStatus',
  lastSeen: 'whoCanSeeLastSeen',
  usernameDiscovery: 'usernameDiscovery',
  typingIndicators: 'showTypingIndicators',
};

export const PRIVACY_ACTIONS = Object.freeze(Object.keys(SETTING_BY_ACTION));

export async function areConnected(prisma, firstUserId, secondUserId) {
  if (!firstUserId || !secondUserId || firstUserId === secondUserId) return false;
  const row = await prisma.friendship.findFirst({
    where: {
      status: 'accepted',
      OR: [
        { initiatorId: firstUserId, receiverId: secondUserId },
        { initiatorId: secondUserId, receiverId: firstUserId },
      ],
    },
    select: { id: true },
  });
  return Boolean(row);
}

async function hasAcceptedMessageRequest(prisma, firstUserId, secondUserId) {
  if (typeof prisma.messageRequest?.findFirst !== 'function') return false;
  const request = await prisma.messageRequest.findFirst({
    where: {
      status: 'accepted',
      OR: [
        { senderId: firstUserId, recipientId: secondUserId },
        { senderId: secondUserId, recipientId: firstUserId },
      ],
    },
    select: { id: true },
  });
  return Boolean(request);
}

/**
 * Restriction semantics: a user who is restricted by the resource owner cannot
 * start messages, calls, group invitations, connection requests, or see that
 * owner's presence. Restrictions do not remove an existing connection or group
 * membership. Blocks always deny and cannot be bypassed by an exception.
 */
export async function canUserPerformAction(prisma, { actorId, ownerId, action }) {
  if (!actorId || !ownerId || !SETTING_BY_ACTION[action]) return false;
  if (actorId === ownerId) {
    if (action !== 'typingIndicators') return true;
    try {
      const settings = await prisma.userSettings.findUnique({ where: { userId: ownerId }, select: { showTypingIndicators: true } });
      return settings?.showTypingIndicators !== false;
    } catch {
      return false;
    }
  }

  try {
    const [blocked, restricted, connected, settings, exceptions, acceptedMessageRequest] = await Promise.all([
      prisma.blockedUser.findFirst({
        where: { OR: [{ blockerId: actorId, blockedId: ownerId }, { blockerId: ownerId, blockedId: actorId }] },
        select: { id: true },
      }),
      prisma.restrictedUser.findFirst({
        where: { restrictorId: ownerId, restrictedId: actorId },
        select: { id: true },
      }),
      areConnected(prisma, actorId, ownerId),
      prisma.userSettings.findUnique({ where: { userId: ownerId } }),
      prisma.privacyException.findMany({
        where: { ownerId, subjectUserId: actorId, category: action },
        select: { effect: true },
      }),
      action === 'messages' ? hasAcceptedMessageRequest(prisma, actorId, ownerId) : Promise.resolve(false),
    ]);

    if (blocked) return false;
    if (restricted && ['messages', 'connectionRequests', 'groupInvitations', 'voiceCalls', 'videoCalls', 'onlineStatus', 'lastSeen', 'typingIndicators'].includes(action)) return false;
    if (['onlineStatus', 'lastSeen'].includes(action) && settings?.showOnlineStatus === false) return false;
    // A deny exception takes precedence over an allow exception. Blocking is
    // checked first and cannot be overridden by either exception.
    if (exceptions.some((entry) => entry.effect === 'deny')) return false;
    if (exceptions.some((entry) => entry.effect === 'allow')) return true;
    // Acceptance is explicit, per-person consent for an ongoing conversation.
    // It is only consulted after block/restriction/deny checks and does not grant
    // permissions for calls, invitations, or other actions.
    if (action === 'messages' && acceptedMessageRequest) return true;

    const field = SETTING_BY_ACTION[action];
    if (action === 'typingIndicators') return settings?.showTypingIndicators !== false;
    let audience = settings?.[field] || (action === 'messages' ? (settings?.allowUnknownMessages === true ? 'everyone' : 'connections') : 'everyone');

    if (!AUDIENCES.has(audience)) return false;
    if (audience === 'everyone') return true;
    if (audience === 'connections') return connected;
    // `custom` allows only an explicitly allowed exception; no exception means deny.
    return false;
  } catch {
    // Privacy/authorization checks fail closed on database or schema errors.
    return false;
  }
}

export async function canSeePresence(prisma, { viewerId, ownerId, field = 'onlineStatus' }) {
  if (field !== 'onlineStatus' && field !== 'lastSeen') return false;
  return canUserPerformAction(prisma, { actorId: viewerId, ownerId, action: field });
}

/** Requests are allowed for connection/custom audiences so recipients can review
 * a first-contact message; `nobody`, explicit deny, blocks, and restrictions win. */
export async function canCreateMessageRequest(prisma, { senderId, recipientId }) {
  if (!senderId || !recipientId || senderId === recipientId) return false;
  try {
    const [blocked, restricted, settings, exception] = await Promise.all([
      prisma.blockedUser.findFirst({
        where: { OR: [{ blockerId: senderId, blockedId: recipientId }, { blockerId: recipientId, blockedId: senderId }] },
        select: { id: true },
      }),
      prisma.restrictedUser.findFirst({ where: { restrictorId: recipientId, restrictedId: senderId }, select: { id: true } }),
      prisma.userSettings.findUnique({ where: { userId: recipientId }, select: { whoCanMessage: true, allowUnknownMessages: true } }),
      prisma.privacyException.findUnique({ where: { ownerId_subjectUserId_category: { ownerId: recipientId, subjectUserId: senderId, category: 'messages' } }, select: { effect: true } }),
    ]);
    if (blocked || restricted || exception?.effect === 'deny') return false;
    if (exception?.effect === 'allow') return true;
    const audience = settings?.whoCanMessage || (settings?.allowUnknownMessages ? 'everyone' : 'connections');
    return audience === 'everyone' || audience === 'connections';
  } catch {
    return false;
  }
}

export async function authorizeMessageAccess(prisma, message, userId) {
  if (!message || !userId) return false;
  try {
    if (message.conversationId) {
      const conversation = await prisma.conversation.findUnique({
        where: { id: message.conversationId },
        select: { user1Id: true, user2Id: true },
      });
      if (!conversation || (conversation.user1Id !== userId && conversation.user2Id !== userId)) return false;
      const peerId = conversation.user1Id === userId ? conversation.user2Id : conversation.user1Id;
      const block = await prisma.blockedUser.findFirst({
        where: { OR: [{ blockerId: userId, blockedId: peerId }, { blockerId: peerId, blockedId: userId }] },
        select: { id: true },
      });
      return !block;
    }
    if (message.groupId) {
      const member = await prisma.groupMember.findFirst({ where: { groupId: message.groupId, userId }, select: { id: true } });
      return Boolean(member);
    }
    return false;
  } catch {
    return false;
  }
}
