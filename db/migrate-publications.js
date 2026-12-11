// db/migrate-publications.js
// Research & Publications: one table for research papers, SLNA Journal
// issues, newsletters and annual reports.
//
// Adds the "publications" table (never changes existing data). Safe to run
// more than once.
//
// Dry run (default): does it inside a transaction, then rolls back.
//   node db/migrate-publications.js
// Apply:
//   node db/migrate-publications.js --apply

const pool = require('./pool');

const APPLY = process.argv.includes('--apply');

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS public.publications
  (
      id serial NOT NULL,
      -- research | journal | newsletter | annual_report | guideline
      type character varying(20) NOT NULL,
      title character varying(300) NOT NULL,
      -- Journal: "Volume 5, Issue 2"; newsletter: "January 2027";
      -- annual report: the report year, e.g. "2025" or "2024/25".
      issue_label character varying(120),
      published_on date NOT NULL DEFAULT CURRENT_DATE,
      -- Description, summary, or a research paper's abstract.
      description text,
      -- Research papers only.
      authors character varying(500),
      research_type character varying(60),
      keywords character varying(300),
      published_in character varying(200),
      external_url character varying(500),
      -- Research papers: why SLNA may publish it (see RIGHTS in
      -- routes/publications.js): slna_original | open_access | permission | link_only.
      rights_basis character varying(30),
      -- Files (public R2 bucket, stored as /uploads/<key>).
      pdf_url character varying(500),
      pdf_name character varying(255),
      pdf_size integer,
      cover_url character varying(500),
      -- Guidelines: optional Word attachments shown with the guideline: the
      -- abstract template and the author declaration form.
      template_url character varying(500),
      template_name character varying(255),
      template_size integer,
      declaration_url character varying(500),
      declaration_name character varying(255),
      declaration_size integer,
      is_published boolean NOT NULL DEFAULT true,
      created_by bigint,
      created_at timestamp with time zone NOT NULL DEFAULT now(),
      updated_at timestamp with time zone NOT NULL DEFAULT now(),
      CONSTRAINT publications_pkey PRIMARY KEY (id),
      CONSTRAINT publications_type_check CHECK (type::text = ANY (ARRAY['research', 'journal', 'newsletter', 'annual_report', 'guideline']::text[])),
      -- Every item has a PDF, except a research paper may link out instead.
      CONSTRAINT publications_file_check CHECK (pdf_url IS NOT NULL OR (type = 'research' AND external_url IS NOT NULL))
  );

  CREATE INDEX IF NOT EXISTS publications_type_date_idx
    ON public.publications (type, published_on DESC, id DESC);

  -- Upgrades a table created by the first version of this migration
  -- (before guidelines and rights_basis). No-ops otherwise.
  ALTER TABLE public.publications ADD COLUMN IF NOT EXISTS rights_basis character varying(30);
  ALTER TABLE public.publications ADD COLUMN IF NOT EXISTS template_url character varying(500);
  ALTER TABLE public.publications ADD COLUMN IF NOT EXISTS template_name character varying(255);
  ALTER TABLE public.publications ADD COLUMN IF NOT EXISTS template_size integer;
  ALTER TABLE public.publications ADD COLUMN IF NOT EXISTS declaration_url character varying(500);
  ALTER TABLE public.publications ADD COLUMN IF NOT EXISTS declaration_name character varying(255);
  ALTER TABLE public.publications ADD COLUMN IF NOT EXISTS declaration_size integer;
  ALTER TABLE public.publications DROP CONSTRAINT IF EXISTS publications_type_check;
  ALTER TABLE public.publications ADD CONSTRAINT publications_type_check
    CHECK (type::text = ANY (ARRAY['research', 'journal', 'newsletter', 'annual_report', 'guideline']::text[]));
  ALTER TABLE public.publications DROP CONSTRAINT IF EXISTS publications_rights_check;
  ALTER TABLE public.publications ADD CONSTRAINT publications_rights_check
    CHECK (rights_basis IS NULL OR rights_basis::text = ANY (ARRAY['slna_original', 'open_access', 'permission', 'link_only']::text[]));
  -- A link-only paper never has a PDF on the site.
  ALTER TABLE public.publications DROP CONSTRAINT IF EXISTS publications_link_only_check;
  ALTER TABLE public.publications ADD CONSTRAINT publications_link_only_check
    CHECK (rights_basis IS DISTINCT FROM 'link_only' OR (pdf_url IS NULL AND external_url IS NOT NULL));
`;

async function main() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const before = (await client.query("SELECT to_regclass('public.publications') AS t")).rows[0].t;
    await client.query(SCHEMA_SQL);
    const count = (await client.query('SELECT count(*)::int AS n FROM public.publications')).rows[0].n;
    console.log(before ? 'publications table already existed.' : 'publications table created.');
    console.log(`Rows in publications: ${count}`);
    if (APPLY) {
      await client.query('COMMIT');
      console.log('Applied.');
    } else {
      await client.query('ROLLBACK');
      console.log('Dry run only, nothing was changed. Run again with --apply to apply.');
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Migration failed:', err.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

main();
