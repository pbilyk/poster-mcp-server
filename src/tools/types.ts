import type { ZodRawShape, z } from 'zod';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { HttpMethod, PosterClient, QueryValue } from '../posterClient.js';

export type ToolKind = 'read' | 'write' | 'delete';

export type ShapeOutput<Shape extends ZodRawShape> = z.objectOutputType<Shape, z.ZodTypeAny>;

export interface PosterRequest {
  query?: Record<string, QueryValue>;
  body?: unknown;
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
  annotations?: ToolAnnotations;
  buildRequest: (input: ShapeOutput<Shape>) => PosterRequest;
  /**
   * Optional response post-processing hook, for tools that need more than a single
   * request/response round-trip (client-side filtering, unit normalization, or composing in
   * further `client.call`s -- e.g. resolving a linked entity Poster doesn't join server-side).
   * Absent on every tool that doesn't need it, in which case the raw Poster response passes
   * through unchanged, exactly as before this hook existed.
   */
  transformResponse?: (result: unknown, input: ShapeOutput<Shape>, client: PosterClient) => unknown;
}

/** A `ToolDefinition` with its input type erased, for storage in a heterogeneous registry array. */
export type ErasedToolDefinition = Omit<ToolDefinition, 'buildRequest' | 'transformResponse'> & {
  buildRequest: (input: unknown) => PosterRequest;
  transformResponse?: (result: unknown, input: unknown, client: PosterClient) => unknown;
};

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
    buildRequest: (input: unknown) => definition.buildRequest(input as ShapeOutput<Shape>),
    transformResponse: definition.transformResponse
      ? (result: unknown, input: unknown, client: PosterClient) =>
          definition.transformResponse!(result, input as ShapeOutput<Shape>, client)
      : undefined,
  };
}
