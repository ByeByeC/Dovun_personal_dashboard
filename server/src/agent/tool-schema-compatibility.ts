import { isDeepStrictEqual } from 'node:util';
import type { ModelToolDefinition } from '../agent.js';
import { officialReasoningRoute } from './reasoning-replay.js';

type Schema = Record<string, unknown>;
type Rewrite = (schema: Schema, path: string) => Schema;

const schemaMaps = ['properties', 'patternProperties', 'definitions', '$defs', 'dependencies', 'dependentSchemas'];
const schemaLists = ['allOf', 'anyOf', 'oneOf', 'prefixItems', 'items'];
const schemaChildren = ['additionalProperties', 'additionalItems', 'contains', 'propertyNames', 'not', 'if', 'then', 'else', 'unevaluatedItems', 'unevaluatedProperties', 'items'];

function isSchemaObject(value: unknown): value is Schema {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Follow schema keywords only. Annotations and extension values may contain
// arbitrary JSON, including objects that look like schemas.
function rewriteSchema(schema: Schema, path: string, rewrite: Rewrite): Schema {
  let result = rewrite(schema, path);
  const child = (value: unknown, location: string) => isSchemaObject(value) ? rewriteSchema(value, location, rewrite) : value;
  const update = (key: string, value: unknown) => {
    if (value !== result[key]) result = { ...result, [key]: value };
  };

  for (const key of schemaMaps) {
    const map = result[key];
    if (!isSchemaObject(map)) continue;
    let changed = false;
    const entries = Object.entries(map).map(([name, value], index) => {
      // Ordinals identify the location without echoing tool or property names.
      const next = child(value, `${path}.${key}[${index}]`);
      changed ||= next !== value;
      return [name, next] as const;
    });
    if (changed) update(key, Object.fromEntries(entries));
  }
  for (const key of schemaLists) {
    const list = result[key];
    if (!Array.isArray(list)) continue;
    const mapped = list.map((value, index) => child(value, `${path}.${key}[${index}]`));
    if (mapped.some((value, index) => value !== list[index])) update(key, mapped);
  }
  for (const key of schemaChildren) {
    const value = result[key];
    if (isSchemaObject(value)) update(key, child(value, `${path}.${key}`));
  }
  return result;
}

function withStringEnumType(schema: Schema): Schema {
  const { enum: values } = schema;
  return !Object.hasOwn(schema, 'type') && Array.isArray(values) && values.length > 0 && Array.from(values).every(value => typeof value === 'string')
    ? { ...schema, type: 'string' }
    : schema;
}

function incompatibleTuple(path: string, reason: string) {
  return Object.assign(new Error(`DeepSeek 工具参数不兼容（${path}.items）。${reason}`), {
    code: 'MODEL_TOOL_SCHEMA_INCOMPATIBLE',
  });
}

const referenceKeywords = ['$id', '$anchor', '$dynamicAnchor', '$recursiveAnchor', '$ref', '$dynamicRef', '$recursiveRef'];

function deepSeekSchema(parameters: Schema, path: string): Schema {
  let tuplePath: string | undefined;
  let hasReferences = false;
  const adapted = rewriteSchema(parameters, path, (schema, field) => {
    hasReferences ||= referenceKeywords.some(key => Object.hasOwn(schema, key));
    const { items, minItems, maxItems, additionalItems } = schema;
    if (!Array.isArray(items)) return schema;

    // Draft-07 tuple indices can be replaced with one item schema only when
    // every entry is the same and both length bounds are already enforced.
    const length = items.length;
    const itemSchema: unknown = items[0];
    const exactUpperBound = maxItems === length || (!Object.hasOwn(schema, 'maxItems') && additionalItems === false);
    if (schema.type !== 'array' || !isSchemaObject(itemSchema) || minItems !== length || !exactUpperBound
      || (Object.hasOwn(schema, 'additionalItems') && additionalItems !== false)
      || !Array.from(items).every(item => isDeepStrictEqual(item, itemSchema))) {
      throw incompatibleTuple(field, '该元组无法等价转换为定长同类型数组。');
    }
    tuplePath ??= field;
    const { additionalItems: _closed, ...rest } = schema;
    return { ...rest, items: itemSchema, maxItems: length };
  });
  // Replacing items[0], items[1], etc. can break references to those locations.
  // Schemas containing references alone continue to pass through untouched.
  if (tuplePath && hasReferences) throw incompatibleTuple(tuplePath, '元组位置变化可能影响 schema 引用。');
  return adapted;
}

export function adaptModelTools(
  tools: ModelToolDefinition[],
  route: { baseUrl: string; subscriptionScope?: string },
): ModelToolDefinition[] {
  const adapt = route.subscriptionScope ? (schema: Schema, path: string) => rewriteSchema(schema, path, withStringEnumType)
    : officialReasoningRoute(route.baseUrl) ? deepSeekSchema : undefined;
  if (!adapt) return tools;

  return tools.map((tool, index) => {
    const { parameters } = tool.function;
    const adapted = adapt(parameters, `tools[${index}].function.parameters`);
    return adapted === parameters ? tool : { ...tool, function: { ...tool.function, parameters: adapted } };
  });
}
