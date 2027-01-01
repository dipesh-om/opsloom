select date_trunc('year', "r"."created_at" at time zone 'Asia/Kolkata')::date as "year",
       count(*) as "orders",
       count(*) as "__n"
  from "data_acme"."orders" as "r"
 where "r"."archived_at" is null
 group by date_trunc('year', "r"."created_at" at time zone 'Asia/Kolkata')::date
