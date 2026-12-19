// Checks a JSON value against the JSON Schema subset the orchestrator's tool schemas use. Any other keyword
// fails the check, so a schema can only ever reject more than it says, never less.
const KEYWORDS = new Set(["type", "const", "enum", "required", "properties", "additionalProperties", "items",
  "minimum", "maximum", "minItems", "maxItems", "minLength", "maxLength", "pattern", "anyOf", "description"])
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const hasOwn = (object, key) => Object.hasOwn(object, key)
const TYPES = { object: isObject, array: Array.isArray, string: (value) => typeof value === "string",
  integer: Number.isSafeInteger, number: Number.isFinite, boolean: (value) => typeof value === "boolean",
  null: (value) => value === null }

export function checkRequest(schema, value) {
  if (!isObject(schema) || Object.keys(schema).some((key) => !KEYWORDS.has(key))) return false
  if (hasOwn(schema, "additionalProperties") && schema.additionalProperties !== false) return false
  if (typeof value === "number" && !Number.isFinite(value)) return false
  if (schema.type !== undefined && !(typeof schema.type === "string" && hasOwn(TYPES, schema.type)
    && TYPES[schema.type](value))) return false
  if (schema.const !== undefined && value !== schema.const) return false
  if (schema.enum !== undefined && !schema.enum.includes(value)) return false
  if (hasOwn(schema, "pattern")) {
    // A broken pattern fails closed whatever the value is, so the schema error can never pass as a valid value.
    let regex
    try {
      if (typeof schema.pattern !== "string") return false
      regex = new RegExp(schema.pattern)
    } catch {
      return false
    }
    if (typeof value === "string" && !regex.test(value)) return false
  }
  if (hasOwn(schema, "anyOf") && !(Array.isArray(schema.anyOf) && schema.anyOf.length > 0
    && schema.anyOf.some((branch) => checkRequest(branch, value)))) return false
  if (typeof value === "string") {
    const length = [...value].length
    if (schema.minLength !== undefined && length < schema.minLength) return false
    if (schema.maxLength !== undefined && length > schema.maxLength) return false
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) return false
    if (schema.maximum !== undefined && value > schema.maximum) return false
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return false
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return false
    if (schema.items !== undefined && !value.every((item) => checkRequest(schema.items, item))) return false
  }
  if (isObject(value)) {
    const properties = schema.properties ?? {}
    if ((schema.required ?? []).some((key) => !hasOwn(value, key))) return false
    for (const key of Object.keys(value)) {
      if (hasOwn(properties, key)) {
        if (!checkRequest(properties[key], value[key])) return false
      } else if (schema.additionalProperties === false) return false
    }
  }
  return true
}
