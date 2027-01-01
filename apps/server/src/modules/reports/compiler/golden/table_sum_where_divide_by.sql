select nullif("r"."status", '') as "status",
       (coalesce(sum("r"."weight_secs") filter (where (("r"."status" = any(ARRAY['open', 'held']::text[]::text[])))), 0))::numeric / 3600 as "hours",
       count(*) as "__n"
  from "data_acme"."orders" as "r"
 where "r"."archived_at" is null
 group by nullif("r"."status", '')
