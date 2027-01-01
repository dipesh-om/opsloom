select nullif("r"."status", '') as "status",
       min("r"."placed_on") as "first_placed",
       max("r"."placed_on") as "last_placed",
       count(*) as "__n"
  from "data_acme"."orders" as "r"
 where "r"."archived_at" is null
 group by nullif("r"."status", '')
