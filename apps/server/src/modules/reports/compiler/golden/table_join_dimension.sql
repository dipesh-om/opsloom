select nullif("j1"."name", '') as "hub_name",
       count(*) as "orders",
       coalesce(sum("r"."amount"), 0) as "total",
       count(*) as "__n"
  from "data_acme"."orders" as "r"
  left join "data_acme"."hubs" as "j1" on "j1"."id" = "r"."hub" and "j1"."archived_at" is null
 where "r"."archived_at" is null
 group by nullif("j1"."name", '')
