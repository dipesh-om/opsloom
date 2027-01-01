with w as (
  select ((date_trunc('day', now() at time zone 'Asia/Kolkata') - interval '34 days') at time zone 'Asia/Kolkata') as w0
),
h as (
  select wr.row_id,
         st.key        as state_key,
         rh.created_at as s,
         lead(rh.created_at) over (partition by wr.row_id order by rh.created_at, rh.id) as next_s,
         wr.status     as run_status,
         wr.completed_at as run_end
    from public.run_history rh
    join public.workflow_runs wr on wr.workspace_id = rh.workspace_id and wr.id = rh.run_id
    join public.states st        on st.workspace_id = rh.workspace_id and st.id = rh.to_state_id
   where rh.workspace_id = '0190a000-0000-7000-8000-000000000001'::uuid
     and wr.workspace_id = '0190a000-0000-7000-8000-000000000001'::uuid
     and wr.table_id = '9e20737e-e184-74d0-80f5-dc1daa37ab56'::uuid
     and wr.status_column_id = '5773cd2a-88a0-73d6-8c47-a38fd6c8fe99'::uuid
     and rh.to_state_id is not null
),
iv as (
  select row_id, state_key, s,
         case when run_status in ('cancelled', 'failed') then least(coalesce(next_s, run_end), run_end)
              else coalesce(next_s, now()) end as e
    from h
),
d as (
  select iv.row_id, iv.state_key, g.day::date as day,
         extract(epoch from
             least(iv.e, ((g.day::date + 1)::timestamp at time zone 'Asia/Kolkata'))
           - greatest(iv.s, (g.day::date::timestamp at time zone 'Asia/Kolkata'))) as seconds
    from iv
    cross join w
    cross join lateral generate_series(
           (greatest(iv.s, w.w0) at time zone 'Asia/Kolkata')::date::timestamp,
           ((iv.e - interval '1 microsecond') at time zone 'Asia/Kolkata')::date::timestamp,
           interval '1 day') as g(day)
   where iv.e > iv.s and iv.e > w.w0
)
select "d"."day" as "day",
       "r"."id" as "vehicle",
       nullif("r"."registration", '') as "registration",
       "r"."hub" as "hub",
       nullif("j1"."name", '') as "hub_name",
       nullif("r"."hub_code", '') as "hub_code",
       nullif("r"."city_code", '') as "city_code",
       (coalesce(sum("d"."seconds") filter (where "d"."state_key" = any(ARRAY['on_road']::text[])), 0))::numeric / 3600 as "on_road_hours",
       (coalesce(sum("d"."seconds") filter (where "d"."state_key" = any(ARRAY['reserved', 'on_road', 'temp_dropped']::text[])), 0))::numeric / 3600 as "available_hours",
       100 * ((coalesce(sum("d"."seconds") filter (where "d"."state_key" = any(ARRAY['on_road']::text[])), 0))::numeric / 3600)::numeric / nullif((coalesce(sum("d"."seconds") filter (where "d"."state_key" = any(ARRAY['reserved', 'on_road', 'temp_dropped']::text[])), 0))::numeric / 3600, 0) as "utilisation",
       count(*) as "__n"
  from d
  join "data_acme"."vehicles" as "r" on "r"."id" = "d"."row_id" and "r"."archived_at" is null
  left join "data_acme"."hubs" as "j1" on "j1"."id" = "r"."hub" and "j1"."archived_at" is null
 group by "d"."day", "r"."id", nullif("r"."registration", ''), "r"."hub", nullif("j1"."name", ''), nullif("r"."hub_code", ''), nullif("r"."city_code", '')
