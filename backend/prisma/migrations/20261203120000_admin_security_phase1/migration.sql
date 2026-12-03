-- Admin security phase 1 (2026-12-03): forced first-login password change for seeded platform
-- admins, and two-person reset of a platform administrator's MFA. Additive only.

-- AlterTable
ALTER TABLE "User" ADD COLUMN "password_change_required" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "admin_mfa_reset_requests" (
    "id" TEXT NOT NULL,
    "target_user_id" TEXT NOT NULL,
    "pending_target_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "reason" TEXT NOT NULL,
    "initiated_by_id" TEXT NOT NULL,
    "approved_by_id" TEXT,
    "approved_at" TIMESTAMP(3),
    "rejected_by_id" TEXT,
    "rejected_at" TIMESTAMP(3),
    "rejection_reason" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "admin_mfa_reset_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "admin_mfa_reset_requests_pending_target_id_key" ON "admin_mfa_reset_requests"("pending_target_id");

-- CreateIndex
CREATE INDEX "admin_mfa_reset_requests_status_created_at_idx" ON "admin_mfa_reset_requests"("status", "created_at");

-- CreateIndex
CREATE INDEX "admin_mfa_reset_requests_target_user_id_idx" ON "admin_mfa_reset_requests"("target_user_id");

-- AddForeignKey
ALTER TABLE "admin_mfa_reset_requests" ADD CONSTRAINT "admin_mfa_reset_requests_target_user_id_fkey" FOREIGN KEY ("target_user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
