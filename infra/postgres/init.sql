-- One Postgres instance, one database per service (database-per-service pattern).
-- Runs automatically the first time the postgres container starts.
CREATE DATABASE users_db;
CREATE DATABASE products_db;
CREATE DATABASE orders_db;
CREATE DATABASE notifications_db;
