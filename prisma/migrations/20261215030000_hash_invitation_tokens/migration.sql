-- SEC-16: Invitation.token now holds sha256(token) as lowercase hex, like
-- PasswordResetToken and EmailVerificationToken (SEC-8, src/lib/token-hash.ts).
-- Hash the invites that are still pending, so links already sent keep
-- working: the app now hashes the token from /join/<token> before looking
-- it up. Accepted invites can't be redeemed again, so they're left alone.
-- The expression must match hashToken(): sha256 over the UTF-8 bytes, hex.
UPDATE "Invitation"
SET "token" = encode(sha256(convert_to("token", 'UTF8')), 'hex')
WHERE "acceptedAt" IS NULL;
