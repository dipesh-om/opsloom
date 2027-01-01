# Forms

## What it is

A form collects input from a person. It can fill a table row, start a workflow run, or both.

A form definition is versioned. Each field can be tied to a table column, or it can be local to the run. Fields can show, hide, lock or require themselves with conditions.

The browser checks the values while the person types. The server checks them again on submit, and it does not trust what the browser says.

## How it works

The diagram follows a form from the draft to a stored row.

[Open the diagram](diagrams/forms.html)

1. A form has one draft version. Editing saves into the draft.
2. Publish runs the checks on the draft: the definition itself and every rule it calls. If any check fails, nothing is published.
3. If the checks pass, the old published version is archived and the draft becomes the published version. A published version never changes again.
4. A person submits values for one form version.
5. The submit gate accepts only the current published version of a form that belongs to this table. It also checks that the caller may create or edit the row.
6. The server resolves the definition. Fields take their type and rules from their columns. Columns the caller cannot see are dropped, and columns they can only read are locked. The actor and the stored row are rebuilt on the server.
7. The server builds its checks: members, links, files, unique values and computed Functions. Lookups are batched.
8. If the form calls rules, the server reads those rule versions as of the form's date, or today.
9. The same validator the browser uses runs again, now with the server checks. It returns clean values and errors.
10. Any error refuses the whole submit as `invalid_form`, with one message per field.
11. Without errors, the server plans the writes. Row values go to the table. Run values stay with the run. Read-only and hidden fields are never written.
12. The row is written in one transaction.

## In Sample Ops

Technicians finish a visit with the `complete_work` form. The designer shows its fields and the conditions that show or hide them.

![The complete_work form in the form designer](../assets/shots/builder-form-design.png)

## Limits

- A published or archived version cannot be edited. To change a form, make a new draft.
- A computed field can start at most 50 Function calls per submit.
- One submit looks up at most 1000 distinct member or link ids. Beyond that, the field is an error.
- A field may tighten its column's rules. It cannot loosen them.
- A field bound to a column that was deleted becomes local to the run.

## Go deeper

- Feature reference: [Forms](../reference/features/forms.md)
- Architecture: [Forms](../architecture/deep-dives/forms.md)
- Atlas L3 page: added in Task 14-24
