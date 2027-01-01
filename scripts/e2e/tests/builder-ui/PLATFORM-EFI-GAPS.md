# Platform e2e E-I: known gaps

Specs: `platform-{e,f,g,h,i}-*.e2e.ts`. These are the places where a green run does not mean "covered" (every row is also in the run report).

| Where | What | Why | Owner / remove when |
|---|---|---|---|
| F5 (`test.fail`) | Filter value list of a text dimension | `GET /v1/reports/:id/facets/:dimension` is not implemented (404); the ops popover says "Could not load the values" | reports server; remove `test.fail` when the route exists |
| F2, F5 (conditional skip) | Both `test.skip` when no `vehicle_utilisation` report is seeded | An unseeded stack therefore reports them as skipped, NOT as the failures above. A checkpoint run must be on a stack with the full demo seed (`npm run db:seed:demo`) and treat a skip of F2/F5 as a failure | whoever runs the checkpoint |
| H1 (`test.fixme`) | "A second session shows as present" | there is no presence feature in the product (realtime carries `row_changed` ids only) | collab / realtime lane |
| G1, G2 (leftovers) | Each run leaves two workspaces named `E2E roles ...` with bob, dave and erin as members | the API has no workspace delete or archive (same as `support/access-fixtures.ts`); they go with the e2e database | platform; specs that count a user's workspaces must expect them |
| G (no `viewer` / `senior_driver_manager`) | There is no base `viewer` role and no seeded `senior_driver_manager` user | "viewer" is modelled as a member with a view-only custom role; hub-scoped roles are covered through frank (driver_manager) and isha (recovery_manager), which hold the same grants | seed lane, if a senior_driver_manager user is added |
| I1 | Writes `public.rate_buckets` of the e2e database directly | the layout read is made by the Next server, so the browser cannot be intercepted; `adminSql` now refuses any non-loopback database | - |
| I2, I3 | The no-localhost-request check found nothing on a local stack | the pre-prod localhost bug depends on the pre-prod build env (`NEXT_PUBLIC_*`); this proves the local build only | re-run the same spec against a built pre-prod-shaped env, never against pre-prod itself |
