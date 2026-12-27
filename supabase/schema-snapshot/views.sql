-- RAPRANK view-definition snapshot
-- Captured read-only from production on 2026-12-28.
-- NOT a migration. Do not execute against production without security review.

-- View: public.leaderboard
 SELECT c.id AS category_id,
    c.name AS category_name,
    r.id AS rapper_id,
    r.name AS rapper_name,
    COALESCE(sum(v.points), (0)::bigint) AS total_points,
    count(v.rapper_id) AS total_votes
   FROM ((categories c
     CROSS JOIN rappers r)
     LEFT JOIN ( SELECT vote_history.category_id,
            vote_history.first_rapper_id AS rapper_id,
            3 AS points
           FROM vote_history
        UNION ALL
         SELECT vote_history.category_id,
            vote_history.second_rapper_id AS rapper_id,
            2 AS points
           FROM vote_history
        UNION ALL
         SELECT vote_history.category_id,
            vote_history.third_rapper_id AS rapper_id,
            1 AS points
           FROM vote_history) v ON (((v.category_id = c.id) AND (v.rapper_id = r.id))))
  GROUP BY c.id, c.name, r.id, r.name;

-- View: public.public_leaderboard
 SELECT category_id,
    category_name,
    rapper_id,
    rapper_name,
    total_points,
    total_votes
   FROM leaderboard;
