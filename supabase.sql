-- =====================================================================
-- SQL Setup untuk Supabase: To You, 2000 Years From Now
-- Jalankan seluruh script ini di Supabase Dashboard > SQL Editor > New query
-- =====================================================================

create table if not exists public.users (
  id text primary key,
  name text not null,
  device_id text not null unique,
  created_at timestamptz not null default now()
);

create table if not exists public.photos (
  id uuid primary key default gen_random_uuid(),
  user_id text not null references public.users(id) on delete cascade,
  user_name text not null,
  shot_number int not null check (shot_number between 1 and 10),
  filter_label text not null default 'Original',
  image_url text not null,
  storage_path text,
  created_at timestamptz not null default now()
);

alter table public.users enable row level security;
alter table public.photos enable row level security;

drop policy if exists "Public read users" on public.users;
create policy "Public read users" on public.users for select using (true);
drop policy if exists "Public insert users" on public.users;
create policy "Public insert users" on public.users for insert with check (true);

drop policy if exists "Public read photos" on public.photos;
create policy "Public read photos" on public.photos for select using (true);
drop policy if exists "Public insert photos" on public.photos;
create policy "Public insert photos" on public.photos for insert with check (true);
drop policy if exists "Public delete photos" on public.photos;
create policy "Public delete photos" on public.photos for delete using (true);

-- Aktifkan Realtime pada tabel photos (aman dijalankan ulang)
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'photos'
  ) then
    alter publication supabase_realtime add table public.photos;
  end if;
end $$;

insert into storage.buckets (id, name, public)
values ('album-photos', 'album-photos', true)
on conflict (id) do nothing;

drop policy if exists "Public read album-photos" on storage.objects;
create policy "Public read album-photos" on storage.objects
  for select using (bucket_id = 'album-photos');

drop policy if exists "Public upload album-photos" on storage.objects;
create policy "Public upload album-photos" on storage.objects
  for insert with check (bucket_id = 'album-photos');

drop policy if exists "Public delete album-photos" on storage.objects;
create policy "Public delete album-photos" on storage.objects
  for delete using (bucket_id = 'album-photos');

-- 6. Pastikan event DELETE Realtime mengirim data baris lengkap (untuk hapus langsung dari Dashboard)
alter table public.photos replica identity full;
