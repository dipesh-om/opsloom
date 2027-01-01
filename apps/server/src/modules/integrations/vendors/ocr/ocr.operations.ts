import { Injectable, type OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { objectFileName } from '../../../collab/attachment-path';
import { RowFileCells } from '../../row-file-cells';
import { type AuthorizedBlob, authorizeRowFile } from '../../authorized-blob';
import type { NativeInput, NativeOperation } from '../../native-operation.port';
import { bad, is2xx, isObj, ok, only, parseJson, refuse, transportFailure } from '../../payments/operation-kit';
import { NativeOperationRegistry } from '../../payments/native-operations';

// CE-I4: the in-house odometer OCR service. One operation, `ocr.extract_odometer`: sends the stored photo as multipart BYTES
// (never a URL) to `POST /api/odometer/extract` and answers {odometer_km, confidence, needsReview}. It only suggests: nothing is
// written to a row; a person confirms in the form. The Bearer `inv_` key is the connector's secret, added by the guarded
// transport; this file never sees it.

const PROVIDER = 'ocr';
const KEY = 'extract_odometer';
const MAX_KM = 999_999_999; // the service reads at most 9 digits
/** The photo is bounded here, well under the platform's per-file bound. */
export const OCR_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const OCR_IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp'] as const;

const Answer = z.object({
  odometer_km: z.number().int().min(0).max(MAX_KM).nullable(),
  confidence: z.number().min(0).max(1),
  needsReview: z.boolean(),
});

const refOf = (v: unknown): unknown => (Array.isArray(v) ? (v.length === 1 ? v[0] : undefined) : v);

/** Memory only (the executor keeps it between prepare and perform; it is never stored or ledgered). */
interface State {
  blob: AuthorizedBlob;
  filename: string;
  lastKnownKm: number | null;
}

@Injectable()
export class OcrOperations implements OnModuleInit {
  constructor(
    private readonly registry: NativeOperationRegistry,
    private readonly cells: RowFileCells,
  ) {}

  onModuleInit(): void {
    for (const op of this.operations()) this.registry.register(op);
  }

  operations(): NativeOperation[] {
    return [this.#extract()];
  }

  #extract(): NativeOperation {
    return {
      provider: PROVIDER,
      key: KEY,
      readOnly: true,
      // the photo's path names a person's row: only the km hint and the fact that a photo was sent are kept
      ledgerInputs: (raw: NativeInput) => ({ lastKnownKm: typeof raw.lastKnownKm === 'number' ? raw.lastKnownKm : null, hasImage: true }),
      prepare: async (tx, ctx, raw) => {
        only(KEY, raw, ['image', 'lastKnownKm']);
        const km = raw.lastKnownKm;
        if (km !== undefined && km !== null && !(typeof km === 'number' && Number.isInteger(km) && km >= 0 && km <= MAX_KM)) throw bad(KEY, '/lastKnownKm', 'must be a whole number of kilometres');
        const ref = refOf(raw.image);
        // the file ref is a form's file value ([{path,name,size,mime}]); only its path is used, and it is authorised against the row
        const path = isObj(ref) ? ref.path : undefined;
        if (path === undefined) throw bad(KEY, '/image', 'must be one uploaded photo');
        const blob = await authorizeRowFile(tx, this.cells, ctx.tenant.actor, ctx.tenant.workspaceId, ctx.rowRef, path);
        const state: State = { blob, filename: objectFileName(blob.path), lastKnownKm: typeof km === 'number' ? km : null };
        return { state };
      },
      perform: async (st, http) => {
        const state = st as State;
        const result = await http.send({
          method: 'POST',
          path: '/api/odometer/extract',
          multipart: {
            fields: state.lastKnownKm === null ? {} : { lastKnownKm: String(state.lastKnownKm) },
            files: [{ field: 'image', filename: state.filename, blob: state.blob, mimes: OCR_IMAGE_MIMES, maxBytes: OCR_MAX_IMAGE_BYTES }],
          },
        });
        return { kind: 'response', result };
      },
      finish: async (_tx, ctx, _state, result) => {
        if (result.kind === 'error') return transportFailure(ctx, result);
        const res = result.result;
        // the service's own text is never echoed: it may carry the key's owner or a path
        if (!is2xx(res)) return refuse(`The odometer service answered ${res.status}`, res.status === 429 || res.status >= 500 ? 'retryable' : 'permanent', res.status);
        const parsed = Answer.safeParse(parseJson(res.text));
        if (!parsed.success) return refuse('The odometer service answered in a format this platform does not know', 'permanent', res.status);
        const a = parsed.data;
        // no reading is never a confident one
        return ok({ odometer_km: a.odometer_km, confidence: a.confidence, needsReview: a.needsReview || a.odometer_km === null });
      },
    };
  }
}

