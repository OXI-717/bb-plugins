# Changelog

## 0.1.22

Standardized English marketplace overview with HTTPS links and category/keywords metadata (#476); includes closed-form receipt handling, sanitized errors, and Zod 4.6.6 update (#467).

## 0.1.21

- Check the pending delivery index with one lookup when idle (O(1) storage calls), instead of scanning the entire operation history. Pending notifications survive upgrades and restarts (#444).
- Clean up settled operations in small batches seven days after their last update. Keep unfinished operations, pending deliveries and records that need review (#444).
- Migrate legacy form display receipts and remove the old entries only after saving the latest 20 receipts per project and thread (#444).

## 0.1.20

- Enter up to 12 private fields for Login, API Credential, Password or Secure Note items. The existing Login form still works. Creation uses a private temporary template and verifies the saved fields by ID and section (#417).
- Run a manual service health check with a budget of one or two CLI calls. The optional second call reports available quota and reset information. No background checks are enabled (#417).
- Registry updates check the previous revision, reconcile vault references and verify the replacement before archiving the previous note. The doctor marks incomplete vault checks as unverified (#417).
- A read-only probe now requires a confirmed permission denial and a follow-up check. Diagnostics distinguish process failures, timeouts, cancellations, output limits and broker errors without exposing raw output (#417).
