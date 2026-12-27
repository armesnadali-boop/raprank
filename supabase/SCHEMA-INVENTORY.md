# RAPRANK Supabase schema inventory

Read-only inventory captured from the active Supabase project on 2026-12-28.

- Project ref: `aqcxyckoykfntnhvhedi`
- PostgreSQL: 17.12
- Region: `eu-north-1`
- Project status at inspection: `ACTIVE_HEALTHY`
- This document describes schema metadata only. It contains no user rows, vote records, Telegram identifiers, API keys, or secrets.

## Important deployment safety

This is an inventory, **not an executable baseline migration**. The production database already contains these objects, while the Supabase migration history currently reports no migrations. Applying a reconstructed initial migration to production could fail with "already exists" errors or create drift.

Do not place this inventory into `supabase/migrations/` and do not run `supabase db push` against production until a safe baseline/adoption procedure has been selected and reviewed.

## Tables

All nine public tables have Row Level Security enabled.

| Table | Columns |
|---|---|
| `categories` | `id text PK NOT NULL`, `name text NOT NULL` |
| `rappers` | `id uuid PK NOT NULL DEFAULT gen_random_uuid()`, `name text NOT NULL UNIQUE`, `created_at timestamptz DEFAULT now()`, `name_en text` |
| `votes` | `id uuid PK DEFAULT gen_random_uuid()`, `telegram_user_id bigint NOT NULL`, `category_id text NOT NULL FK categories(id)`, `first_rapper_id uuid NOT NULL FK rappers(id)`, `second_rapper_id uuid NOT NULL FK rappers(id)`, `third_rapper_id uuid NOT NULL FK rappers(id)`, `created_at timestamptz DEFAULT now()`, `updated_at timestamptz DEFAULT now()` |
| `vote_history` | `id bigint GENERATED ALWAYS AS IDENTITY PK`, `telegram_user_id bigint NOT NULL`, `category_id text NOT NULL FK categories(id)`, `first_rapper_id uuid NOT NULL FK rappers(id)`, `second_rapper_id uuid NOT NULL FK rappers(id)`, `third_rapper_id uuid NOT NULL FK rappers(id)`, `created_at timestamptz NOT NULL DEFAULT now()` |
| `rank_state` | `category_id text NOT NULL`, `rapper_id uuid NOT NULL`, `rank integer NOT NULL`, `prev_rank integer NOT NULL`, composite PK (`category_id, rapper_id`) |
| `rappers_backup` | `id uuid`, `category_id text`, `name text`, `created_at timestamptz` |
| `raprank_user_activity` | `telegram_user_id bigint PK`, `first_seen_at timestamptz NOT NULL DEFAULT now()`, `last_seen_at timestamptz NOT NULL DEFAULT now()`, `last_start_at timestamptz`, `last_app_open_at timestamptz`, `start_count bigint NOT NULL DEFAULT 0`, `app_open_count bigint NOT NULL DEFAULT 0`, `first_name text`, `username text` |
| `raprank_activity_events` | `id bigint GENERATED ALWAYS AS IDENTITY PK`, `telegram_user_id bigint NOT NULL`, `event_type text NOT NULL`, `category_id text`, `source text`, `created_at timestamptz NOT NULL DEFAULT now()` |
| `raprank_game_cycles` | `id uuid PK DEFAULT gen_random_uuid()`, `telegram_user_id bigint NOT NULL`, `category_id text NOT NULL CHECK in (hottest, legendary, disliked)`, `base_vote_updated_at timestamptz NOT NULL`, `status text NOT NULL CHECK in (playing, won, lost, skipped, reward_used)`, `rounds jsonb`, `rounds_played integer NOT NULL DEFAULT 0`, `wins integer NOT NULL DEFAULT 0`, `losses integer NOT NULL DEFAULT 0`, `reward_token uuid UNIQUE`, `reward_used_at timestamptz`, `last_round_number integer`, `last_skill integer`, `last_result jsonb`, `created_at timestamptz NOT NULL DEFAULT now()`, `updated_at timestamptz NOT NULL DEFAULT now()`, `used_skills integer[] NOT NULL DEFAULT '{}'` |

