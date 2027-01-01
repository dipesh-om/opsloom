select date_trunc('week', "r"."placed_on"::timestamp)::date as "week",
       count(*) as "orders",
       count(*) as "__n"
  from "data_acme"."orders" as "r"
 where "r"."archived_at" is null
 group by date_trunc('week', "r"."placed_on"::timestamp)::date
