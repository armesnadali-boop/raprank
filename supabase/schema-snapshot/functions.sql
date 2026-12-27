-- RAPRANK function-definition snapshot
-- Captured read-only from production on 2026-12-28.
-- NOT a migration. Do not execute this file against the existing production database.
-- Definitions are preserved for review and future baseline/adoption planning.

CREATE OR REPLACE FUNCTION public.get_raprank_admin_stats()
 RETURNS jsonb
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT jsonb_build_object(
    'total_users',
      (SELECT COUNT(*) FROM public.raprank_user_activity),

    'active_24h',
      (SELECT COUNT(*) FROM public.raprank_user_activity
       WHERE last_seen_at >= NOW() - INTERVAL '24 hours'),

    'active_7d',
      (SELECT COUNT(*) FROM public.raprank_user_activity
       WHERE last_seen_at >= NOW() - INTERVAL '7 days'),

    'new_users_24h',
      (SELECT COUNT(*) FROM public.raprank_user_activity
       WHERE first_seen_at >= NOW() - INTERVAL '24 hours'),

    'total_starts',
      (SELECT COALESCE(SUM(start_count), 0)
       FROM public.raprank_user_activity),

    'total_app_opens',
      (SELECT COALESCE(SUM(app_open_count), 0)
       FROM public.raprank_user_activity),

    'total_vote_submissions',
      (SELECT COUNT(*) FROM public.raprank_activity_events
       WHERE event_type = 'vote'),

    'hottest_votes',
      (SELECT COUNT(*) FROM public.raprank_activity_events
       WHERE event_type = 'vote' AND category_id = 'hottest'),

    'legendary_votes',
      (SELECT COUNT(*) FROM public.raprank_activity_events
       WHERE event_type = 'vote' AND category_id = 'legendary'),

    'disliked_votes',
      (SELECT COUNT(*) FROM public.raprank_activity_events
       WHERE event_type = 'vote' AND category_id = 'disliked'),

    'current_saved_votes',
      (SELECT COUNT(*) FROM public.votes)
  );
$function$


CREATE OR REPLACE FUNCTION public.get_raprank_growth_stats()
 RETURNS jsonb
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
WITH days AS (
    SELECT generate_series(
        CURRENT_DATE - INTERVAL '29 days',
        CURRENT_DATE,
        INTERVAL '1 day'
    )::date AS day
),
daily AS (
    SELECT
        d.day,
        COUNT(DISTINCT e.telegram_user_id)
            FILTER (WHERE e.event_type IN ('start', 'app_open', 'vote')) AS active_users,
        COUNT(*) FILTER (WHERE e.event_type = 'start') AS starts,
        COUNT(*) FILTER (WHERE e.event_type = 'app_open') AS app_opens,
        COUNT(*) FILTER (WHERE e.event_type = 'vote') AS votes
    FROM days d
    LEFT JOIN public.raprank_activity_events e
        ON e.created_at >= d.day
        AND e.created_at < d.day + INTERVAL '1 day'
    GROUP BY d.day
),
new_users AS (
    SELECT
        d.day,
        COUNT(u.telegram_user_id) AS new_users
    FROM days d
    LEFT JOIN public.raprank_user_activity u
        ON u.first_seen_at >= d.day
        AND u.first_seen_at < d.day + INTERVAL '1 day'
    GROUP BY d.day
)
SELECT jsonb_build_object(
    'daily',
    (
        SELECT jsonb_agg(
            jsonb_build_object(
                'date', daily.day,
                'active_users', daily.active_users,
                'new_users', new_users.new_users,
                'starts', daily.starts,
                'app_opens', daily.app_opens,
                'votes', daily.votes
            )
            ORDER BY daily.day
        )
        FROM daily
        JOIN new_users USING (day)
    )
);
$function$