Additional checks:
- `votes` and `vote_history` each require the three selected rapper IDs to be distinct.
- `votes` has a unique constraint on (`telegram_user_id, category_id`).
- `raprank_game_cycles` has a unique constraint on (`telegram_user_id, category_id, base_vote_updated_at`).

## Views

- `leaderboard`: aggregates points from `vote_history` over the cross product of all categories and rappers; first/second/third place contribute 3/2/1 points.
- `public_leaderboard`: selects the leaderboard columns from `leaderboard`; SELECT is granted to `anon` and `authenticated`.
- Neither view currently has the `security_invoker=true` reloption. PostgreSQL views therefore use owner permissions by default; this is relevant because the underlying tables have RLS enabled.

## Public functions

All nine public functions inspected are marked `SECURITY DEFINER` and have `search_path=public`. Their EXECUTE ACLs currently list only `postgres` and `service_role` (not `PUBLIC`, `anon`, or `authenticated`).

- `get_raprank_admin_stats()`
- `get_raprank_growth_stats()`
- `raprank_game_play_round(p_user_id bigint, p_session_id uuid, p_round_number integer, p_skill integer)`
- `raprank_game_skip(p_user_id bigint, p_category_id text, p_base_vote_updated_at timestamptz)`
- `raprank_game_start(p_user_id bigint, p_category_id text, p_base_vote_updated_at timestamptz, p_rounds jsonb)`
- `refresh_ranks(p_category text, p_hidden uuid[])`
- `submit_vote_24h(p_telegram_user_id bigint, p_category_id text, p_first_rapper_id uuid, p_second_rapper_id uuid, p_third_rapper_id uuid)`
- `submit_vote_with_game_reward(p_telegram_user_id bigint, p_category_id text, p_first_rapper_id uuid, p_second_rapper_id uuid, p_third_rapper_id uuid, p_reward_token uuid)`
- `track_raprank_activity(p_telegram_user_id bigint, p_event_type text, p_category_id text DEFAULT NULL, p_source text DEFAULT NULL)`

Function definitions should be captured separately in a later reviewed schema snapshot before a migration baseline is assembled.

## Indexes

- `categories_pkey`
- `rank_state_pkey`
- `rappers_pkey`, `rappers_name_unique`
- `votes_pkey`, `votes_telegram_user_id_category_id_key`
- `vote_history_pkey`, `idx_vote_history_category`, `idx_vote_history_created_at`, `idx_vote_history_user_category`
- `raprank_user_activity_pkey`
- `raprank_activity_events_pkey`
- `raprank_game_cycles_pkey`, `raprank_game_cycles_reward_token_key`, `raprank_game_cycles_telegram_user_id_category_id_base_vote__key`, `raprank_game_cycles_user_category_idx`

## RLS and grants — review notes

- RLS is enabled on all nine public tables.
- No policies were returned from `pg_policies` for schema `public`.
- The inspected table grants do not show SELECT access for `anon` or `authenticated` on the underlying public tables. The public leaderboard view does grant SELECT to both roles.
- The grant listing also includes REFERENCES, TRIGGER, and TRUNCATE entries for some API roles; these should be reviewed separately rather than changed as part of a schema baseline.
- No public-schema triggers were found in `information_schema.triggers`.

## Extensions observed

- `pg_stat_statements` 1.11
- `pgcrypto` 1.3
- `plpgsql` 1.0
- `supabase_vault` 0.3.2
- `uuid-ossp` 1.1

## Migration state

The Supabase migration listing returned no migration entries at the time of inspection. The repository previously had no `supabase/` directory on `main`.

## Next safe steps

1. Review the RLS/view/grant findings with the current Worker access pattern.
2. Capture exact function definitions and complete DDL in a reviewed, non-deploying snapshot.
3. Choose a baseline adoption strategy that does not replay existing objects onto production.
4. Only then enable or rely on GitHub-to-production migration deployment.
