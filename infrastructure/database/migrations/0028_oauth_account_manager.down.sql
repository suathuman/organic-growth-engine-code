DROP TABLE IF EXISTS oge.account_creation_attempts; DROP TABLE IF EXISTS oge.account_route_capabilities; DROP TABLE IF EXISTS oge.account_health;
DROP TABLE IF EXISTS oge.account_profiles; DROP TABLE IF EXISTS oge.account_credentials; DROP TABLE IF EXISTS oge.oauth_states; DROP TABLE IF EXISTS oge.oauth_connections;
DROP FUNCTION IF EXISTS oge.route_capability_guard(); DROP FUNCTION IF EXISTS oge.oauth_connection_guard(); DROP FUNCTION IF EXISTS oge.oauth_state_guard();
