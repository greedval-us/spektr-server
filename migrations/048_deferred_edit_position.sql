-- A retry can resolve after a newer edit with the same second-resolution date.
ALTER TABLE telegram_deferred_replies ADD COLUMN edit_pts integer;
