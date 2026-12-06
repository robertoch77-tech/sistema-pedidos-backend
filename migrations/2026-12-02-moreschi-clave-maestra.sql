BEGIN;
CREATE TABLE IF NOT EXISTS public.ivan_moreschi_clave_maestra (
  mayorista_id bigint PRIMARY KEY REFERENCES public.mayoristas(id) CHECK (mayorista_id = 23),
  cifrada bytea NOT NULL
);
ALTER TABLE public.ivan_moreschi_clave_maestra ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ivan_moreschi_clave_maestra FROM PUBLIC;
DO $$
DECLARE rol text;
BEGIN
  FOR rol IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated') LOOP
    EXECUTE format('REVOKE ALL ON public.ivan_moreschi_clave_maestra FROM %I',rol);
  END LOOP;
END $$;
COMMIT;
