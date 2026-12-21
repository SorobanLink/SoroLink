-- Local Docker Compose only. Creates the LOGIN roles used by docker-compose.yml
-- after bootstrap-roles.sql has created the group roles. Never use these
-- credentials in a deployed environment.
CREATE ROLE sorolink_app_login LOGIN PASSWORD 'local-development-only';
CREATE ROLE sorolink_migration_login LOGIN PASSWORD 'local-development-only';
GRANT sorolink_application TO sorolink_app_login;
GRANT sorolink_migrations TO sorolink_migration_login;
