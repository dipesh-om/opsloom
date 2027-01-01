import { Inject, Injectable, type OnModuleInit, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import * as types from '@wb/types';
import { STATUS_CODES } from 'node:http';
import { z, type ZodType } from 'zod';
import { CONTRACT_KEY, type ContractSpec } from '../../common/contract';
import { IS_INTERNAL_KEY, IS_PUBLIC_KEY } from '../../common/decorators';
import { ENV, type Env } from '../../config/env';
import { IDEMPOTENT_KEY } from '../idempotency/idempotent.decorator';
import { IDEMPOTENCY_KEY_RE } from '../idempotency/request-hash';

/** A Nest route as discovered at bootstrap. */
export interface DiscoveredRoute {
  /** Upper-case HTTP method. */
  method: string;
  /** Nest form, e.g. `/v1/workspaces/:ws/me`. */
  path: string;
  contract: ContractSpec | null;
  isPublic: boolean;
  isInternal: boolean;
  /** `Controller.method`; the operationId. */
  handler: string;
  /** (Task 13g, Rev 7 H6) the `@Idempotent(route)` id: the operation documents the `Idempotency-Key` header. */
  idempotent?: string;
}

// OpenAPI objects are plain JSON; JSON Schema bodies are open-ended.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonSchema = Record<string, any>;

interface OpenApiOperation {
  operationId: string;
  parameters?: JsonSchema[];
  requestBody?: JsonSchema;
  responses: Record<string, JsonSchema>;
  security: Record<string, string[]>[];
  /** (Rev 7 H6) the `@Idempotent(route)` id. */
  'x-wb-idempotent'?: string;
}

export interface OpenApiDocument {
  openapi: '3.1.0';
  info: { title: string; version: string };
  servers: { url: string }[];
  paths: Record<string, Record<string, OpenApiOperation>>;
  components: { schemas: Record<string, JsonSchema>; securitySchemes: Record<string, JsonSchema> };
}

export interface BuildOpenApiOptions {
  /** `servers[0].url` (the service's `PLATFORM_PUBLIC_URL`). */
  serverUrl?: string;
}

const COMPONENT_PREFIX = '#/components/schemas/';
const INPUT_MARK = '@input';
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

type Io = 'input' | 'output';

const isZodSchema = (v: unknown): v is ZodType => typeof v === 'object' && v !== null && '_zod' in v;

let namesCache: Map<ZodType, string> | null = null;

/**
 * Component names: every `@wb/types` export ending in `Schema`, named without the suffix (`MeDTOSchema` → `MeDTO`).
 * Detected structurally (`_zod`), never with `instanceof`: `@wb/types` may load a different zod instance (require(esm)).
 */
export function schemaNames(): Map<ZodType, string> {
  if (namesCache) return namesCache;
  const names = new Map<ZodType, string>();
  for (const [key, value] of Object.entries(types)) {
    if (key.length > 'Schema'.length && key.endsWith('Schema') && isZodSchema(value) && !names.has(value)) {
      names.set(value, key.slice(0, -'Schema'.length));
    }
  }
  namesCache = names;
  return names;
}

/** Deep-maps every `$ref` value of a JSON value. */
function mapRefs<T>(value: T, fn: (ref: string) => string): T {
  if (Array.isArray(value)) return value.map((v) => mapRefs(v, fn)) as T;
  if (value && typeof value === 'object') {
    const out: JsonSchema = {};
    for (const [k, v] of Object.entries(value)) out[k] = k === '$ref' && typeof v === 'string' ? fn(v) : mapRefs(v, fn);
    return out as T;
  }
  return value;
}

function collectRefs(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) value.forEach((v) => collectRefs(v, into));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === '$ref' && typeof v === 'string' && v.startsWith(COMPONENT_PREFIX)) into.add(v.slice(COMPONENT_PREFIX.length));
      else collectRefs(v, into);
    }
  }
}

/**
 * One `z.toJSONSchema` pass over a registry holding every named schema plus the route's inline schemas (ids
 * `__inline<n>`), so nested named schemas become `$ref`s. Input-pass refs carry `@input` until names are settled.
 * Returns component JSON by id (unrecursed `__shared` defs become `_<defId>` components).
 */
function convert(named: Map<ZodType, string>, inline: Map<ZodType, string>, io: Io): Map<string, JsonSchema> {
  const mark = io === 'input' ? INPUT_MARK : '';
  const registry = z.registry<{ id: string }>();
  for (const [schema, id] of named) registry.add(schema, { id });
  for (const [schema, id] of inline) registry.add(schema, { id });
  const { schemas } = z.toJSONSchema(registry, { io, unrepresentable: 'any', uri: (id) => `${COMPONENT_PREFIX}${id}${mark}` }) as {
    schemas: Record<string, JsonSchema>;
  };
  const sharedPrefix = `${COMPONENT_PREFIX}__shared${mark}#/$defs/`;
  const fixRef = (ref: string) => (ref.startsWith(sharedPrefix) ? `${COMPONENT_PREFIX}_${ref.slice(sharedPrefix.length)}${mark}` : ref);
  const out = new Map<string, JsonSchema>();
  for (const [id, json] of Object.entries(schemas)) {
    if (id === '__shared') {
      for (const [defId, def] of Object.entries((json.$defs ?? {}) as Record<string, JsonSchema>)) out.set(`_${defId}`, mapRefs(def, fixRef));
      continue;
    }
    const { $schema: _s, $id: _i, ...rest } = json;
    out.set(id, mapRefs(rest, fixRef));
  }
  return out;
}

