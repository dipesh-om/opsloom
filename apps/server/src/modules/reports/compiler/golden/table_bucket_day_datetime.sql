select ("r"."scheduled_at" at time zone 'Asia/Kolkata')::date as "day",
       count(*) as "orders",
       count(*) as "__n"
  from "data_acme"."orders" as "r"
 where "r"."archived_at" is null
 group by ("r"."scheduled_at" at time zone 'Asia/Kolkata')::date