CREATE OR REPLACE FUNCTION public.raprank_game_play_round(p_user_id bigint, p_session_id uuid, p_round_number integer, p_skill integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_game public.raprank_game_cycles%ROWTYPE;
    v_round JSONB;
    v_mine JSONB;
    v_theirs JSONB;
    v_mine_score INTEGER;
    v_theirs_score INTEGER;
    v_won BOOLEAN;
    v_wins INTEGER;
    v_losses INTEGER;
    v_status TEXT;
    v_token UUID;
    v_result JSONB;
BEGIN
    IF p_skill < 0 OR p_skill > 4
       OR p_round_number < 1 OR p_round_number > 5 THEN
        RETURN jsonb_build_object('success', false, 'error', 'INVALID_SELECTION');
    END IF;

    SELECT *
    INTO v_game
    FROM public.raprank_game_cycles
    WHERE id = p_session_id
      AND telegram_user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'GAME_NOT_FOUND');
    END IF;

    -- درخواست تکراری همان دور، همان نتیجه قبلی را می‌گیرد.
    IF p_round_number = v_game.last_round_number
       AND v_game.last_result IS NOT NULL THEN
        IF p_skill = v_game.last_skill THEN
            RETURN v_game.last_result;
        END IF;

        RETURN jsonb_build_object(
            'success', false,
            'error', 'ROUND_ALREADY_SUBMITTED'
        );
    END IF;

    IF v_game.status <> 'playing' THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'GAME_NOT_ACTIVE',
            'status', v_game.status,
            'reward_token', v_game.reward_token
        );
    END IF;

    IF p_round_number <> v_game.rounds_played + 1 THEN
        RETURN jsonb_build_object('success', false, 'error', 'INVALID_ROUND');
    END IF;

    -- هر مهارت فقط یک بار در کل بازی قابل استفاده است.
    IF p_skill = ANY(COALESCE(v_game.used_skills, ARRAY[]::INTEGER[])) THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'SKILL_ALREADY_USED'
        );
    END IF;

    v_round := v_game.rounds->(p_round_number - 1);
    v_mine := v_round->'mine';
    v_theirs := v_round->'theirs';

    v_mine_score := (v_mine->'stats'->>p_skill)::INTEGER;
    v_theirs_score := (v_theirs->'stats'->>p_skill)::INTEGER;

    -- مساوی به‌عنوان باخت محاسبه می‌شود.
    v_won := v_mine_score > v_theirs_score;

    v_wins := v_game.wins + CASE WHEN v_won THEN 1 ELSE 0 END;
    v_losses := v_game.losses + CASE WHEN v_won THEN 0 ELSE 1 END;

    v_status := 'playing';

    IF v_wins >= 3 THEN
        v_status := 'won';
        v_token := gen_random_uuid();
    ELSIF v_losses >= 3 OR p_round_number = 5 THEN
        v_status := 'lost';
    END IF;

    v_result := jsonb_build_object(
        'success', true,
        'round_number', p_round_number,
        'mine', v_mine,
        'theirs', v_theirs,
        'skill', p_skill,
        'mine_score', v_mine_score,
        'theirs_score', v_theirs_score,
        'won', v_won,
        'wins', v_wins,
        'losses', v_losses,
        'status', v_status,
        'reward_token', v_token,
        'next_mine',
            CASE
                WHEN v_status = 'playing'
                THEN v_game.rounds->p_round_number->'mine'
                ELSE NULL
            END
    );

    UPDATE public.raprank_game_cycles
    SET
        rounds_played = p_round_number,
        wins = v_wins,
        losses = v_losses,
        status = v_status,
        reward_token = v_token,
        last_round_number = p_round_number,
        last_skill = p_skill,
        last_result = v_result,
        used_skills = array_append(
            COALESCE(v_game.used_skills, ARRAY[]::INTEGER[]),
            p_skill
        ),
        updated_at = NOW()
    WHERE id = p_session_id;

    RETURN v_result;
END;
$function$


CREATE OR REPLACE FUNCTION public.raprank_game_skip(p_user_id bigint, p_category_id text, p_base_vote_updated_at timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_vote_updated_at TIMESTAMPTZ;
BEGIN
    IF p_category_id NOT IN ('hottest', 'legendary', 'disliked') THEN
        RETURN jsonb_build_object('success', false, 'error', 'INVALID_CATEGORY');
    END IF;

    PERFORM pg_advisory_xact_lock(
        hashtextextended(p_user_id::TEXT || ':' || p_category_id, 0)
    );

    SELECT updated_at
    INTO v_vote_updated_at
    FROM public.votes
    WHERE telegram_user_id = p_user_id
      AND category_id = p_category_id
    FOR UPDATE;

    IF NOT FOUND
       OR v_vote_updated_at IS DISTINCT FROM p_base_vote_updated_at
       OR v_vote_updated_at <= NOW() - INTERVAL '24 hours' THEN
        RETURN jsonb_build_object('success', false, 'error', 'NO_ACTIVE_COOLDOWN');
    END IF;

    INSERT INTO public.raprank_game_cycles (
        telegram_user_id,
        category_id,
        base_vote_updated_at,
        status
    )
    VALUES (
        p_user_id,
        p_category_id,
        v_vote_updated_at,
        'skipped'
    )
    ON CONFLICT (telegram_user_id, category_id, base_vote_updated_at)
    DO NOTHING;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'GAME_ALREADY_USED');
    END IF;

    RETURN jsonb_build_object('success', true, 'status', 'skipped');
