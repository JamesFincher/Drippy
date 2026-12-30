import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SCHEMAS_DIR = path.join(__dirname, "schemas");

const schemaCache = new Map();

function normalizeSchemaFilename(name) {
  if (typeof name !== "string" || !name.trim()) {
    throw new Error("Schema name must be a non-empty string");
  }
  let cleaned = name.trim();
  if (cleaned.startsWith("./")) cleaned = cleaned.slice(2);
  if (cleaned.includes("/") || cleaned.includes("\\") || cleaned.includes("..")) {
    throw new Error(`Invalid schema filename '${name}' (must be a local schema name under cli/design/schemas)`);
  }
  if (!cleaned.endsWith(".json")) {
    cleaned = cleaned.endsWith(".schema") ? `${cleaned}.json` : `${cleaned}.schema.json`;
  }
  return cleaned;
}

export function loadSchema(schemaName) {
  const filename = normalizeSchemaFilename(schemaName);
  if (schemaCache.has(filename)) {
    return schemaCache.get(filename);
  }
  const fullPath = path.join(SCHEMAS_DIR, filename);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Schema file not found: ${filename}`);
  }
  const parsed = JSON.parse(fs.readFileSync(fullPath, "utf8"));
  schemaCache.set(filename, parsed);
  return parsed;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object") {
    const keysA = Object.keys(a).sort();
    const keysB = Object.keys(b).sort();
    if (keysA.length !== keysB.length) return false;
    for (let i = 0; i < keysA.length; i++) {
      if (keysA[i] !== keysB[i]) return false;
      if (!deepEqual(a[keysA[i]], b[keysB[i]])) return false;
    }
    return true;
  }
  return false;
}

function matchesJsonType(value, expectedType) {
  switch (expectedType) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    default:
      return false;
  }
}

function resolvePointer(rootSchema, pointer) {
  if (!pointer || pointer === "#") return rootSchema;
  const trimmed = pointer.startsWith("#/") ? pointer.slice(2) : pointer.replace(/^#/, "");
  const parts = trimmed.split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cur = rootSchema;
  for (const part of parts) {
    if (cur && typeof cur === "object" && Object.prototype.hasOwnProperty.call(cur, part)) {
      cur = cur[part];
    } else {
      throw new Error(`Unresolved JSON pointer '${pointer}'`);
    }
  }
  return cur;
}

function resolveRef(refStr, rootSchema) {
  if (typeof refStr !== "string" || !refStr.trim()) {
    throw new Error(`Invalid $ref '${refStr}'`);
  }
  const hashIdx = refStr.indexOf("#");
  if (hashIdx === 0) {
    return { schema: resolvePointer(rootSchema, refStr), root: rootSchema };
  }
  const filePart = hashIdx < 0 ? refStr : refStr.slice(0, hashIdx);
  const pointerPart = hashIdx < 0 ? "" : refStr.slice(hashIdx);
  const loadedRoot = loadSchema(filePart);
  const target = pointerPart ? resolvePointer(loadedRoot, pointerPart) : loadedRoot;
  return { schema: target, root: loadedRoot };
}

function validateNode(schema, value, rootSchema, instancePath, errors, depth = 0) {
  if (depth > 64) {
    errors.push({ path: instancePath || "/", keyword: "$ref", message: "Maximum schema recursion depth exceeded" });
    return;
  }
  if (typeof schema === "boolean") {
    if (!schema) {
      errors.push({ path: instancePath || "/", keyword: "schema", message: "Value rejected by false schema" });
    }
    return;
  }
  if (!schema || typeof schema !== "object") {
    errors.push({ path: instancePath || "/", keyword: "schema", message: "Invalid schema node" });
    return;
  }

  if (typeof schema.$ref === "string") {
    let resolved;
    try {
      resolved = resolveRef(schema.$ref, rootSchema);
    } catch (err) {
      errors.push({ path: instancePath || "/", keyword: "$ref", message: err.message });
      return;
    }
    validateNode(resolved.schema, value, resolved.root, instancePath, errors, depth + 1);
  }

  if (Object.prototype.hasOwnProperty.call(schema, "const")) {
    if (!deepEqual(value, schema.const)) {
      errors.push({
        path: instancePath || "/",
        keyword: "const",
        message: `Expected constant ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`,
      });
    }
  }

  if (Array.isArray(schema.enum)) {
    const matched = schema.enum.some((candidate) => deepEqual(value, candidate));
    if (!matched) {
      errors.push({
        path: instancePath || "/",
        keyword: "enum",
        message: `Value ${JSON.stringify(value)} is not in enum ${JSON.stringify(schema.enum)}`,
      });
    }
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    const typeOk = allowedTypes.some((t) => matchesJsonType(value, t));
    if (!typeOk) {
      errors.push({
        path: instancePath || "/",
        keyword: "type",
        message: `Expected type ${allowedTypes.join("|")}, got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`,
      });
      return;
    }
  }

  if (Array.isArray(schema.oneOf)) {
    let matchCount = 0;
    const branchErrorSummaries = [];
    for (let i = 0; i < schema.oneOf.length; i++) {
      const subErrors = [];
      validateNode(schema.oneOf[i], value, rootSchema, instancePath, subErrors, depth + 1);
      if (subErrors.length === 0) {
        matchCount++;
      } else {
        branchErrorSummaries.push(`branch[${i}]: ${subErrors[0].message}`);
      }
    }
    if (matchCount !== 1) {
      errors.push({
        path: instancePath || "/",
        keyword: "oneOf",
        message:
          matchCount === 0
            ? `Value matched 0 oneOf branches (${branchErrorSummaries.join("; ")})`
            : `Value matched ${matchCount} oneOf branches (expected exactly 1)`,
      });
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push({
        path: instancePath || "/",
        keyword: "minLength",
        message: `String length ${value.length} is less than minLength ${schema.minLength}`,
      });
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      errors.push({
        path: instancePath || "/",
        keyword: "maxLength",
        message: `String length ${value.length} exceeds maxLength ${schema.maxLength}`,
      });
    }
    if (typeof schema.pattern === "string") {
      const re = new RegExp(schema.pattern);
      if (!re.test(value)) {
        errors.push({
          path: instancePath || "/",
          keyword: "pattern",
          message: `String '${value}' does not match pattern /${schema.pattern}/`,
        });
      }
    }
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push({
        path: instancePath || "/",
        keyword: "minimum",
        message: `Value ${value} is less than minimum ${schema.minimum}`,
      });
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push({
        path: instancePath || "/",
        keyword: "maximum",
        message: `Value ${value} exceeds maximum ${schema.maximum}`,
      });
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push({
        path: instancePath || "/",
        keyword: "minItems",
        message: `Array length ${value.length} is less than minItems ${schema.minItems}`,
      });
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push({
        path: instancePath || "/",
        keyword: "maxItems",
        message: `Array length ${value.length} exceeds maxItems ${schema.maxItems}`,
      });
    }
    if (schema.items !== undefined) {
      for (let i = 0; i < value.length; i++) {
        validateNode(schema.items, value[i], rootSchema, `${instancePath}/${i}`, errors, depth + 1);
      }
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, reqKey)) {
          errors.push({
            path: `${instancePath}/${reqKey}`,
            keyword: "required",
            message: `Missing required property '${reqKey}'`,
          });
        }
      }
    }

    const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    for (const key of Object.keys(value)) {
      if (Object.prototype.hasOwnProperty.call(props, key)) {
        validateNode(props[key], value[key], rootSchema, `${instancePath}/${key}`, errors, depth + 1);
      } else if (schema.additionalProperties === false) {
        errors.push({
          path: `${instancePath}/${key}`,
          keyword: "additionalProperties",
          message: `Additional property '${key}' is not allowed`,
        });
      } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        validateNode(schema.additionalProperties, value[key], rootSchema, `${instancePath}/${key}`, errors, depth + 1);
      }
    }
  }
}

/**
 * Validates `data` against a named schema in `cli/design/schemas/` or a schema object.
 * Deterministic and zero-dependency.
 */
export function validateAgainstSchema(schemaNameOrObj, data) {
  const rootSchema = typeof schemaNameOrObj === "string" ? loadSchema(schemaNameOrObj) : schemaNameOrObj;
  const errors = [];
  validateNode(rootSchema, data, rootSchema, "", errors, 0);
  return {
    ok: errors.length === 0,
    errors,
  };
}
