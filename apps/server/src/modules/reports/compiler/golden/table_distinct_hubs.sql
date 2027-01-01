select nullif("r"."status", '') as "status",
       count(distinct "r"."hub") as "hubs",
       count(*) as "__n"
  from "data_acme"."orders" as "r"
 where "r"."archived_at" is null
 group by nullif("r"."status", '')
