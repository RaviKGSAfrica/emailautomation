-- Require authentication: remove anon dev access, ensure authenticated policies exist.
-- Run AFTER creating at least one user in Supabase Auth, or the portal will be inaccessible.

do $$
declare t text;
begin
  foreach t in array array['leads','email_threads','email_messages','quotations','audits','thread_notes'] loop
    -- Drop permissive anon policies
    execute format('drop policy if exists "anon dev access %I" on public.%I', t, t);
    execute format('drop policy if exists "anon dev read %I" on public.%I', t, t);

    -- Ensure authenticated full access
    execute format('drop policy if exists "authenticated full access %I" on public.%I', t, t);
    execute format(
      'create policy "authenticated full access %I" on public.%I for all to authenticated using (true) with check (true)',
      t, t
    );

    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;

-- quote_events: replace anon read with authenticated read
drop policy if exists "anon dev read quote_events" on public.quote_events;
drop policy if exists "authenticated read quote_events" on public.quote_events;
create policy "authenticated read quote_events" on public.quote_events
  for select to authenticated using (true);
alter table public.quote_events enable row level security;