END;
$function$


CREATE OR REPLACE FUNCTION public.raprank_game_start(p_user_id bigint, p_category_id text, p_base_vote_updated_at timestamp with time zone, p_rounds jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_vote_updated_at TIMESTAMPTZ;
    v_game public.raprank_game_cycles%ROWTYPE;
    v_id UUID;
BEGIN
    IF p_category_id NOT IN ('hottest', 'legendary', 'disliked') THEN
        RETURN jsonb_build_object('success', false, 'error', 'INVALID_CATEGORY');
    END IF;

    IF jsonb_typeof(p_rounds) IS DISTINCT FROM 'array'
       OR jsonb_array_length(p_rounds) <> 5 THEN
        RETURN jsonb_build_object('success', false, 'error', 'INVALID_GAME_DATA');
    END IF;

    IF EXISTS (
        SELECT 1
        FROM jsonb_array_elements(p_rounds) AS r
        WHERE jsonb_typeof(r->'mine'->'stats') IS DISTINCT FROM 'array'
           OR jsonb_typeof(r->'theirs'->'stats') IS DISTINCT FROM 'array'
           OR CASE
                WHEN jsonb_typeof(r->'mine'->'stats') = 'array'
                THEN jsonb_array_length(r->'mine'->'stats') <> 5
                ELSE TRUE
              END
           OR CASE
                WHEN jsonb_typeof(r->'theirs'->'stats') = 'array'
                THEN jsonb_array_length(r->'theirs'->'stats') <> 5
                ELSE TRUE
              END
    ) THEN
        RETURN jsonb_build_object('success', false, 'error', 'INVALID_GAME_DATA');
    END IF;

    PERFORM pg_advisory_xact_lock(
        hashtextextended(p_user_id::TEXT || ':' || p_category_id, 0)
    );

    SELECT updated_at
    INTO v_vote_updated_at
    FROM public.votes
    WHERE telegram_user_id = p_user_id
      AND category_id = p_category_id
    FOR UPDATE;

    IF NOT FOUND OR v_vote_updated_at IS NULL
       OR v_vote_updated_at IS DISTINCT FROM p_base_vote_updated_at
       OR v_vote_updated_at <= NOW() - INTERVAL '24 hours'
       OR v_vote_updated_at > NOW() THEN
        RETURN jsonb_build_object('success', false, 'error', 'NO_ACTIVE_COOLDOWN');
    END IF;

    SELECT *
    INTO v_game
    FROM public.raprank_game_cycles
    WHERE telegram_user_id = p_user_id
      AND category_id = p_category_id
      AND base_vote_updated_at = v_vote_updated_at
    FOR UPDATE;

    IF FOUND THEN
        IF v_game.status = 'playing' THEN
            RETURN jsonb_build_object(
                'success', true,
                'session_id', v_game.id,
                'status', v_game.status,
                'rounds_played', v_game.rounds_played,
                'mine', v_game.rounds->v_game.rounds_played->'mine'
            );
        ELSIF v_game.status = 'won' THEN
            RETURN jsonb_build_object(
                'success', true,
                'session_id', v_game.id,
                'status', 'won',
                'reward_token', v_game.reward_token
            );
        ELSE
            RETURN jsonb_build_object(
                'success', false,
                'error', 'GAME_ALREADY_USED',
                'status', v_game.status
            );
        END IF;
    END IF;

    INSERT INTO public.raprank_game_cycles (
        telegram_user_id,
        category_id,
        base_vote_updated_at,
        status,
        rounds
    )
    VALUES (
        p_user_id,
        p_category_id,
        v_vote_updated_at,
        'playing',
        p_rounds
    )
    RETURNING id INTO v_id;

    RETURN jsonb_build_object(
        'success', true,
        'session_id', v_id,
        'status', 'playing',
        'rounds_played', 0,
        'mine', p_rounds->0->'mine'
    );
END;
$function$


CREATE OR REPLACE FUNCTION public.refresh_ranks(p_category text, p_hidden uuid[])
 RETURNS void
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  insert into rank_state as s (category_id, rapper_id, rank, prev_rank)
  select p_category, q.rapper_id, q.r, q.r
  from (
    select rapper_id,
      row_number() over (order by total_points desc, rapper_name)::int as r
    from public_leaderboard
    where category_id = p_category and rapper_id <> all(p_hidden)
  ) q
  on conflict (category_id, rapper_id) do update
    set prev_rank = s.rank, rank = excluded.rank
    where s.rank <> excluded.rank;
$function$


CREATE OR REPLACE FUNCTION public.submit_vote_24h(p_telegram_user_id bigint, p_category_id text, p_first_rapper_id uuid, p_second_rapper_id uuid, p_third_rapper_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_existing_updated_at TIMESTAMPTZ;
    v_vote_id UUID;
    v_updated_at TIMESTAMPTZ;
    v_retry_at TIMESTAMPTZ;
BEGIN

    IF p_category_id NOT IN ('hottest', 'legendary', 'disliked') THEN
        RAISE EXCEPTION 'Invalid category';
    END IF;

    IF p_first_rapper_id = p_second_rapper_id
       OR p_first_rapper_id = p_third_rapper_id
       OR p_second_rapper_id = p_third_rapper_id THEN
        RAISE EXCEPTION 'Duplicate rapper selections';
    END IF;

    -- قفل مستقل برای هر کاربر و لیگ
    PERFORM pg_advisory_xact_lock(
        hashtextextended(
            p_telegram_user_id::TEXT || ':' || p_category_id,
            0
        )
    );

    -- بررسی آخرین رأی
    SELECT updated_at
    INTO v_existing_updated_at
    FROM public.votes
    WHERE telegram_user_id = p_telegram_user_id
      AND category_id = p_category_id
    FOR UPDATE;

    -- حفظ محدودیت ۲۴ ساعته
    IF FOUND AND v_existing_updated_at > NOW() - INTERVAL '24 hours' THEN

        v_retry_at := v_existing_updated_at + INTERVAL '24 hours';

        RETURN jsonb_build_object(
            'success', false,
            'error', 'VOTE_COOLDOWN',
            'retry_at', v_retry_at,
            'remaining_seconds',
            GREATEST(0, CEIL(EXTRACT(EPOCH FROM (v_retry_at - NOW()))))
        );

    END IF;

    -- ثبت آخرین رأی برای کنترل محدودیت
    INSERT INTO public.votes (
        telegram_user_id,
        category_id,
        first_rapper_id,
        second_rapper_id,
        third_rapper_id,
        updated_at
    )
    VALUES (
        p_telegram_user_id,
        p_category_id,
        p_first_rapper_id,
        p_second_rapper_id,
        p_third_rapper_id,
        NOW()
    )
    ON CONFLICT (telegram_user_id, category_id)
    DO UPDATE SET
        first_rapper_id = EXCLUDED.first_rapper_id,
        second_rapper_id = EXCLUDED.second_rapper_id,
        third_rapper_id = EXCLUDED.third_rapper_id,
        updated_at = NOW()
    RETURNING id, updated_at
    INTO v_vote_id, v_updated_at;

    -- ثبت مستقل و دائمی هر رأی موفق
    INSERT INTO public.vote_history (
        telegram_user_id,
        category_id,
        first_rapper_id,
        second_rapper_id,
        third_rapper_id,
        created_at
    )
    VALUES (
        p_telegram_user_id,
        p_category_id,
        p_first_rapper_id,
        p_second_rapper_id,
        p_third_rapper_id,
        v_updated_at
    );

    RETURN jsonb_build_object(
        'success', true,
        'message', 'Vote saved successfully',
        'vote_id', v_vote_id,
        'updated_at', v_updated_at,
        'next_vote_at', v_updated_at + INTERVAL '24 hours'
    );

END;
$function$


CREATE OR REPLACE FUNCTION public.submit_vote_with_game_reward(p_telegram_user_id bigint, p_category_id text, p_first_rapper_id uuid, p_second_rapper_id uuid, p_third_rapper_id uuid, p_reward_token uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_game public.raprank_game_cycles%ROWTYPE;
    v_existing_updated_at TIMESTAMPTZ;
    v_vote_id UUID;
    v_updated_at TIMESTAMPTZ;
BEGIN
    IF p_category_id NOT IN ('hottest', 'legendary', 'disliked') THEN
        RETURN jsonb_build_object('success', false, 'error', 'INVALID_CATEGORY');
    END IF;

    IF p_first_rapper_id = p_second_rapper_id
       OR p_first_rapper_id = p_third_rapper_id
       OR p_second_rapper_id = p_third_rapper_id THEN
        RETURN jsonb_build_object('success', false, 'error', 'DUPLICATE_SELECTIONS');
    END IF;

    PERFORM pg_advisory_xact_lock(
        hashtextextended(
            p_telegram_user_id::TEXT || ':' || p_category_id,
            0
        )
    );

    SELECT *
    INTO v_game
    FROM public.raprank_game_cycles
    WHERE telegram_user_id = p_telegram_user_id
      AND category_id = p_category_id
      AND reward_token = p_reward_token
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'INVALID_REWARD');
    END IF;

    IF v_game.status <> 'won' OR v_game.reward_used_at IS NOT NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'REWARD_ALREADY_USED');
    END IF;

    SELECT updated_at
    INTO v_existing_updated_at
    FROM public.votes
    WHERE telegram_user_id = p_telegram_user_id
      AND category_id = p_category_id
    FOR UPDATE;

    IF NOT FOUND
       OR v_existing_updated_at IS DISTINCT FROM v_game.base_vote_updated_at
       OR v_existing_updated_at <= NOW() - INTERVAL '24 hours' THEN
        RETURN jsonb_build_object('success', false, 'error', 'REWARD_EXPIRED');
    END IF;

    IF (
        SELECT COUNT(*)
        FROM public.rappers
        WHERE id IN (
            p_first_rapper_id,
            p_second_rapper_id,
            p_third_rapper_id
        )
    ) <> 3 THEN
        RETURN jsonb_build_object('success', false, 'error', 'INVALID_RAPPER');
    END IF;

    INSERT INTO public.votes (
        telegram_user_id,
        category_id,
        first_rapper_id,
        second_rapper_id,
        third_rapper_id,
        updated_at
    )
    VALUES (
        p_telegram_user_id,
        p_category_id,
        p_first_rapper_id,
        p_second_rapper_id,
        p_third_rapper_id,
        NOW()
    )
    ON CONFLICT (telegram_user_id, category_id)
    DO UPDATE SET
        first_rapper_id = EXCLUDED.first_rapper_id,
        second_rapper_id = EXCLUDED.second_rapper_id,
        third_rapper_id = EXCLUDED.third_rapper_id,
        updated_at = NOW()
    RETURNING id, updated_at
    INTO v_vote_id, v_updated_at;

    INSERT INTO public.vote_history (
        telegram_user_id,
        category_id,
        first_rapper_id,
        second_rapper_id,
        third_rapper_id,
        created_at
    )
    VALUES (
        p_telegram_user_id,
        p_category_id,
        p_first_rapper_id,
        p_second_rapper_id,
        p_third_rapper_id,
        v_updated_at
    );

    UPDATE public.raprank_game_cycles
    SET
        status = 'reward_used',
        reward_used_at = NOW(),
        updated_at = NOW()
    WHERE id = v_game.id;

    RETURN jsonb_build_object(
        'success', true,
        'bonus_vote', true,
        'vote_id', v_vote_id,
        'updated_at', v_updated_at,
        'next_vote_at', v_updated_at + INTERVAL '24 hours'
    );
END;
$function$


CREATE OR REPLACE FUNCTION public.track_raprank_activity(p_telegram_user_id bigint, p_event_type text, p_category_id text DEFAULT NULL::text, p_source text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF p_event_type NOT IN ('start', 'app_open', 'vote') THEN
    RAISE EXCEPTION 'Invalid event type';
  END IF;

  INSERT INTO public.raprank_user_activity (
    telegram_user_id,
    last_seen_at,
    last_start_at,
    last_app_open_at,
    start_count,
    app_open_count
  )
  VALUES (
    p_telegram_user_id,
    NOW(),
    CASE WHEN p_event_type = 'start' THEN NOW() END,
    CASE WHEN p_event_type = 'app_open' THEN NOW() END,
    CASE WHEN p_event_type = 'start' THEN 1 ELSE 0 END,
    CASE WHEN p_event_type = 'app_open' THEN 1 ELSE 0 END
  )
  ON CONFLICT (telegram_user_id)
  DO UPDATE SET
    last_seen_at = NOW(),
    last_start_at = CASE
      WHEN p_event_type = 'start' THEN NOW()
      ELSE raprank_user_activity.last_start_at
    END,
    last_app_open_at = CASE
      WHEN p_event_type = 'app_open' THEN NOW()
      ELSE raprank_user_activity.last_app_open_at
    END,
    start_count = raprank_user_activity.start_count +
      CASE WHEN p_event_type = 'start' THEN 1 ELSE 0 END,
    app_open_count = raprank_user_activity.app_open_count +
      CASE WHEN p_event_type = 'app_open' THEN 1 ELSE 0 END;

  INSERT INTO public.raprank_activity_events (
    telegram_user_id,
    event_type,
    category_id,
    source
  )
  VALUES (
    p_telegram_user_id,
    p_event_type,
    p_category_id,
    p_source
  );
END;
$function$

