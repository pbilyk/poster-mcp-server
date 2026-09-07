/**
 * Compact renderings of a tool's JSON Schema, for the search results a model reads on every
 * lookup. A full JSON Schema per hit is what made `poster_search_tools` the most expensive part
 * of a Poster call (a ten-hit search over the write catalog ran past 10k tokens); a signature
 * line carries the same three things the model actually needs to build the call -- parameter
 * name, type, and whether it is required -- in roughly one fortieth of the text.
 */

type JsonSchema = Record<string, unknown>;

/**
 * String patterns worth naming in a signature, keyed by the regex source zod-to-json-schema
 * emits. These are Poster's date/time formats (see src/schemas/common.ts), where guessing wrong
 * costs a rejected call and a retry, so `str` alone would be a false economy. Anything else
 * renders as a bare `str` and the pattern stays in the full schema.
 *
 * Mirrors src/schemas/common.ts by regex source rather than importing it; tests/toolSignature
 * asserts every schema there still lands here, so the two cannot drift silently.
 */
const PATTERN_LABELS: Readonly<Record<string, string>> = {
  '^\\d{4}-\\d{2}-\\d{2}$': 'YYYY-MM-DD',
  '^\\d{8}$': 'YYYYMMDD',
  '^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}$': 'YYYY-MM-DD HH:MM:SS',
  '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(:\\d{2}(\\.\\d+)?)?(Z|[+-]\\d{2}:\\d{2})$': 'ISO-8601',
  '^\\d+$': 'digits',
};

/**
 * Past this, an enum is summarized by size -- the values are one `detail: "full"` away. Set
 * generously (it holds every enum in this catalog but Poster's 12-name color palette): a guessed
 * enum value is a rejected call, so spelling the choices out beats a retry.
 */
const MAX_ENUM_CHARS = 72;

/** How deep a nested shape is spelled out before it collapses to `obj`. */
const MAX_DEPTH = 2;

function asSchema(value: unknown): JsonSchema | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonSchema)
    : undefined;
}

function enumLabel(values: readonly unknown[]): string {
  const joined = values
    .map((value) => (typeof value === 'string' ? value : String(value)))
    .join('|');
  return joined.length <= MAX_ENUM_CHARS ? joined : `enum(${values.length})`;
}

function stringLabel(schema: JsonSchema): string {
  const pattern =
    typeof schema['pattern'] === 'string' ? PATTERN_LABELS[schema['pattern']] : undefined;
  return pattern ? `str(${pattern})` : 'str';
}

function objectLabel(schema: JsonSchema, depth: number): string {
  const properties = asSchema(schema['properties']);
  if (properties) {
    if (depth >= MAX_DEPTH) return 'obj';
    const fields = propertyList(schema, depth + 1);
    return fields.length > 0 ? `{${fields.join(', ')}}` : 'obj';
  }

  // A `z.record(...)`: no fixed keys, one value shape. `*` stands in for the caller-chosen key.
  const values = asSchema(schema['additionalProperties']);
  const valueLabel =
    values && Object.keys(values).length > 0 ? typeLabel(values, depth + 1) : 'any';
  return depth >= MAX_DEPTH ? 'obj' : `{*:${valueLabel}}`;
}

/** One parameter's type, as it appears after the colon in a signature. */
export function typeLabel(schema: JsonSchema, depth = 0): string {
  if (Array.isArray(schema['enum'])) return enumLabel(schema['enum']);
  if ('const' in schema) return String(schema['const']);

  const union = schema['anyOf'] ?? schema['oneOf'];
  if (Array.isArray(union)) {
    const labels = union
      .map((member) => asSchema(member))
      .filter((member): member is JsonSchema => member !== undefined)
      .map((member) => typeLabel(member, depth));
    const distinct = [...new Set(labels)];
    if (distinct.length > 0) return distinct.join('|');
  }

  // A union of primitives arrives as `type: ['string', 'number']` rather than as an anyOf; each
  // member is labeled against the same schema so a pattern or format still applies to it.
  if (Array.isArray(schema['type'])) {
    return schema['type'].map((member) => typeLabel({ ...schema, type: member }, depth)).join('|');
  }

  switch (schema['type']) {
    case 'string':
      return stringLabel(schema);
    case 'integer':
      return 'int';
    case 'number':
      return 'num';
    case 'boolean':
      return 'bool';
    case 'null':
      return 'null';
    case 'array': {
      const items = asSchema(schema['items']);
      return `${items ? typeLabel(items, depth) : 'any'}[]`;
    }
    case 'object':
      return objectLabel(schema, depth);
    default:
      return 'any';
  }
}

function propertyList(schema: JsonSchema, depth: number): string[] {
  const properties = asSchema(schema['properties']);
  if (!properties) return [];
  const required = new Set(
    (Array.isArray(schema['required']) ? schema['required'] : []).filter(
      (name): name is string => typeof name === 'string',
    ),
  );

  return Object.entries(properties).flatMap(([name, value]) => {
    const property = asSchema(value);
    if (!property) return [];
    // `!` marks required; a parameter with a default is optional as far as the caller is concerned.
    return [`${name}${required.has(name) ? '!' : ''}:${typeLabel(property, depth)}`];
  });
}

/**
 * A tool's whole input as one line, e.g.
 * `date_from!:str(YYYY-MM-DD), spot_id:int, ingredients!:{ingredient_id!:int, brutto!:num}[]`.
 * Returns `--` for a tool that takes no arguments, so a signature line is never blank.
 */
export function compactSignature(schema: JsonSchema): string {
  const properties = propertyList(schema, 1);
  return properties.length > 0 ? properties.join(', ') : '--';
}

/** The JSON Schema of one top-level parameter, for pointing at the field a call got wrong. */
export function propertySchema(schema: JsonSchema, name: string): JsonSchema | undefined {
  return asSchema(asSchema(schema['properties'])?.[name]);
}

/**
 * First sentence of a description, capped at `maxChars` on a word boundary. Tool descriptions in
 * this catalog open with what the tool does and continue with caveats; the opening is what a
 * model needs to pick between hits, and the rest is what `detail: "full"` is for.
 */
export function summarize(description: string, maxChars = 120): string {
  const collapsed = description.replace(/\s+/g, ' ').trim();
  // ". " ends a sentence; "1.5" and "e.g." do not, hence the lookbehind on a non-abbreviation.
  const sentenceEnd = collapsed.search(/(?<![A-Za-z]\.[A-Za-z]|\d)\.(\s|$)/);
  const sentence = sentenceEnd > 0 ? collapsed.slice(0, sentenceEnd + 1) : collapsed;
  if (sentence.length <= maxChars) return sentence;

  const cut = sentence.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > maxChars / 2 ? cut.slice(0, lastSpace) : cut).trimEnd()}...`;
}
