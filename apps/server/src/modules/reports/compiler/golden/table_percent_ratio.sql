select "r"."hub" as "hub",
       count(*) as "all_orders",
       count(*) filter (where (("r"."status" = any(ARRAY['open']::text[]::text[])))) as "open_orders",
       100 * (count(*) filter (where (("r"."status" = any(ARRAY['open']::text[]::text[])))))::numeric / nullif(count(*), 0) as "open_pct",
       count(*) as "__n"
  from "data_acme"."orders" as "r"
 where "r"."archived_at" is null
 group by "r"."hub"
