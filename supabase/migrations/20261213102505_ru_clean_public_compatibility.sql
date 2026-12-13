-- Fresh RU only. Apply in one transaction after schema.sql, with external
-- traffic closed and SET LOCAL mprof.ru_clean_install = 'on'.
DO $$
BEGIN
  IF current_setting('mprof.ru_clean_install', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'RU clean compatibility requires explicit clean-install mode';
  END IF;
END;
$$;

LOCK TABLE auth.users, public.calculations, public.products, public.subscriptions
  IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT FROM auth.users)
    OR EXISTS (SELECT FROM public.products)
    OR EXISTS (SELECT FROM public.calculations)
    OR EXISTS (SELECT FROM public.subscriptions) THEN
    RAISE EXCEPTION 'RU clean compatibility requires an empty database';
  END IF;
END;
$$;

-- Legacy relation exists in Frankfurt but has no rows or application consumers.
CREATE TABLE public.api_keys (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  ozon_client_id text,
  ozon_api_key text,
  wb_api_key text,
  updated_at timestamptz DEFAULT now()
);

ALTER TABLE public.api_keys ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.api_keys FROM PUBLIC, anon, authenticated, service_role, authenticator;

-- Keep the existing stricter ownership, mode and marketplace checks.
-- Active RPCs supply every monetary field.
ALTER TABLE public.calculations
  ADD COLUMN cost_price numeric,
  ALTER COLUMN revenue DROP DEFAULT,
  ALTER COLUMN commission DROP DEFAULT,
  ALTER COLUMN logistics DROP DEFAULT,
  ALTER COLUMN ads DROP DEFAULT,
  ALTER COLUMN storage DROP DEFAULT,
  ALTER COLUMN tax DROP DEFAULT,
  ALTER COLUMN other_expenses DROP DEFAULT,
  ALTER COLUMN total_expenses DROP DEFAULT,
  ALTER COLUMN profit DROP DEFAULT,
  ALTER COLUMN margin DROP DEFAULT;

-- The canonical SKU unique index remains in place. The raw-SKU unique
-- index also serves lookups covered by Frankfurt's redundant plain index.
ALTER TABLE public.products
  ALTER COLUMN sku SET NOT NULL,
  ALTER COLUMN cost_price TYPE numeric(12,2),
  ALTER COLUMN cost_price DROP DEFAULT;

CREATE UNIQUE INDEX idx_products_unique_user_sku ON public.products (user_id, sku);
