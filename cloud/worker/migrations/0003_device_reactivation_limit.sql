CREATE TRIGGER IF NOT EXISTS trg_device_reactivation_limit
BEFORE UPDATE OF status ON device
WHEN OLD.status <> 'active' AND NEW.status = 'active'
  AND (SELECT COUNT(*) FROM device WHERE account_id = NEW.account_id AND status = 'active' AND id <> NEW.id)
      >= COALESCE((SELECT max_devices FROM account_license WHERE account_id = NEW.account_id AND status = 'active'), 0)
BEGIN
  SELECT RAISE(ABORT, 'DEVICE_LIMIT_REACHED');
END;
