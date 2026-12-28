-- ==============================================================================
-- Migration 25 : statistiques du site, dates choisies et détail des appareils
-- ==============================================================================
-- À appliquer AVANT de publier le site (mesure.js, api/lieu.mjs) et l'admin qui s'en servent.
-- L'ancien mesure.js continue de fonctionner : les nouveaux champs sont facultatifs.
--
-- 1. Chaque mesure garde aussi la ville et la région (déduites par Vercel de l'adresse IP, qui
--    n'est toujours pas enregistrée), le système et sa version, le modèle de l'appareil, la taille
--    d'écran et la langue du navigateur.
-- 2. site_stats_range compte du jour p_from au jour p_to inclus et les compare aux jours d'avant ;
--    elle renvoie aussi le journal des visites (une ligne par personne et par jour).
--    site_stats (les N derniers jours) passe désormais par elle.

ALTER TABLE public.site_events
  ADD COLUMN IF NOT EXISTS region TEXT,
  ADD COLUMN IF NOT EXISTS city TEXT,
  ADD COLUMN IF NOT EXISTS os TEXT,
  ADD COLUMN IF NOT EXISTS os_version TEXT,
  ADD COLUMN IF NOT EXISTS model TEXT,
  ADD COLUMN IF NOT EXISTS screen TEXT,
  ADD COLUMN IF NOT EXISTS lang TEXT;

-- Une nouvelle signature à côté de l'ancienne rendrait l'appel ambigu pour l'API.
DROP FUNCTION IF EXISTS public.site_event(TEXT, TEXT, TEXT, REAL, REAL, REAL, REAL, REAL);

CREATE OR REPLACE FUNCTION public.site_event(
  p_kind TEXT, p_path TEXT, p_source TEXT DEFAULT NULL,
  p_lcp REAL DEFAULT NULL, p_inp REAL DEFAULT NULL, p_cls REAL DEFAULT NULL, p_fcp REAL DEFAULT NULL, p_ttfb REAL DEFAULT NULL,
  p_city TEXT DEFAULT NULL, p_region TEXT DEFAULT NULL, p_model TEXT DEFAULT NULL, p_os_version TEXT DEFAULT NULL,
  p_screen TEXT DEFAULT NULL, p_lang TEXT DEFAULT NULL
) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  h JSON := current_setting('request.headers', true)::json;
  ua TEXT := left(coalesce(h->>'user-agent', ''), 400);
  today DATE := (now() AT TIME ZONE 'UTC')::date;
  d public.site_day;
  who TEXT;
  src TEXT := lower(left(btrim(p_source), 80));
  v_os TEXT := CASE
    WHEN ua ~* 'iphone|ipod' THEN 'iOS'
    WHEN ua ~* 'ipad' THEN 'iPadOS'
    WHEN ua ~* 'android' THEN 'Android'
    WHEN ua ~* 'cros' THEN 'ChromeOS'
    WHEN ua ~* 'windows' THEN 'Windows'
    WHEN ua ~* 'macintosh|mac os x' THEN 'macOS'
    WHEN ua ~* 'linux' THEN 'Linux'
  END;
  -- Le navigateur donne la vraie version quand il le peut ; sinon on la lit dans l'identité du navigateur.
  v_version TEXT := CASE
    WHEN btrim(p_os_version) ~ '^[0-9]{1,3}(\.[0-9]{1,3}){0,2}$' THEN btrim(p_os_version)
    WHEN v_os = 'Android' THEN (regexp_match(ua, 'Android ([0-9]+(?:\.[0-9]+)?)'))[1]
    WHEN v_os IN ('iOS', 'iPadOS') THEN replace((regexp_match(ua, ' OS ([0-9]+(?:_[0-9]+)?)'))[1], '_', '.')
  END;
  -- Chrome sur Android cache le modèle (« K ») : il vient alors de mesure.js.
  v_model TEXT := coalesce(
    nullif(left(regexp_replace(btrim(p_model), '[^[:alnum:] ._+()-]', '', 'g'), 60), ''),
    nullif(nullif(regexp_replace((regexp_match(ua, 'Android [0-9.]+; ([^;)]+)'))[1], '\s+Build/.*$', ''), 'K'), 'wv'),
    CASE v_os WHEN 'iOS' THEN 'iPhone' WHEN 'iPadOS' THEN 'iPad' END
  );
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('view', 'download', 'speed') OR p_path IS NULL OR p_path !~ '^/' THEN RETURN; END IF;
  IF ua = '' OR ua ~* 'bot|crawl|spider|slurp|headless|lighthouse|pagespeed|facebookexternalhit|preview|monitor|python|curl|wget' THEN RETURN; END IF;

  INSERT INTO public.site_day AS s (day, salt, hits)
  VALUES (today, gen_random_uuid()::text || gen_random_uuid()::text, 1)
  ON CONFLICT (only_one) DO UPDATE SET
    hits = CASE WHEN s.day = today THEN s.hits + 1 ELSE 1 END,
    salt = CASE WHEN s.day = today THEN s.salt ELSE excluded.salt END,
    day = today
  RETURNING * INTO d;
  -- La clé est publique : ces plafonds empêchent de remplir la base.
  IF d.hits > 20000 THEN RETURN; END IF;
  IF d.hits = 1 THEN DELETE FROM public.site_events WHERE at < now() - interval '13 months'; END IF;

  who := left(encode(sha256(convert_to(
    d.salt || coalesce(h->>'cf-connecting-ip', split_part(h->>'x-forwarded-for', ',', 1), '') || ua, 'UTF8')), 'hex'), 20);
  IF (SELECT count(*) FROM public.site_events WHERE visitor = who) >= 300 THEN RETURN; END IF;

  INSERT INTO public.site_events (kind, path, visitor, source, country, device, browser, lcp, inp, cls, fcp, ttfb,
    region, city, os, os_version, model, screen, lang)
  VALUES (
    p_kind, left(p_path, 160), who,
    CASE
      WHEN src ~ '(^|\.)google\.' OR src LIKE 'com.google.%' THEN 'google'
      WHEN src ~ '(^|\.)(facebook\.com|fb\.me)$' OR src LIKE 'com.facebook.%' THEN 'facebook'
      WHEN src ~ '(^|\.)instagram\.com$' OR src = 'com.instagram.android' THEN 'instagram'
      WHEN src ~ '(^|\.)(whatsapp\.com|wa\.me)$' OR src LIKE 'com.whatsapp%' THEN 'whatsapp'
      ELSE nullif(regexp_replace(src, '^www\.', ''), '')
    END,
    CASE WHEN h->>'cf-ipcountry' ~ '^[A-Z]{2}$' AND h->>'cf-ipcountry' <> 'XX' THEN h->>'cf-ipcountry' END,
    CASE
      WHEN ua ~* 'ipad|tablet' OR (ua ~* 'android' AND ua !~* 'mobile') THEN 'tablet'
      WHEN ua ~* 'mobi|iphone|android' THEN 'phone'
      ELSE 'computer'
    END,
    CASE
      WHEN ua ~* 'fban|fbav|fb_iab' THEN 'Facebook'
      WHEN ua ~* 'instagram' THEN 'Instagram'
      WHEN ua ~* 'samsungbrowser' THEN 'Samsung Internet'
      WHEN ua ~* 'edg' THEN 'Edge'
      WHEN ua ~* 'opr/|opera' THEN 'Opera'
      WHEN ua ~* 'firefox|fxios' THEN 'Firefox'
      WHEN ua ~* 'chrome|crios' THEN 'Chrome'
      WHEN ua ~* 'safari' THEN 'Safari'
      ELSE 'Autre'
    END,
    CASE WHEN p_lcp BETWEEN 0 AND 60000 THEN p_lcp END,
    CASE WHEN p_inp BETWEEN 0 AND 60000 THEN p_inp END,
    CASE WHEN p_cls BETWEEN 0 AND 10 THEN p_cls END,
    CASE WHEN p_fcp BETWEEN 0 AND 60000 THEN p_fcp END,
    CASE WHEN p_ttfb BETWEEN 0 AND 60000 THEN p_ttfb END,
    CASE WHEN btrim(p_region) ~ '^[A-Z0-9]{1,3}$' THEN btrim(p_region) END,
    nullif(left(regexp_replace(btrim(p_city), '[[:cntrl:]<>]', '', 'g'), 80), ''),
    v_os,
    v_version,
    v_model,
    CASE WHEN btrim(p_screen) ~ '^[0-9]{2,5}x[0-9]{2,5}$' THEN btrim(p_screen) END,
    CASE WHEN btrim(p_lang) ~ '^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$' THEN btrim(p_lang) END
  );
END $$;

CREATE OR REPLACE FUNCTION public.site_stats_range(p_from DATE, p_to DATE, p_tz TEXT)
RETURNS JSONB
LANGUAGE sql STABLE SET search_path = ''
AS $$
WITH b AS (SELECT p_to - p_from + 1 AS days),
e AS (
  SELECT s.*, (s.at AT TIME ZONE p_tz)::date AS d, (s.at AT TIME ZONE p_tz)::date >= p_from AS cur
  FROM public.site_events s, b
  WHERE s.at >= ((p_from - b.days)::timestamp AT TIME ZONE p_tz)
    AND s.at < ((p_to + 1)::timestamp AT TIME ZONE p_tz)
),
people AS (
  SELECT visitor, cur, min(at) AS first_at, max(at) AS last_at,
    (array_agg(source ORDER BY at) FILTER (WHERE source IS NOT NULL))[1] AS source,
    count(*) FILTER (WHERE kind = 'view') AS views,
    array_agg(path ORDER BY at) FILTER (WHERE kind = 'view') AS paths,
    max(country) AS country, max(region) AS region, max(city) AS city, max(device) AS device, max(browser) AS browser,
    max(os) AS os, max(os_version) AS os_version, max(model) AS model, max(screen) AS screen, max(lang) AS lang,
    bool_or(kind = 'download') AS dl
  FROM e WHERE kind <> 'speed' GROUP BY visitor, cur
),
dims AS (
  SELECT x.dim, x.key, count(*) AS visitors, count(*) FILTER (WHERE p.dl) AS downloads,
    row_number() OVER (PARTITION BY x.dim ORDER BY count(*) DESC, x.key) AS rang
  FROM people p CROSS JOIN LATERAL (VALUES
    ('sources', p.source), ('countries', p.country), ('devices', p.device), ('browsers', p.browser),
    ('systems', p.os), ('models', p.model),
    ('cities', CASE WHEN p.city IS NOT NULL THEN coalesce(p.country, '') || '|' || p.city END)) x(dim, key)
  WHERE p.cur GROUP BY x.dim, x.key
),
new_accounts AS (
  SELECT (p.created_at AT TIME ZONE p_tz)::date >= p_from AS cur
  FROM public.profiles p, b
  WHERE p.created_at >= ((p_from - b.days)::timestamp AT TIME ZONE p_tz)
    AND p.created_at < ((p_to + 1)::timestamp AT TIME ZONE p_tz)
    AND NOT EXISTS (SELECT 1 FROM public.admins a WHERE a.user_id = p.id)
),
speed AS (
  SELECT e.d, e.path, e.device, x.metric, x.v,
    CASE WHEN x.v <= x.good THEN 'good' WHEN x.v <= x.poor THEN 'mid' ELSE 'bad' END AS mark
  FROM e CROSS JOIN LATERAL (VALUES
    ('lcp', e.lcp, 2500, 4000), ('inp', e.inp, 200, 500), ('cls', e.cls, 0.1, 0.25),
    ('fcp', e.fcp, 1800, 3000), ('ttfb', e.ttfb, 800, 1800)) x(metric, v, good, poor)
  WHERE e.cur AND e.kind = 'speed' AND x.v IS NOT NULL
)
SELECT jsonb_build_object(
  'since', (SELECT min(at) FROM public.site_events),
  'totals', (SELECT jsonb_object_agg(CASE WHEN c THEN 'current' ELSE 'previous' END, jsonb_build_object(
      'views', (SELECT count(*) FROM e WHERE kind = 'view' AND cur = c),
      'visitors', (SELECT count(*) FROM people WHERE cur = c),
      'downloads', (SELECT count(*) FROM people WHERE cur = c AND dl),
      'accounts', (SELECT count(*) FROM new_accounts WHERE cur = c)
    )) FROM (VALUES (true), (false)) t(c)),
  'daily', (SELECT jsonb_agg(jsonb_build_object('day', g.day::date, 'views', coalesce(n.views, 0), 'visitors', coalesce(n.visitors, 0), 'downloads', coalesce(n.downloads, 0), 'lcp', n.lcp) ORDER BY g.day)
    FROM generate_series(p_from, p_to, interval '1 day') g(day)
    LEFT JOIN (SELECT d, count(*) FILTER (WHERE kind = 'view') AS views, count(DISTINCT visitor) FILTER (WHERE kind <> 'speed') AS visitors,
        count(DISTINCT visitor) FILTER (WHERE kind = 'download') AS downloads,
        percentile_cont(0.75) WITHIN GROUP (ORDER BY lcp) AS lcp
      FROM e WHERE cur GROUP BY d) n ON n.d = g.day::date),
  'pages', (SELECT coalesce(jsonb_agg(to_jsonb(t)), '[]') FROM (
      SELECT path AS key, count(*) AS views, count(DISTINCT visitor) AS visitors
      FROM e WHERE cur AND kind = 'view' GROUP BY path ORDER BY 2 DESC, 1 LIMIT 30) t),
  'dims', (SELECT coalesce(jsonb_object_agg(dim, items), '{}') FROM (
      SELECT dim, jsonb_agg(jsonb_build_object('key', key, 'visitors', visitors, 'downloads', downloads) ORDER BY rang) AS items
      FROM dims WHERE rang <= 20 GROUP BY dim) t),
  'speed', (SELECT coalesce(jsonb_agg(to_jsonb(t)), '[]') FROM (
      SELECT metric, device, percentile_cont(0.75) WITHIN GROUP (ORDER BY v) AS p75, count(*) AS n,
        count(*) FILTER (WHERE mark = 'good') AS good, count(*) FILTER (WHERE mark = 'mid') AS mid, count(*) FILTER (WHERE mark = 'bad') AS bad
      FROM speed GROUP BY GROUPING SETS ((metric), (metric, device))) t),
  'slow_pages', (SELECT coalesce(jsonb_agg(to_jsonb(t)), '[]') FROM (
      SELECT path AS key, count(*) FILTER (WHERE metric = 'lcp') AS n,
        percentile_cont(0.75) WITHIN GROUP (ORDER BY v) FILTER (WHERE metric = 'lcp') AS lcp,
        percentile_cont(0.75) WITHIN GROUP (ORDER BY v) FILTER (WHERE metric = 'inp') AS inp,
        percentile_cont(0.75) WITHIN GROUP (ORDER BY v) FILTER (WHERE metric = 'cls') AS cls
      FROM speed GROUP BY path ORDER BY 3 DESC NULLS LAST LIMIT 30) t),
  -- Une ligne par personne et par jour (l'empreinte change chaque jour), les plus récentes d'abord.
  'visits', (SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY t.last_at DESC), '[]') FROM (
      SELECT left(visitor, 10) AS id, first_at, last_at, views, coalesce(paths, '{}') AS paths, dl AS downloaded, source,
        country, region, city, device, os, os_version, model, browser, screen, lang
      FROM people WHERE cur ORDER BY last_at DESC LIMIT 300) t)
)
$$;

-- Les p_days derniers jours, aujourd'hui compris : mêmes chiffres qu'avant la migration.
CREATE OR REPLACE FUNCTION public.site_stats(p_days INTEGER, p_tz TEXT)
RETURNS JSONB
LANGUAGE sql STABLE SET search_path = ''
AS $$
  SELECT public.site_stats_range((now() AT TIME ZONE p_tz)::date - p_days + 1, (now() AT TIME ZONE p_tz)::date, p_tz)
$$;

REVOKE ALL ON FUNCTION
  public.site_event(TEXT, TEXT, TEXT, REAL, REAL, REAL, REAL, REAL, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT),
  public.site_stats_range(DATE, DATE, TEXT)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.site_event(TEXT, TEXT, TEXT, REAL, REAL, REAL, REAL, REAL, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.site_stats_range(DATE, DATE, TEXT) TO service_role;
