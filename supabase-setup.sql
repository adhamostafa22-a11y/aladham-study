create table if not exists public.site_content (
  storage_key text primary key check (
    storage_key in (
      'aladham_teachers_v2',
      'aladham_lives_v2',
      'aladham_assessments_v2',
      'aladham_books_v2',
      'aladham_custom_lessons_v2',
      'aladham_site_config_v2'
    )
  ),
  value jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.site_content enable row level security;

grant select on public.site_content to anon, authenticated;
grant insert, update on public.site_content to authenticated;

drop policy if exists "Public can read site content" on public.site_content;
create policy "Public can read site content"
  on public.site_content for select
  to anon, authenticated
  using (true);

create table if not exists public.site_admins (
  user_id uuid primary key references auth.users (id) on delete cascade
);

alter table public.site_admins enable row level security;
grant select on public.site_admins to authenticated;

drop policy if exists "Admins can read their own access" on public.site_admins;
create policy "Admins can read their own access"
  on public.site_admins for select
  to authenticated
  using (user_id = auth.uid());

drop policy if exists "Admins can insert site content" on public.site_content;
create policy "Admins can insert site content"
  on public.site_content for insert
  to authenticated
  with check (
    exists (
      select 1
      from public.site_admins
      where site_admins.user_id = auth.uid()
    )
  );

drop policy if exists "Admins can update site content" on public.site_content;
create policy "Admins can update site content"
  on public.site_content for update
  to authenticated
  using (
    exists (
      select 1
      from public.site_admins
      where site_admins.user_id = auth.uid()
    )
  )
  with check (
    exists (
      select 1
      from public.site_admins
      where site_admins.user_id = auth.uid()
    )
  );

insert into storage.buckets (
  id,
  name,
  public,
  file_size_limit,
  allowed_mime_types
)
values (
  'site-videos',
  'site-videos',
  true,
  52428800,
  null
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Admins can upload site videos" on storage.objects;
create policy "Admins can upload site videos"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'site-videos'
    and exists (
      select 1
      from public.site_admins
      where site_admins.user_id = auth.uid()
    )
  );

drop policy if exists "Admins can update site videos" on storage.objects;
create policy "Admins can update site videos"
  on storage.objects for update
  to authenticated
  using (
    bucket_id = 'site-videos'
    and exists (
      select 1
      from public.site_admins
      where site_admins.user_id = auth.uid()
    )
  )
  with check (
    bucket_id = 'site-videos'
    and exists (
      select 1
      from public.site_admins
      where site_admins.user_id = auth.uid()
    )
  );

drop policy if exists "Admins can delete site videos" on storage.objects;
create policy "Admins can delete site videos"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'site-videos'
    and exists (
      select 1
      from public.site_admins
      where site_admins.user_id = auth.uid()
    )
  );

-- After creating the admin account in Supabase Authentication > Users,
-- replace the email below and run this statement to grant admin access.
insert into public.site_admins (user_id)
select id
from auth.users
where lower(email) = lower('YOUR_ADMIN_EMAIL')
on conflict (user_id) do nothing;
