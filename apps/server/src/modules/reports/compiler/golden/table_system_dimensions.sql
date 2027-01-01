select "r"."id" as "row",
       "r"."row_no" as "number",
       "r"."created_by" as "creator",
       count(*) as "orders",
       count(*) as "__n"
  from "data_acme"."orders" as "r"
 where "r"."archived_at" is null
 group by "r"."id", "r"."row_no", "r"."created_by"
