import type { ZodRawShape, z } from 'zod';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { HttpMethod, PosterClient, QueryValue } from '../posterClient.js';

export type ToolKind = 'read' | 'write' | 'delete';

export type ShapeOutput<Shape extends ZodRawShape> = z.objectOutputType<Shape, z.ZodTypeAny>;

export interface PosterRequest {
  query?: Record<string, QueryValue>;
  body?: unknown;
  /**
   * REST path relative to Poster's API base, for the newer endpoints that are not `namespace.verb`
   * (`storage/butcheries/3`, `orders`). Set it when the endpoint needs a segment derived from
   * input -- a record id -- that a static `posterMethod` cannot carry. It overrides `posterMethod`
   * in the URL; `posterMethod` stays the logical name used in logs and the audit trail. The client
   * re-validates every segment before the request goes out, so a path built wrongly here cannot
   * escape Poster's API base.
   */
  path?: string;
}

export interface ToolDefinition<Shape extends ZodRawShape = ZodRawShape> {
  /** MCP tool name, e.g. "poster_menu_get_products". */
  name: string;
  title: string;
  description: string;
  inputSchema: Shape;
  /** Poster API method, e.g. "menu.getProducts". */
  posterMethod: string;
  httpMethod: HttpMethod;
  /** Governs which env flags must be set for this tool to be registered at all. */
  kind: ToolKind;
  /**
   * Whether repeating the same call yields the same end state (MCP idempotentHint). Every other
   * annotation hint is derived from `kind` (see `deriveAnnotations`) so the two can't drift.
   * Defaults to true for read tools and false for write/delete tools.
   */
  idempotent?: boolean;
  /**
   * Optional read before the write, for read-modify-write tools: its result is handed to
   * `buildRequest` as `preloaded`, so the request can carry back state the caller never sent
   * (e.g. a dish's modifier groups, which menu.updateDish deletes when they are left out).
   */
  preload?: (input: ShapeOutput<Shape>, client: PosterClient) => Promise<unknown>;
  buildRequest: (input: ShapeOutput<Shape>, preloaded?: unknown) => PosterRequest;
  /**
   * Optional response post-processing hook, for tools that need more than a single
   * request/response round-trip (client-side filtering, unit normalization, or composing in
   * further `client.call`s -- e.g. resolving a linked entity Poster doesn't join server-side).
   * Absent on every tool that doesn't need it, in which case the raw Poster response passes
   * through unchanged, exactly as before this hook existed.
   */
  transformResponse?: (result: unknown, input: ShapeOutput<Shape>, client: PosterClient) => unknown;
  /**
   * Columns kept on each returned record when the caller names no `fields` (see
   * `createToolExecutor`), for list endpoints whose full rows would flood the model's context.
   */
  defaultFields?: readonly string[];
  /**
   * Columns kept whenever a record carries them, through `defaultFields` and explicit `fields`
   * alike: annotations the tool adds (e.g. `matched` on a typo hit) that the caller must not lose.
   */
  keepFields?: readonly string[];
  /**
   * Parameters of which at least one must be given, when each is optional on its own -- a rule
   * JSON Schema's `required` cannot carry, so the signature line spells it out instead.
   */
  requiresOneOf?: readonly string[];
}

/** A `ToolDefinition` with its input type erased, for storage in a heterogeneous registry array. */
export type ErasedToolDefinition = Omit<
  ToolDefinition,
  'buildRequest' | 'transformResponse' | 'preload'
> & {
  /** Derived from `kind` (plus `idempotent`) by `defineTool` -- never hand-written per tool. */
  annotations: ToolAnnotations;
  preload?: (input: unknown, client: PosterClient) => Promise<unknown>;
  buildRequest: (input: unknown, preloaded?: unknown) => PosterRequest;
  transformResponse?: (result: unknown, input: unknown, client: PosterClient) => unknown;
};

/**
 * Every MCP annotation hint except idempotency follows mechanically from a tool's `kind`, so it
 * is computed here rather than restated per tool (where the two used to be free to drift):
 * read tools are read-only, delete tools are destructive, and everything talks to a remote
 * Poster account (openWorldHint).
 */
function deriveAnnotations(kind: ToolKind, idempotent: boolean | undefined): ToolAnnotations {
  return {
    readOnlyHint: kind === 'read',
    destructiveHint: kind === 'delete',
    idempotentHint: idempotent ?? kind === 'read',
    openWorldHint: true,
  };
}

/**
 * The one sanctioned unsafe cast in this module: `input` was validated against `Shape` by the
 * MCP SDK (via `inputSchema`) before the handler ever runs, so re-asserting that type here after
 * erasure is safe in practice even though the compiler can't see the connection.
 */
export function defineTool<Shape extends ZodRawShape>(
  definition: ToolDefinition<Shape>,
): ErasedToolDefinition {
  return {
    ...definition,
    annotations: deriveAnnotations(definition.kind, definition.idempotent),
    preload: definition.preload
      ? (input: unknown, client: PosterClient) =>
          definition.preload!(input as ShapeOutput<Shape>, client)
      : undefined,
    buildRequest: (input: unknown, preloaded?: unknown) =>
      definition.buildRequest(input as ShapeOutput<Shape>, preloaded),
    transformResponse: definition.transformResponse
      ? (result: unknown, input: unknown, client: PosterClient) =>
          definition.transformResponse!(result, input as ShapeOutput<Shape>, client)
      : undefined,
  };
}
