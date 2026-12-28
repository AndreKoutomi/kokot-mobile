-- ==============================================================================
-- Migration 26 : suivi de l'activité des comptes de l'app
-- ==============================================================================
-- À appliquer AVANT de publier l'admin et l'app qui s'en servent. Sans danger pour les
-- versions actuelles de l'app : elles n'appellent pas app_ping et continuent de marcher.
--
-- 1. user_sign_ins : chaque connexion (nouvelle session Supabase), sur l'app ou un navigateur.
--    Remplie par la base seule ; les sessions encore ouvertes y sont reprises.
-- 2. app_activity_days : une ligne par compte et par jour d'utilisation de l'app (ouvertures,
--    temps passé, version, téléphone, version d'Android, dernier écran). L'app l'alimente avec
--    app_ping, à l'ouverture puis toutes les quelques minutes tant qu'elle est à l'écran.
-- 3. admin_app_users et admin_app_user_timeline : ce que l'admin affiche (service_role seul).
-- Ces traces sont gardées 13 mois.

-- 1. Connexions --------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.user_sign_ins (
  session_id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  client TEXT NOT NULL CHECK (client IN ('app', 'web')),
  device TEXT,
  app_version TEXT
);
CREATE INDEX IF NOT EXISTS user_sign_ins_user_idx ON public.user_sign_ins (user_id, at DESC);
CREATE INDEX IF NOT EXISTS user_sign_ins_at_idx ON public.user_sign_ins (at);
COMMENT ON TABLE public.user_sign_ins IS 'Connexions aux comptes, écrites par la base à chaque nouvelle session. Gardées 13 mois.';
ALTER TABLE public.user_sign_ins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_sign_ins FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.log_sign_in()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_app BOOLEAN := public.is_app_user_agent(NEW.user_agent);
BEGIN
  INSERT INTO public.user_sign_ins AS s (session_id, user_id, at, client, device, app_version)
  VALUES (
    NEW.id, NEW.user_id, coalesce(NEW.created_at, now()),
    CASE WHEN v_app THEN 'app' ELSE 'web' END,
    left(substring(NEW.user_agent FROM '^Kokot/\S+ \((.+)\)$'), 60),
    left(substring(NEW.user_agent FROM '^Kokot/(\S+)'), 20)
  )
  -- Connexion Google de secours : la session naît dans le navigateur, puis l'app la reprend.
  ON CONFLICT (session_id) DO UPDATE SET
    client = excluded.client,
    device = coalesce(excluded.device, s.device),
    app_version = coalesce(excluded.app_version, s.app_version);
  DELETE FROM public.user_sign_ins WHERE at < now() - interval '13 months';
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- Une panne ici ne doit jamais empêcher quelqu'un de se connecter.
  RAISE WARNING 'log_sign_in: %', SQLERRM;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.log_sign_in() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS on_session_created_log ON auth.sessions;
CREATE TRIGGER on_session_created_log
  AFTER INSERT ON auth.sessions
  FOR EACH ROW EXECUTE FUNCTION public.log_sign_in();

DROP TRIGGER IF EXISTS on_session_adopted_log ON auth.sessions;
CREATE TRIGGER on_session_adopted_log
  AFTER UPDATE OF user_agent ON auth.sessions
  FOR EACH ROW WHEN (NEW.user_agent IS DISTINCT FROM OLD.user_agent)
  EXECUTE FUNCTION public.log_sign_in();

-- Les sessions encore ouvertes : leurs connexions sont les seules dont on garde la date.
INSERT INTO public.user_sign_ins (session_id, user_id, at, client, device, app_version)
SELECT s.id, s.user_id, s.created_at,
  CASE WHEN public.is_app_user_agent(s.user_agent) THEN 'app' ELSE 'web' END,
  left(substring(s.user_agent FROM '^Kokot/\S+ \((.+)\)$'), 60),
  left(substring(s.user_agent FROM '^Kokot/(\S+)'), 20)
FROM auth.sessions s
WHERE s.created_at IS NOT NULL
ON CONFLICT (session_id) DO NOTHING;

-- 2. Utilisation de l'app ----------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.app_activity_days (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  day DATE NOT NULL,                          -- jour UTC
  first_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  opens INTEGER NOT NULL DEFAULT 1,           -- retours dans l'app après 30 minutes d'absence
  seconds INTEGER NOT NULL DEFAULT 0,         -- temps à l'écran, à quelques minutes près
  app_version TEXT,
  device TEXT,
  os_version TEXT,
  last_screen TEXT,
  PRIMARY KEY (user_id, day)
);
COMMENT ON TABLE public.app_activity_days IS 'Utilisation de l''app, une ligne par compte et par jour. Écrite par app_ping, gardée 13 mois.';
ALTER TABLE public.app_activity_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.app_activity_days FROM PUBLIC, anon, authenticated, service_role;

