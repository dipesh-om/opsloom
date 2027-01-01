select nullif("j1"."name", '') as "hub_name",
       nullif("j2"."name", '') as "city_name",
       count(*) as "orders",
       count(*) as "__n"
  from "data_acme"."orders" as "r"
  left join "data_acme"."hubs" as "j1" on "j1"."id" = "r"."hub" and "j1"."archived_at" is null
  left join "data_acme"."cities" as "j2" on "j2"."id" = "j1"."city" and "j2"."archived_at" is null
 where "r"."archived_at" is null
 group by nullif("j1"."name", ''), nullif("j2"."name", '')
