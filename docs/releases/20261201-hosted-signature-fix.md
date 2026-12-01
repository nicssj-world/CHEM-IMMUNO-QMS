# Hosted signature migration compatibility fix

The selected release failed atomically on hosted PostgreSQL with SQLSTATE 42501 for the custom parameter `ci.po_use_saved_signature`. No migration rows or stock movements were committed. This replaces only the not-yet-applied signature migration. The existing PO save implementation continues to enforce actor identity, idempotency and order authorization, and selects the actor's saved PNG only for explicit JSON boolean consent. The trigger verifies actor, active profile and non-null PNG against the actor's saved image; immutability remains unchanged. No custom configuration, privilege escalation, historical migration replay or new UI workflow.

Original preflight evidence remains historical; the old SHA-256 for the signature migration no longer describes this file. The zero-stock migration and selected release procedure are unchanged. Verify the new file hash and focused tests before production release.