-- L'app l'appelle à l'ouverture, puis toutes les quelques minutes tant qu'elle est à l'écran.
-- La version et le téléphone viennent de son User-Agent (« Kokot/1.2.0 (Pixel 8) »).
CREATE OR REPLACE FUNCTION public.app_ping(p_os_version TEXT DEFAULT NULL, p_screen TEXT DEFAULT NULL)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  uid UUID := auth.uid();
  ua TEXT := left(coalesce(current_setting('request.headers', true)::json->>'user-agent', ''), 200);
  v_version TEXT := left(substring(ua FROM '^Kokot/(\S+)'), 20);
  v_device TEXT := left(substring(ua FROM '^Kokot/\S+ \((.+)\)$'), 60);
  v_os TEXT := CASE WHEN btrim(p_os_version) ~ '^[0-9]{1,2}(\.[0-9]{1,2}){0,2}$' THEN btrim(p_os_version) END;
  v_screen TEXT := nullif(left(regexp_replace(btrim(coalesce(p_screen, '')), '[^[:alnum:] _:/.-]', '', 'g'), 80), '');
  today DATE := (now() AT TIME ZONE 'UTC')::date;
BEGIN
  IF uid IS NULL THEN RETURN; END IF;

  INSERT INTO public.app_activity_days AS a (user_id, day, app_version, device, os_version, last_screen)
  VALUES (uid, today, v_version, v_device, v_os, v_screen)
  ON CONFLICT (user_id, day) DO UPDATE SET
    opens = a.opens + CASE WHEN now() - a.last_at > interval '30 minutes' THEN 1 ELSE 0 END,
    seconds = a.seconds + CASE WHEN now() - a.last_at <= interval '7 minutes'
                               THEN extract(epoch FROM now() - a.last_at)::int ELSE 0 END,
    last_at = now(),
    app_version = coalesce(excluded.app_version, a.app_version),
    device = coalesce(excluded.device, a.device),
    os_version = coalesce(excluded.os_version, a.os_version),
    last_screen = coalesce(excluded.last_screen, a.last_screen)
  -- Plus souvent ne dit rien de plus : la base n'écrit pas.
  WHERE a.last_at < now() - interval '20 seconds';

  DELETE FROM public.app_activity_days WHERE user_id = uid AND day < today - 400;
