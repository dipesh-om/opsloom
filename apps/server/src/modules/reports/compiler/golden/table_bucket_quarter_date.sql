select date_trunc('quarter', "r"."placed_on"::timestamp)::date as "quarter",
       count(*) as "orders",
       count(*) as "__n"
  from "data_acme"."orders" as "r"
 where "r"."archived_at" is null
 group by date_trunc('quarter', "r"."placed_on"::timestamp)::date
