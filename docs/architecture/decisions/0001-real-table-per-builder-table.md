# 0001. A real Postgres table per builder table

Status: accepted

## Decision

A real Postgres table per builder table, generated only by one DDL module (D1, D8). The physical names are readable: schema `data_<workspace key>`, table named by the table key, column named by the column key (deleted columns become `d_<hex>`). The original frozen names (`data_<workspace uuid hex>.t_<hex>`, `c_<hex>`) are **superseded 2026-10-03** by readable physical names (internal).

## Reason

Native indexes, constraints and planner at 1M rows; one module owns every generated identifier, so identifiers are always quoted and values always parameters. Names are read from stored metadata, never recomputed from an id.