/** Nest path → OpenAPI path (`:ws` → `{ws}`) and its path parameter names in order. */
function openApiPath(path: string): { path: string; params: string[] } {
  const params: string[] = [];
  const converted = path.replace(/:([A-Za-z0-9_]+)\??/g, (_m, name: string) => {
    params.push(name);
    return `{${name}}`;
  });
  return { path: converted, params };
}

/** Builds the OpenAPI 3.1 document from discovered routes (`@Internal()` and contract-less routes are left out). */
export function buildOpenApi(routes: DiscoveredRoute[], opts: BuildOpenApiOptions = {}): OpenApiDocument {
  const named = schemaNames();
  const documented = routes.filter((r): r is DiscoveredRoute & { contract: ContractSpec } => r.contract !== null && !r.isInternal);

  // Inline (unnamed) schemas go through the same passes so their nested named schemas are referenced.
  const inline = new Map<ZodType, string>();
  const idOf = (schema: ZodType): string => {
    const name = named.get(schema);
    if (name) return name;
    let id = inline.get(schema);
    if (!id) inline.set(schema, (id = `__inline${inline.size}`));
    return id;
  };
  for (const r of documented) {
    for (const s of [r.contract.body, r.contract.query, r.contract.params, r.contract.response]) if (s) idOf(s);
  }
  const errorId = idOf(types.ErrorEnvelopeSchema);

  const passes: Record<Io, Map<string, JsonSchema>> = { input: convert(named, inline, 'input'), output: convert(named, inline, 'output') };
  const isInline = (id: string) => id.startsWith('__inline');
  // A use of schema `id` in `io`: named → $ref (resolved later), inline → its JSON.
  const refOrInline = (id: string, io: Io): JsonSchema =>
    isInline(id) ? passes[io].get(id)! : { $ref: `${COMPONENT_PREFIX}${id}${io === 'input' ? INPUT_MARK : ''}` };
  const bodyOf = (schema: ZodType, io: Io): JsonSchema => refOrInline(idOf(schema), io);
  const objectOf = (schema: ZodType): JsonSchema => passes.input.get(idOf(schema)) ?? {};

  const paths: OpenApiDocument['paths'] = {};
  for (const r of documented) {
    const c = r.contract;
    const { path, params: pathNames } = openApiPath(r.path);
    const parameters: JsonSchema[] = [];
    const paramsJson = c.params ? objectOf(c.params) : {};
    for (const name of pathNames) {
      parameters.push({ name, in: 'path', required: true, schema: paramsJson.properties?.[name] ?? { type: 'string' } });
    }
    if (c.query) {
      const q = objectOf(c.query);
      const required = new Set<string>(q.required ?? []);
      for (const [name, schema] of Object.entries((q.properties ?? {}) as Record<string, JsonSchema>)) {
        parameters.push({ name, in: 'query', required: required.has(name), schema });
      }
    }
    if (r.idempotent) {
      parameters.push({
        name: 'Idempotency-Key',
        in: 'header',
        required: false,
        description: 'One key per user action (a uuidv7); a repeat replays the stored response (header idempotent-replayed: true).',
        schema: { type: 'string', pattern: IDEMPOTENCY_KEY_RE.source },
      });
    }
    const status = String(c.status ?? 200);
    const responses: Record<string, JsonSchema> = {
      [status]: c.response
        ? { description: STATUS_CODES[Number(status)] ?? 'Success', content: { 'application/json': { schema: bodyOf(c.response, 'output') } } }
        : { description: STATUS_CODES[Number(status)] ?? 'No content' },
      default: { description: 'Error', content: { 'application/json': { schema: refOrInline(errorId, 'output') } } },
    };
    const op: OpenApiOperation = {
      operationId: r.handler,
      ...(parameters.length ? { parameters } : {}),
      ...(c.body ? { requestBody: { required: true, content: { 'application/json': { schema: bodyOf(c.body, 'input') } } } } : {}),
      responses,
      security: r.isPublic ? [] : [{ bearer: [] }],
      ...(r.idempotent ? { 'x-wb-idempotent': r.idempotent } : {}),
    };
    (paths[path] ??= {})[r.method.toLowerCase()] = op;
  }

  // Components reachable from the operations, per pass.
  const reach = (io: Io): Set<string> => {
    const mark = io === 'input' ? INPUT_MARK : '';
    const seeds = new Set<string>();
    collectRefs(paths, seeds);
    const todo = [...seeds].filter((id) => id.endsWith(INPUT_MARK) === (io === 'input')).map((id) => id.slice(0, id.length - mark.length));
    const seen = new Set<string>();
    while (todo.length) {
      const id = todo.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const next = new Set<string>();
      collectRefs(passes[io].get(id), next);
      for (const ref of next) todo.push(ref.slice(0, ref.length - mark.length));
    }
    return seen;
  };
  const outputIds = reach('output');
  const inputIds = reach('input');

  // An input component shares the output component's name unless its shape (or a component it refers to) differs.
  const differs = new Map<string, boolean>();
  const inputDiffers = (id: string): boolean => {
    const known = differs.get(id);
    if (known !== undefined) return known;
    differs.set(id, false); // cycles: assume equal until shown otherwise
    const inJson = passes.input.get(id);
    let result = !outputIds.has(id) || JSON.stringify(mapRefs(inJson, (ref) => ref.replace(INPUT_MARK, ''))) !== JSON.stringify(passes.output.get(id));
    if (!result) {
      const refs = new Set<string>();
      collectRefs(inJson, refs);
      result = [...refs].some((ref) => inputDiffers(ref.slice(0, -INPUT_MARK.length)));
    }
    differs.set(id, result);
    return result;
  };
  const finalInputName = (id: string): string => (!outputIds.has(id) ? id : inputDiffers(id) ? `${id}Input` : id);
  const resolve = (ref: string): string => {
    if (!ref.startsWith(COMPONENT_PREFIX) || !ref.endsWith(INPUT_MARK)) return ref;
    return COMPONENT_PREFIX + finalInputName(ref.slice(COMPONENT_PREFIX.length, -INPUT_MARK.length));
  };

  const schemas: Record<string, JsonSchema> = {};
  for (const id of [...outputIds].sort()) schemas[id] = passes.output.get(id)!;
  for (const id of [...inputIds].sort()) {
    const name = finalInputName(id);
    if (!(name in schemas)) schemas[name] = mapRefs(passes.input.get(id)!, resolve);
  }

  return {
    openapi: '3.1.0',
    info: { title: 'workflow-builder platform', version: '1' },
    servers: [{ url: opts.serverUrl ?? 'http://127.0.0.1:3003' }],
    paths: mapRefs(paths, resolve),
    components: { schemas, securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
  };
}

function joinPath(...parts: string[]): string {
  const segs = parts.map((p) => p.replace(/^\/+|\/+$/g, '')).filter(Boolean);
  return `/${segs.join('/')}`;
}

const asArray = (v: string | string[] | undefined): string[] => (v === undefined ? ['/'] : Array.isArray(v) ? v : [v]);

/** Discovers every controller route at bootstrap and builds `/v1/openapi.json` once. */
@Injectable()
export class OpenApiBuilder implements OnModuleInit {
  private routes: DiscoveredRoute[] = [];
  private doc: OpenApiDocument | null = null;

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
    private readonly reflector: Reflector,
    @Inject(ENV) private readonly env: Env,
  ) {}

  onModuleInit(): void {
    this.routes = this.discover();
    this.doc = buildOpenApi(this.routes, { serverUrl: this.env.PLATFORM_PUBLIC_URL });
  }

  get document(): OpenApiDocument {
    if (!this.doc) throw new Error('OpenAPI document requested before bootstrap');
    return this.doc;
  }

  /** `/v1` routes (other than `@Internal()` ones) without a `@Contract`, as `METHOD /path`. */
  listRoutesWithoutContract(): string[] {
    return this.routes
      .filter((r) => (r.path === '/v1' || r.path.startsWith('/v1/')) && !r.isInternal && !r.contract)
      .map((r) => `${r.method} ${r.path}`);
  }

  private discover(): DiscoveredRoute[] {
    const routes: DiscoveredRoute[] = [];
    for (const wrapper of this.discovery.getControllers()) {
      const { instance, metatype } = wrapper;
      if (!instance || !metatype) continue;
      const proto = Object.getPrototypeOf(instance) as Record<string, unknown>;
      const controllerPaths = asArray(Reflect.getMetadata(PATH_METADATA, metatype));
      for (const name of this.scanner.getAllMethodNames(proto)) {
        const handler = proto[name] as (...args: unknown[]) => unknown;
        const methodPaths: string | string[] | undefined = Reflect.getMetadata(PATH_METADATA, handler);
        const requestMethod: RequestMethod | undefined = Reflect.getMetadata(METHOD_METADATA, handler);
        if (methodPaths === undefined || requestMethod === undefined) continue;
        const method = RequestMethod[requestMethod];
        if (!HTTP_METHODS.has(method)) continue;
        const targets = [handler, metatype];
        const contract = this.reflector.get<ContractSpec | undefined>(CONTRACT_KEY, handler) ?? null;
        const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets) ?? false;
        const isInternal = this.reflector.getAllAndOverride<boolean>(IS_INTERNAL_KEY, targets) ?? false;
        const idempotent = this.reflector.get<string | undefined>(IDEMPOTENT_KEY, handler);
        for (const cp of controllerPaths) {
          for (const mp of asArray(methodPaths)) {
            routes.push({
              method,
              path: joinPath(cp, mp),
              contract,
              isPublic,
              isInternal,
              handler: `${metatype.name}.${name}`,
              ...(idempotent ? { idempotent } : {}),
            });
          }
        }
      }
    }
    return routes;
  }
}
