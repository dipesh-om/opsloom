select nullif("r"."status", '') as "status",
       avg("r"."amount") as "avg_amount",
       sum("r"."amount") as "avg_amount__s",
       count("r"."amount") as "avg_amount__n",
       count(*) as "__n"
  from "data_acme"."orders" as "r"
 where "r"."archived_at" is null
 group by nullif("r"."status", '')
