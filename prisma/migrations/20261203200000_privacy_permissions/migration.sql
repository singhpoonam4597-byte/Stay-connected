-- Additive privacy and permission foundation. This migration is intentionally
-- not applied by this task; production/staging rollout requires database review.
ALTER TABLE "UserSettings"
  ADD COLUMN IF NOT EXISTS "whoCanMessage" VARCHAR(20) NOT NULL DEFAULT 'connections',
  ADD COLUMN IF NOT EXISTS "whoCanSendConnectionRequests" VARCHAR(20) NOT NULL DEFAULT 'everyone',
  ADD COLUMN IF NOT EXISTS "whoCanInviteToGroups" VARCHAR(20) NOT NULL DEFAULT 'everyone',
  ADD COLUMN IF NOT EXISTS "whoCanVoiceCall" VARCHAR(20) NOT NULL DEFAULT 'everyone',
  ADD COLUMN IF NOT EXISTS "whoCanVideoCall" VARCHAR(20) NOT NULL DEFAULT 'everyone',
  ADD COLUMN IF NOT EXISTS "whoCanSeeProfile" VARCHAR(20) NOT NULL DEFAULT 'everyone',
  ADD COLUMN IF NOT EXISTS "whoCanSeeProfilePhoto" VARCHAR(20) NOT NULL DEFAULT 'everyone',
  ADD COLUMN IF NOT EXISTS "whoCanSeeBio" VARCHAR(20) NOT NULL DEFAULT 'everyone',
  ADD COLUMN IF NOT EXISTS "whoCanSeeOnlineStatus" VARCHAR(20) NOT NULL DEFAULT 'everyone',
  ADD COLUMN IF NOT EXISTS "whoCanSeeLastSeen" VARCHAR(20) NOT NULL DEFAULT 'everyone',
  ADD COLUMN IF NOT EXISTS "usernameDiscovery" VARCHAR(20) NOT NULL DEFAULT 'everyone',
  ADD COLUMN IF NOT EXISTS "showTypingIndicators" BOOLEAN NOT NULL DEFAULT TRUE;

-- Preserve the deployed legacy preference for existing accounts.
UPDATE "UserSettings" SET "whoCanMessage" = CASE
  WHEN "allowUnknownMessages" THEN 'everyone'
  ELSE 'connections'
END;

CREATE TABLE IF NOT EXISTS "MessageRequest" (
  "id" TEXT NOT NULL,
  "senderId" TEXT NOT NULL,
  "recipientId" TEXT NOT NULL,
  "initialMessage" TEXT,
  "status" VARCHAR(20) NOT NULL DEFAULT 'pending',
  "respondedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MessageRequest_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MessageRequest_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "MessageRequest_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "MessageRequest_status_check" CHECK ("status" IN ('pending', 'accepted', 'declined', 'deleted', 'cancelled')),
  CONSTRAINT "MessageRequest_sender_recipient_check" CHECK ("senderId" <> "recipientId")
);
CREATE UNIQUE INDEX IF NOT EXISTS "MessageRequest_senderId_recipientId_key" ON "MessageRequest"("senderId", "recipientId");
CREATE INDEX IF NOT EXISTS "MessageRequest_recipientId_status_createdAt_idx" ON "MessageRequest"("recipientId", "status", "createdAt");
CREATE INDEX IF NOT EXISTS "MessageRequest_senderId_status_createdAt_idx" ON "MessageRequest"("senderId", "status", "createdAt");

CREATE TABLE IF NOT EXISTS "GroupInvitation" (
  "id" TEXT NOT NULL,
  "groupId" TEXT NOT NULL,
  "inviterId" TEXT NOT NULL,
  "inviteeId" TEXT NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'pending',
  "expiresAt" TIMESTAMP(3),
  "respondedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "GroupInvitation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "GroupInvitation_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "Group"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "GroupInvitation_inviterId_fkey" FOREIGN KEY ("inviterId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "GroupInvitation_inviteeId_fkey" FOREIGN KEY ("inviteeId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "GroupInvitation_status_check" CHECK ("status" IN ('pending', 'accepted', 'declined', 'cancelled', 'expired')),
  CONSTRAINT "GroupInvitation_not_self_check" CHECK ("inviterId" <> "inviteeId")
);
CREATE UNIQUE INDEX IF NOT EXISTS "GroupInvitation_groupId_inviteeId_key" ON "GroupInvitation"("groupId", "inviteeId");
CREATE INDEX IF NOT EXISTS "GroupInvitation_inviteeId_status_createdAt_idx" ON "GroupInvitation"("inviteeId", "status", "createdAt");
CREATE INDEX IF NOT EXISTS "GroupInvitation_inviterId_status_createdAt_idx" ON "GroupInvitation"("inviterId", "status", "createdAt");
CREATE INDEX IF NOT EXISTS "GroupInvitation_status_expiresAt_idx" ON "GroupInvitation"("status", "expiresAt");

CREATE TABLE IF NOT EXISTS "PrivacyException" (
  "id" TEXT NOT NULL,
  "ownerId" TEXT NOT NULL,
  "subjectUserId" TEXT NOT NULL,
  "category" VARCHAR(32) NOT NULL,
  "effect" VARCHAR(8) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PrivacyException_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PrivacyException_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "PrivacyException_subjectUserId_fkey" FOREIGN KEY ("subjectUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "PrivacyException_effect_check" CHECK ("effect" IN ('allow', 'deny')),
  CONSTRAINT "PrivacyException_category_check" CHECK ("category" IN ('messages', 'connectionRequests', 'groupInvitations', 'voiceCalls', 'videoCalls', 'profile', 'profilePhoto', 'bio', 'onlineStatus', 'lastSeen', 'usernameDiscovery', 'typingIndicators')),
  CONSTRAINT "PrivacyException_not_self_check" CHECK ("ownerId" <> "subjectUserId")
);
CREATE UNIQUE INDEX IF NOT EXISTS "PrivacyException_ownerId_subjectUserId_category_key" ON "PrivacyException"("ownerId", "subjectUserId", "category");
CREATE INDEX IF NOT EXISTS "PrivacyException_ownerId_category_idx" ON "PrivacyException"("ownerId", "category");
CREATE INDEX IF NOT EXISTS "PrivacyException_subjectUserId_idx" ON "PrivacyException"("subjectUserId");

CREATE TABLE IF NOT EXISTS "RestrictedUser" (
  "id" TEXT NOT NULL,
  "restrictorId" TEXT NOT NULL,
  "restrictedId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RestrictedUser_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "RestrictedUser_restrictorId_fkey" FOREIGN KEY ("restrictorId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "RestrictedUser_restrictedId_fkey" FOREIGN KEY ("restrictedId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "RestrictedUser_not_self_check" CHECK ("restrictorId" <> "restrictedId")
);
CREATE UNIQUE INDEX IF NOT EXISTS "RestrictedUser_restrictorId_restrictedId_key" ON "RestrictedUser"("restrictorId", "restrictedId");
CREATE INDEX IF NOT EXISTS "RestrictedUser_restrictorId_idx" ON "RestrictedUser"("restrictorId");
CREATE INDEX IF NOT EXISTS "RestrictedUser_restrictedId_idx" ON "RestrictedUser"("restrictedId");
