# Postgres for local development: the official image plus `plpgsql_check`,
# which `simetra roles` installs into the application database. The PGDG
# repository is already configured in the official image, so the package of
# the same major version comes from there. Keep the major version equal to the
# server version your production cluster runs (17 is the minimum Simetra
# supports).
FROM postgres:17

RUN apt-get update \
  && apt-get install -y --no-install-recommends postgresql-17-plpgsql-check \
  && rm -rf /var/lib/apt/lists/*
