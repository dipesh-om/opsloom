import type { TypeSchema } from "@wb/types";
import { fieldsFromSchema } from "../functions/schema-fields.ts";

/** What to send as `runVariablesSchema`: a schema with no fields means "none declared", which the server stores as null. */
export function runVariablesBody(schema: TypeSchema): TypeSchema | null {
  return fieldsFromSchema(schema).length === 0 ? null : schema;
}
