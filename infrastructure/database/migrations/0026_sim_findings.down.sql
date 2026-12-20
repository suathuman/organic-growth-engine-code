DO $$ BEGIN EXECUTE regexp_replace(pg_get_functiondef('oge.brief_guard()'::regprocedure), 'IF k = ''experiment'' AND NOT EXISTS[^\n]*\n\s*', ''); END $$;
-- AU market row is kept (other rows may reference it)
