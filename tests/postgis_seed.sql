-- The tables tests/test_sources.py's postgres tests read. CI runs this against its PostGIS
-- service container; to run those tests locally, run it against a scratch PostGIS database
-- (psql "$DUCK_SOUP_TEST_PG_DSN" -f tests/postgis_seed.sql) and set DUCK_SOUP_TEST_PG_DSN.
CREATE EXTENSION IF NOT EXISTS postgis;

DROP TABLE IF EXISTS public.duck_soup_test_pts;
CREATE TABLE public.duck_soup_test_pts (name text, geom geometry(Point, 4326));
INSERT INTO public.duck_soup_test_pts VALUES
    ('Operahuset', ST_SetSRID(ST_MakePoint(10.7525, 59.9075), 4326)),
    ('Nowhere', NULL);

-- A schema-qualified table whose geometry column isn't called geom, in a projected CRS.
CREATE SCHEMA IF NOT EXISTS duck_soup_test;
DROP TABLE IF EXISTS duck_soup_test.tracks;
CREATE TABLE duck_soup_test.tracks (id integer, senterlinje geometry(LineString, 25833));
INSERT INTO duck_soup_test.tracks VALUES
    (1, ST_SetSRID(ST_MakeLine(ST_MakePoint(597000, 6643000), ST_MakePoint(598000, 6644000)), 25833));
