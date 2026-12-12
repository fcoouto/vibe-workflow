// True for a provider a route rule serves and, when the rule names a model_prefix, for ids that start with it.
export function makeRoutable(rules) {
  return (provider, id) => rules.some((rule) => rule?.provider === provider
    && (rule.model_prefix === undefined || (typeof id === "string" && id.startsWith(rule.model_prefix))))
}