END $$;
REVOKE ALL ON FUNCTION public.app_ping(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.app_ping(TEXT, TEXT) TO authenticated;

-- 3. Lecture par l'admin -----------------------------------------------------------------------

-- Tous les comptes de l'app (sans ceux de l'admin), avec leur activité.
CREATE OR REPLACE FUNCTION public.admin_app_users()
RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
WITH users AS (
  SELECT u.id, u.email, u.created_at, u.last_sign_in_at, u.email_confirmed_at,
    coalesce(u.raw_app_meta_data->>'provider', 'email') AS provider,
    coalesce(u.banned_until > now(), false) OR coalesce(u.raw_user_meta_data->>'banned' = 'true', false) OR coalesce(p.is_banned, false) AS banned,
    coalesce(nullif(btrim(p.display_name), ''), u.raw_user_meta_data->>'display_name', u.raw_user_meta_data->>'full_name') AS name,
    coalesce(nullif(p.avatar_url, ''), u.raw_user_meta_data->>'avatar_url') AS avatar,
    p.favorite_terroir, p.role_title, coalesce(cardinality(p.cooked_recipe_ids), 0) AS cooked, p.updated_at AS profile_at
  FROM auth.users u
  LEFT JOIN public.profiles p ON p.id = u.id
  WHERE NOT EXISTS (SELECT 1 FROM public.admins a WHERE a.user_id = u.id)
)
SELECT coalesce(jsonb_agg(jsonb_build_object(
  'id', u.id, 'email', u.email, 'name', u.name, 'avatar', u.avatar, 'created_at', u.created_at,
  'provider', u.provider, 'confirmed', u.email_confirmed_at IS NOT NULL, 'banned', u.banned,
  'last_sign_in_at', u.last_sign_in_at, 'terroir', u.favorite_terroir, 'role_title', u.role_title,
  'theme', (SELECT theme_mode FROM public.user_preferences WHERE user_id = u.id),
  'synced_at', greatest(u.profile_at, (SELECT updated_at FROM public.user_preferences WHERE user_id = u.id)),
  'app', (SELECT jsonb_build_object(
      'first_seen_at', min(d.first_at), 'last_seen_at', max(d.last_at),
      'days_7', count(*) FILTER (WHERE d.day > current_date - 7),
      'days_30', count(*) FILTER (WHERE d.day > current_date - 30),
      'opens_30', coalesce(sum(d.opens) FILTER (WHERE d.day > current_date - 30), 0),
      'seconds_30', coalesce(sum(d.seconds) FILTER (WHERE d.day > current_date - 30), 0))
    FROM public.app_activity_days d WHERE d.user_id = u.id HAVING count(*) > 0),
  'latest', (SELECT jsonb_build_object('version', d.app_version, 'device', d.device, 'os', d.os_version, 'screen', d.last_screen)
    FROM public.app_activity_days d WHERE d.user_id = u.id ORDER BY d.last_at DESC LIMIT 1),
  -- La session de l'app d'abord : un compte n'en a qu'une à la fois (migration 21).
  'session', (SELECT jsonb_build_object(
      'since', s.created_at, 'seen_at', s.updated_at, 'app', public.is_app_user_agent(s.user_agent),
      'version', substring(s.user_agent FROM '^Kokot/(\S+)'), 'device', substring(s.user_agent FROM '^Kokot/\S+ \((.+)\)$'))
    FROM auth.sessions s WHERE s.user_id = u.id
    ORDER BY public.is_app_user_agent(s.user_agent) DESC, s.updated_at DESC NULLS LAST LIMIT 1),
  'sign_ins_30', (SELECT count(*) FROM public.user_sign_ins i WHERE i.user_id = u.id AND i.at > now() - interval '30 days'),
  'counts', jsonb_build_object(
      'favorites', (SELECT count(*) FROM public.user_favorites WHERE user_id = u.id),
      'cooked', u.cooked,
      'shopping', (SELECT count(*) FROM public.user_shopping_items WHERE user_id = u.id AND archived_at IS NULL),
      'reviews', (SELECT count(*) FROM public.reviews WHERE user_id = u.id),
      'posts', (SELECT count(*) FROM public.community_posts WHERE author_id = u.id),
      'comments', (SELECT count(*) FROM public.post_comments WHERE author_id = u.id),
      'reactions', (SELECT count(*) FROM public.post_reactions WHERE user_id = u.id),
      'ai', (SELECT count(*) FROM public.ai_chef_conversations WHERE user_id = u.id),
      'bugs', (SELECT count(*) FROM public.bug_reports WHERE user_id = u.id),
      'suggestions', (SELECT count(*) FROM public.dish_suggestions WHERE user_id = u.id)),
  -- Le dernier geste de la personne elle-même (les réglages synchronisés n'en sont pas un).
  'last_action', (SELECT jsonb_build_object('at', t.at, 'kind', t.kind) FROM (
      SELECT max(created_at) AS at, 'favorite' AS kind FROM public.user_favorites WHERE user_id = u.id
      UNION ALL SELECT max(greatest(created_at, updated_at)), 'shopping' FROM public.user_shopping_items WHERE user_id = u.id
      -- reviews.updated_at vient de la migration 23 : la base de dev peut ne pas l'avoir.
      UNION ALL SELECT max(coalesce((to_jsonb(v)->>'updated_at')::timestamptz, v.created_at)), 'review' FROM public.reviews v WHERE v.user_id = u.id
      UNION ALL SELECT max(created_at), 'post' FROM public.community_posts WHERE author_id = u.id
      UNION ALL SELECT max(created_at), 'comment' FROM public.post_comments WHERE author_id = u.id
      UNION ALL SELECT max(created_at), 'reaction' FROM public.post_reactions WHERE user_id = u.id
      UNION ALL SELECT max(updated_at), 'ai' FROM public.ai_chef_conversations WHERE user_id = u.id
      UNION ALL SELECT max(created_at), 'bug' FROM public.bug_reports WHERE user_id = u.id
      UNION ALL SELECT max(created_at), 'suggestion' FROM public.dish_suggestions WHERE user_id = u.id
    ) t WHERE t.at IS NOT NULL ORDER BY t.at DESC LIMIT 1)
)), '[]')
FROM users u
$$;

-- L'historique d'un compte, du plus récent au plus ancien (100 événements au plus).
CREATE OR REPLACE FUNCTION public.admin_app_user_timeline(p_user UUID)
RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.at DESC), '[]') FROM (
  SELECT * FROM (
    SELECT u.created_at AS at, 'signup' AS kind, coalesce(u.raw_app_meta_data->>'provider', 'email') AS title, NULL::jsonb AS data
      FROM auth.users u WHERE u.id = p_user
    UNION ALL SELECT i.at, 'sign_in', i.device, jsonb_build_object('client', i.client, 'version', i.app_version)
      FROM public.user_sign_ins i WHERE i.user_id = p_user
    UNION ALL SELECT c.closed_at, 'replaced', nullif(c.device, ''), NULL
      FROM public.closed_app_sessions c WHERE c.user_id = p_user
    UNION ALL SELECT d.last_at, 'app_day', d.device, jsonb_build_object('first_at', d.first_at, 'opens', d.opens, 'seconds', d.seconds,
        'version', d.app_version, 'os', d.os_version, 'screen', d.last_screen)
      FROM public.app_activity_days d WHERE d.user_id = p_user
    UNION ALL SELECT f.created_at, 'favorite', coalesce(r.name, f.recipe_id), jsonb_build_object('recipe', f.recipe_id)
      FROM public.user_favorites f LEFT JOIN public.recipes r ON r.id = f.recipe_id WHERE f.user_id = p_user
    UNION ALL SELECT max(s.created_at), 'shopping', NULL, jsonb_build_object('count', count(*))
      FROM public.user_shopping_items s WHERE s.user_id = p_user GROUP BY s.created_at::date
    UNION ALL SELECT coalesce((to_jsonb(v)->>'updated_at')::timestamptz, v.created_at), 'review', coalesce(r.name, v.recipe_id), jsonb_build_object('rating', v.rating)
      FROM public.reviews v LEFT JOIN public.recipes r ON r.id = v.recipe_id WHERE v.user_id = p_user
    UNION ALL SELECT p.created_at, 'post', left(p.content, 140), NULL
      FROM public.community_posts p WHERE p.author_id = p_user
    UNION ALL SELECT c.created_at, 'comment', left(c.content, 140), NULL
      FROM public.post_comments c WHERE c.author_id = p_user
    UNION ALL SELECT x.created_at, 'reaction', x.reaction, NULL
      FROM public.post_reactions x WHERE x.user_id = p_user
    UNION ALL SELECT a.updated_at, 'ai', a.title,
        jsonb_build_object('messages', CASE WHEN jsonb_typeof(a.messages) = 'array' THEN jsonb_array_length(a.messages) END)
      FROM public.ai_chef_conversations a WHERE a.user_id = p_user
    UNION ALL SELECT b.created_at, 'bug', b.title, jsonb_build_object('status', b.status)
      FROM public.bug_reports b WHERE b.user_id = p_user
    UNION ALL SELECT s.created_at, 'suggestion', s.dish_name, jsonb_build_object('status', s.status)
      FROM public.dish_suggestions s WHERE s.user_id = p_user
  ) all_events
  WHERE at IS NOT NULL
  ORDER BY at DESC
  LIMIT 100
) e
$$;

REVOKE ALL ON FUNCTION public.admin_app_users(), public.admin_app_user_timeline(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_app_users(), public.admin_app_user_timeline(UUID) TO service_role;
