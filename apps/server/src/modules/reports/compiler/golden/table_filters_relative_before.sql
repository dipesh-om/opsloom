select nullif("r"."status", '') as "status",
       count(*) as "orders",
       count(*) as "__n"
  from "data_acme"."orders" as "r"
 where "r"."archived_at" is null
   and ("r"."placed_on" < (date_trunc('day', now() at time zone 'Asia/Kolkata'))::date)
   and ("r"."scheduled_at" < (date_trunc('month', now() at time zone 'Asia/Kolkata') + interval '1 month') at time zone 'Asia/Kolkata')
 group by nullif("r"."status", '')
