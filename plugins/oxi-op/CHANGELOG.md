# Changelog

## 0.1.20

- Enter up to 12 private fields for Login, API Credential, Password or Secure Note items. The existing Login form still works. Creation uses a private temporary template and verifies the saved fields by ID and section (#417).
- Run a manual service health check with a budget of one or two CLI calls. The optional second call reports available quota and reset information. No background checks are enabled (#417).
- Registry updates check the previous revision, reconcile vault references and verify the replacement before archiving the previous note. The doctor marks incomplete vault checks as unverified (#417).
- A read-only probe now requires a confirmed permission denial and a follow-up check. Diagnostics distinguish process failures, timeouts, cancellations, output limits and broker errors without exposing raw output (#417).
