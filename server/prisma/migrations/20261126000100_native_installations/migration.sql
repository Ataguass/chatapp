BEGIN;
ALTER TABLE user_devices ADD COLUMN installation_id uuid;
ALTER TABLE google_auth_grants ADD COLUMN installation_id uuid;
CREATE UNIQUE INDEX user_devices_user_id_installation_id_key ON user_devices(user_id, installation_id);
COMMIT;
