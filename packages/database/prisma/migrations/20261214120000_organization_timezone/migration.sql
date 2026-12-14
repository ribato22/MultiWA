-- Each organization has its own time zone. The organizations there already keep Asia/Jakarta, the zone every daily
-- limit reset in until now.
ALTER TABLE "organizations" ADD COLUMN     "timezone" TEXT NOT NULL DEFAULT 'Asia/Jakarta';
