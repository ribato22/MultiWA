-- A WhatsApp message is stored once per profile. Rows saved twice before this (WhatsApp sent the message twice, or a
-- chat sync stored it while it arrived) keep one copy: the one a send stored (it has a lane), else the one that kept
-- the media (it has a url), else the first. No foreign key points at a message row, so nothing else goes with them.
DELETE FROM "messages" WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id", row_number() OVER (
      PARTITION BY "profileId", "messageId"
      ORDER BY ("lane" IS NOT NULL) DESC, ("content" ? 'url') DESC, "createdAt", "id"
    ) AS "copy"
    FROM "messages"
    WHERE ("profileId", "messageId") IN (
      SELECT "profileId", "messageId" FROM "messages" GROUP BY "profileId", "messageId" HAVING count(*) > 1
    )
  ) AS "copies"
  WHERE "copy" > 1
);

-- CreateIndex
CREATE UNIQUE INDEX "messages_profileId_messageId_key" ON "messages"("profileId", "messageId");
