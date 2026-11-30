-- AlterTable
ALTER TABLE "Message" ADD COLUMN IF NOT EXISTS "clientMessageId" VARCHAR(64);

-- Unique index: multiple NULLs allowed (Postgres UNIQUE NULL semantics).
-- Application always validates conversationId/groupId on lookup so a sender-wide
-- clientMessageId cannot return a message from a different destination.
CREATE UNIQUE INDEX IF NOT EXISTS "Message_senderId_clientMessageId_key"
  ON "Message"("senderId", "clientMessageId");
