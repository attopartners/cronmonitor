-- Jobs the latest report skipped as malformed (JSON array; NULL or [] when none).
-- One bad Job used to make the worker refuse the whole report, which left every
-- check on that cluster unwatched; now it is skipped and shown on /health.
ALTER TABLE reporters ADD COLUMN last_skipped TEXT;
