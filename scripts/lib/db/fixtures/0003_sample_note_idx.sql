-- change: sample index
-- locks: public.workspaces ~1s
-- data: none
create index workspaces_sample_note_idx on public.workspaces (sample_note);
