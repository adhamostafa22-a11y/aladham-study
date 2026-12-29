create table if not exists public.site_content (
  storage_key text primary key check (
    storage_key in (
      'aladham_teachers_v2',
      'aladham_lives_v2',
      'aladham_assessments_v2',
      'aladham_books_v2',
      'aladham_custom_lessons_v2',
      'aladham_site_config_v2',
      'aladham_students_v2',
      'aladham_cheating_v2',
      'aladham_enforcements_v2',
      'aladham_suggestions_v2',
      'aladham_forum_v2',
      'aladham_notifications_v2',
      'aladham_accumulations_v2',
      'aladham_video_interactions_v1',
      'aladham_read_notifs_v2'
    )
  ),
  value jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.site_content
  drop constraint if exists site_content_storage_key_check;

alter table public.site_content
  add constraint site_content_storage_key_check
  check (
    storage_key in (
      'aladham_teachers_v2',
      'aladham_lives_v2',
      'aladham_assessments_v2',
      'aladham_books_v2',
      'aladham_custom_lessons_v2',
      'aladham_site_config_v2',
      'aladham_students_v2',
      'aladham_cheating_v2',
      'aladham_enforcements_v2',
      'aladham_suggestions_v2',
      'aladham_forum_v2',
      'aladham_notifications_v2',
      'aladham_accumulations_v2',
      'aladham_video_interactions_v1',
      'aladham_read_notifs_v2'
    )
  );

create table if not exists public.site_admins (
  user_id uuid primary key references auth.users (id) on delete cascade
);

alter table public.site_content enable row level security;

grant select on public.site_content to anon, authenticated;
grant insert, update on public.site_content to authenticated;
grant insert, update on public.site_content to anon;

drop policy if exists "Public can read site content" on public.site_content;
create policy "Public can read site content"
  on public.site_content for select
  to anon, authenticated
  using (
    storage_key in (
      'aladham_teachers_v2',
      'aladham_lives_v2',
      'aladham_assessments_v2',
      'aladham_books_v2',
      'aladham_custom_lessons_v2',
      'aladham_site_config_v2',
      'aladham_notifications_v2',
      'aladham_forum_v2',
      'aladham_suggestions_v2'
    )
  );

drop policy if exists "Students can sync shared app state" on public.site_content;
create policy "Students can sync shared app state"
  on public.site_content for insert
  to anon
  with check (
    storage_key in ('aladham_forum_v2', 'aladham_suggestions_v2')
  );

drop policy if exists "Students can update shared app state" on public.site_content;
create policy "Students can update shared app state"
  on public.site_content for update
  to anon
  using (
    storage_key in ('aladham_forum_v2', 'aladham_suggestions_v2')
  )
  with check (
    storage_key in ('aladham_forum_v2', 'aladham_suggestions_v2')
  );

drop policy if exists "Admins can read all site state" on public.site_content;
create policy "Admins can read all site state"
  on public.site_content for select
  to authenticated
  using (
    exists (
      select 1
      from public.site_admins
      where site_admins.user_id = auth.uid()
    )
  );

create table if not exists public.site_admin_events (
  id text primary key,
  event_type text not null check (
    event_type in ('student_registered', 'cheat_detected', 'qr_scanned')
  ),
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

alter table public.site_admin_events enable row level security;
grant insert on public.site_admin_events to anon, authenticated;
grant select on public.site_admin_events to authenticated;

drop policy if exists "Anyone can report site activity" on public.site_admin_events;
create policy "Anyone can report site activity"
  on public.site_admin_events for insert
  to anon, authenticated
  with check (
    jsonb_typeof(payload) = 'object'
    and octet_length(payload::text) <= 4096
  );

drop policy if exists "Admins can read site activity" on public.site_admin_events;
create policy "Admins can read site activity"
  on public.site_admin_events for select
  to authenticated
  using (
    exists (
      select 1
      from public.site_admins
      where site_admins.user_id = auth.uid()
    )
  );

-- Remove legacy rows that may contain student passwords from the earlier
-- shared key/value table. Device-local student records are not affected.
delete from public.site_content
where storage_key in (
  'aladham_students_v2',
  'aladham_cheating_v2',
  'aladham_enforcements_v2',
  'aladham_read_notifs_v2'
);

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

insert into storage.buckets (
  id,
  name,
  public,
  file_size_limit,
  allowed_mime_types
)
values (
  'site-pdfs',
  'site-pdfs',
  true,
  26214400,
  array['application/pdf']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Admins can upload site PDFs" on storage.objects;
create policy "Admins can upload site PDFs"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'site-pdfs'
    and exists (
      select 1
      from public.site_admins
      where site_admins.user_id = auth.uid()
    )
  );

drop policy if exists "Admins can update site PDFs" on storage.objects;
create policy "Admins can update site PDFs"
  on storage.objects for update
  to authenticated
  using (
    bucket_id = 'site-pdfs'
    and exists (
      select 1
      from public.site_admins
      where site_admins.user_id = auth.uid()
    )
  )
  with check (
    bucket_id = 'site-pdfs'
    and exists (
      select 1
      from public.site_admins
      where site_admins.user_id = auth.uid()
    )
  );

drop policy if exists "Admins can delete site PDFs" on storage.objects;
create policy "Admins can delete site PDFs"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'site-pdfs'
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
