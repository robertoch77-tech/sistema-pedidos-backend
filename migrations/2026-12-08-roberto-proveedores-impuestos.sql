ALTER TABLE public.proveedores
  ADD COLUMN IF NOT EXISTS perc_iva_pct NUMERIC,
  ADD COLUMN IF NOT EXISTS perc_iibb_pct NUMERIC,
  ADD COLUMN IF NOT EXISTS perc_municipal_pct NUMERIC,
  ADD COLUMN IF NOT EXISTS ingresos_brutos TEXT,
  ADD COLUMN IF NOT EXISTS registro_municipal TEXT;
