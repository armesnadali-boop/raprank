# RAPRANK — database security and performance review

Read-only Supabase advisors and catalog review performed on 2026-12-28. No database changes were made.

## Security findings

### 1. RLS enabled, no policies (INFO; 9 tables)
Supabase advisor `rls_enabled_no_policy` reports all nine public tables have RLS enabled and no policies:
`categories`, `rank_state`, `rappers`, `rappers_backup`, `raprank_activity_events`, `raprank_game_cycles`, `raprank_user_activity`, `vote_history`, `votes`.

This is not automatically a defect: the inspected table grants did not show SELECT privileges for `anon` or `authenticated` on these underlying tables, and the app's backend is expected to access them through the Worker/service role. Confirm the live Worker access model before adding any policy or grants. Do not create broad public policies merely to silence the advisor.

### 2. public_leaderboard view flagged as SECURITY DEFINER (ERROR)
Supabase advisor `security_definer_view` reports `public.public_leaderboard` is defined with SECURITY DEFINER behavior. The view is granted SELECT to `anon` and `authenticated`, while it reads from `leaderboard`, which aggregates vote history.

The view currently exposes aggregate ranking columns only (category and rapper names/IDs, points, vote totals), not Telegram user IDs. This may be intentional public functionality, but it should be reviewed. PostgreSQL 15+ supports `security_invoker=true`; changing this view can alter access behavior and must be tested before deployment. No change was made.

### 3. SECURITY DEFINER functions
Nine public functions are SECURITY DEFINER with `search_path=public`. Catalog ACLs show EXECUTE for `postgres` and `service_role` only. Keep the Worker-side Telegram authentication and authorization checks in place. Do not grant EXECUTE to `PUBLIC`, `anon`, or `authenticated` without a specific reviewed requirement.

## Performance findings

### 4. Seven foreign keys without covering indexes (INFO)
Advisor reports missing indexes on:
- `vote_history(first_rapper_id)`
- `vote_history(second_rapper_id)`
- `vote_history(third_rapper_id)`
- `votes(category_id)`
- `votes(first_rapper_id)`
- `votes(second_rapper_id)`
- `votes(third_rapper_id)`

Potential indexes should be evaluated against actual query patterns and write cost before adding. The leaderboard aggregates from `vote_history`; candidate indexes on its three rapper ID columns may help at scale, but benchmark first.

### 5. rappers_backup has no primary key (INFO)
This table currently has no primary key. Determine whether it is still used before changing it.

### 6. Three indexes reported unused (INFO)
- `raprank_game_cycles_user_category_idx`
- `idx_vote_history_user_category`
- `idx_vote_history_created_at`

Do not drop these based solely on a single advisor snapshot; usage statistics may reset and workload may be intermittent.

## Health
Supabase health advisor returned no findings.

## Recommended sequence
1. Inspect the Cloudflare Worker code paths and service-role usage.
2. Confirm exactly what `public_leaderboard` is intended to expose.
3. Review query plans and workload before proposing indexes.
4. Only then draft changes in an isolated test environment; do not apply to production as part of this inventory.
