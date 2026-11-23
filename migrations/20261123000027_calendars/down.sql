-- A credential must not outlive the only thing it opened.
UPDATE app_passwords SET scopes = scopes - 'calendar' WHERE scopes ? 'calendar';
DELETE FROM app_passwords WHERE scopes = '[]'::jsonb;
DROP TABLE IF EXISTS calendar_objects;
DROP TABLE IF EXISTS calendars;
