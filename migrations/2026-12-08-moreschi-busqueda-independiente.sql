BEGIN;
CREATE TABLE IF NOT EXISTS public.ivan_moreschi_busqueda_config (
  mayorista_id bigint PRIMARY KEY REFERENCES public.mayoristas(id) CHECK (mayorista_id = 23),
  habilitada boolean NOT NULL DEFAULT false
);
ALTER TABLE public.ivan_moreschi_busqueda_config ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ivan_moreschi_busqueda_config FROM PUBLIC;
DO $$
DECLARE rol text;
BEGIN
  FOR rol IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated') LOOP
    EXECUTE format('REVOKE ALL ON public.ivan_moreschi_busqueda_config FROM %I', rol);
  END LOOP;
END $$;
INSERT INTO public.ivan_moreschi_busqueda_config (mayorista_id, habilitada)
SELECT mayorista_id, COALESCE(busqueda_rapida, false)
FROM public.ivan_moreschi_clave_maestra WHERE mayorista_id=23
ON CONFLICT (mayorista_id) DO NOTHING;
COMMIT;
