ALTER TABLE public.compras
  ADD COLUMN IF NOT EXISTS conceptos_adicionales JSONB NOT NULL DEFAULT '{}'::jsonb;
