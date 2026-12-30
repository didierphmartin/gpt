import { Kysely, sql } from 'kysely';
import { db } from '../../db/pools';
import { DB } from '../../db/types';
import { providerLabel } from '../../Services/OutputSchema';
import { hydrateSchema } from '../WorkflowSchemaRepository';
import { entries, in_array, intval, is_array, keysOf, oarr, stdObj, strtolower, strval, trim, truthy } from './php';

/**
 * A node's output schema as the compilers read it: the compile-side half of PHP Services\OutputSchema
 * (normalize, ofNode, refuseUnsupported, unsupportedMessage, copilotCompileRefusal, supportedByKey). Values are
 * PHP-shaped (php.ts): the schema's empty objects come back as stdObj({}) so they emit as {} (PHP's objects()).
 */

/** Keywords whose value is a JSON object of names, each mapped to a sub-schema. */
const NAME_MAPS = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'];
/** Keywords whose value is one sub-schema (an empty one, {}, means "anything"). */
const SUB_SCHEMAS = ['items', 'additionalProperties', 'additionalItems', 'not', 'if', 'then', 'else',
  'contains', 'propertyNames', 'unevaluatedProperties', 'unevaluatedItems'];
/** Keywords whose value is a list of sub-schemas. */
const SCHEMA_LISTS = ['anyOf', 'oneOf', 'allOf', 'prefixItems'];

/**
 * The provider keys whose PHP class (ProviderRequestFactory::classFor) implements OutputSchemaCapable: Claude,
 * Gemini and OpenAI. Compile-time support is decided by key, as PHP does, not by a TS provider's runtime flag.
 */
const CAPABLE_KEYS = ['claude', 'anthropic', 'gemini', 'google', 'openai'];

/** PHP array_is_list(). */
function isList(v: any): boolean {
  if (Array.isArray(v)) return true;
  const ks = keysOf(v);
  for (let i = 0; i < ks.length; i++) if (ks[i] !== String(i)) return false;
  return true;
}

/** array_map over a PHP array, keys and order kept (a list stays a list). */
function mapKeep(v: any, fn: (x: any) => any): any {
  if (Array.isArray(v)) return v.map(fn);
  return oarr(entries(v).map(([k, x]) => [k, fn(x)] as [string, any]));
}

/** PHP `$v === []`. */
function isEmptyPhpArray(v: any): boolean {
  return is_array(v) && keysOf(v).length === 0;
}

/** OutputSchema::objects(): the schema with its empty objects restored as {}. */
function objects(schema: any): any {
  const out: any = Array.isArray(schema) ? [...schema] : oarr(entries(schema));
  for (const [k, v] of entries(schema)) {
    if (!is_array(v)) continue;
    if (in_array(k, NAME_MAPS, true)) {
      out[k] = isEmptyPhpArray(v) ? stdObj({}) : mapKeep(v, sub);
    } else if (in_array(k, SUB_SCHEMAS, true)) {
      out[k] = isList(v) && !isEmptyPhpArray(v) ? mapKeep(v, sub) : sub(v);
    } else if (in_array(k, SCHEMA_LISTS, true) && isList(v)) {
      out[k] = mapKeep(v, sub);
    }
  }
  return out;
}

/** OutputSchema::sub(): {} back for an empty sub-schema, its own keywords repaired otherwise; true/false stay. */
function sub(v: any): any {
  if (!is_array(v)) return v;
  return isEmptyPhpArray(v) ? stdObj({}) : objects(v);
}

export class OutputSchemaCompile {
  /** OutputSchema::normalize(): { name, description, strict, schema }, or null when the node holds none. */
  static normalize(inline: any): any {
    if (!is_array(inline) || isEmptyPhpArray(inline)) return null;
    const schema = inline['schema'];
    if (schema !== undefined && schema !== null && is_array(schema)) {
      const name = strval(inline['name'] ?? 'output');
      return {
        name: name !== '' && name !== '0' ? name : 'output',
        description: strval(inline['description'] ?? ''),
        strict: truthy(inline['strict'] ?? true),
        schema: objects(schema),
      };
    }
    if ((inline['type'] !== undefined && inline['type'] !== null) || (inline['properties'] !== undefined && inline['properties'] !== null)) {
      return { name: 'output', description: '', strict: true, schema: objects(inline) };
    }
    return null;
  }

  /** OutputSchema::supportedByKey(): by provider key (the agent form's provider). */
  static supportedByKey(provider: string): boolean {
    return CAPABLE_KEYS.includes(strtolower(trim(provider)));
  }

  /**
   * OutputSchema::ofNode(): a node's schema for a compiler -- its inline schema, else the saved one it names
   * (output_schema_id, the user's own). A dispatcher has none: its answer is its route.
   */
  static async ofNode(config: any, ex: Kysely<DB> | null = db, userId: number | null = null, nodeName = 'node'): Promise<any> {
    if (strval(config?.['agent_type'] ?? '') === 'dispatcher') return null;
    const inline = OutputSchemaCompile.normalize(config?.['output_schema'] ?? null);
    if (inline !== null) return inline;
    if (truthy(config?.['output_schema_id'] ?? null) && ex !== null) {
      const id = intval(config['output_schema_id']);
      const row = (await sql<any>`SELECT * FROM workflow_schemas WHERE id = ${id}`.execute(ex)).rows[0];
      const schema = row ? hydrateSchema(row) : null;
      if (schema && (userId === null || schema.userId === userId)) {
        return OutputSchemaCompile.normalize({
          name: schema.name, description: schema.description, strict: schema.strict, schema: schema.schemaJson,
        });
      }
      throw new Error(OutputSchemaCompile.missingSavedMessage(nodeName, config['output_schema_id']));
    }
    return null;
  }

  /** OutputSchema::missingSavedMessage(): why a compile stops on a saved output schema not found among the user's. */
  static missingSavedMessage(nodeName: string, id: any): string {
    return 'Node "' + nodeName + '": saved output schema #' + strval(id)
      + " was not found among your schemas. Pick another one in the node's form, or remove it.";
  }

  /** OutputSchema::refuseUnsupported(): a compile refuses a node with a schema on a provider that cannot force it. */
  static refuseUnsupported(schema: any, provider: string, nodeName: string): void {
    if (schema !== null && schema !== undefined && !OutputSchemaCompile.supportedByKey(provider)) {
      throw new Error('Node "' + nodeName + '": ' + OutputSchemaCompile.unsupportedMessage(provider));
    }
  }

  /** OutputSchema::unsupportedMessage(): why a node with an output schema cannot run on this provider. */
  static unsupportedMessage(providerName: string): string {
    const name = trim(providerName) !== '' ? providerLabel(providerName) : 'This provider';
    return `${name} can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, or remove its output schema.`;
  }

  /** OutputSchema::copilotCompileRefusal(): a GitHub Copilot compile refuses a node with an output schema. */
  static copilotCompileRefusal(nodeName: string): string {
    return 'Node "' + nodeName + '" has an output schema, but this program would run through GitHub Copilot, which can\'t apply one. '
      + "Remove the node's output schema, or compile with your own Claude, OpenAI or Gemini key instead of Copilot.";
  }

  /** PHP is_numeric($userId) ? (int) $userId : null, as the compilers pass the caller to ofNode(). */
  static userIdOf(userId: any): number | null {
    if (userId === null || userId === undefined) return null;
    const s = String(userId).trim();
    return /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(s) ? Math.trunc(Number(s)) : null;
  }
}
