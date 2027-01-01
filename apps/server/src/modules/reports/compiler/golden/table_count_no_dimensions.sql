select 1::smallint as "__k",
       count(*) as "orders",
       count(*) as "__n"
  from "data_acme"."orders" as "r"
 where "r"."archived_at" is null
