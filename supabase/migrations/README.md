# Migration workflow — production safety

This directory is intentionally reserved for reviewed Supabase migrations.

**Do not add a reconstructed full-schema baseline here yet.** The active production database already has tables, views, indexes, constraints, and functions, but its Supabase migration history currently reports no entries. A normal first migration that recreates those objects may fail or cause schema drift if automatically deployed.

Before adding the first migration:
1. Confirm the GitHub integration's deployment target and whether pushes to this branch trigger any database deployment.
2. Capture and review a complete schema snapshot.
3. Select an official baseline/adoption workflow for the existing production database.
4. Test the workflow on an isolated database/project first.
5. Keep production deployment disabled until the baseline has been verified.

The schema inventory is in [../SCHEMA-INVENTORY.md](../SCHEMA-INVENTORY.md). No SQL is executed by this README.
