import type { ZodRawShape, z } from 'zod';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { HttpMethod, QueryValue } from '../posterClient.js';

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
}

/** A `ToolDefinition` with its input type erased, for storage in a heterogeneous registry array. */
export type ErasedToolDefinition = Omit<ToolDefinition, 'buildRequest'> & {
  buildRequest: (input: unknown) => PosterRequest;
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
  };
}
