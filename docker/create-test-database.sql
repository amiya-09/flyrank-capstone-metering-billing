-- PostgreSQL runs this once, when its volume is new.
-- The tests get their own database, so they can never touch the demo data.
CREATE DATABASE billing_test;
