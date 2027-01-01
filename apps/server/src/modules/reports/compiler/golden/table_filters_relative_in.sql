select nullif("r"."status", '') as "status",
       count(*) as "orders",
       count(*) as "__n"
  from "data_acme"."orders" as "r"
 where "r"."archived_at" is null
   and (("r"."status" = any(ARRAY['open', 'held']::text[]::text[])))
   and (("r"."placed_on" >= (date_trunc('day', now() at time zone 'Asia/Kolkata') - interval '6 days')::date and "r"."placed_on" < (date_trunc('day', now() at time zone 'Asia/Kolkata') + interval '1 day')::date))
   and (("r"."scheduled_at" >= (date_trunc('month', now() at time zone 'Asia/Kolkata')) at time zone 'Asia/Kolkata' and "r"."scheduled_at" <= '2026-12-31T00:00:00Z'::timestamptz))
 group by nullif("r"."status", '')
