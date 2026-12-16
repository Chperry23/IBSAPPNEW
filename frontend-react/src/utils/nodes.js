// Helpers shared by pages that display DeltaV nodes.

/**
 * True if the node is redundant. The canonical column is `redundant`, which
 * holds the CSV text ("Yes"/"No") for imported nodes; older rows may carry a
 * boolean/number or the legacy `is_redundant` flag.
 */
export function isRedundant(node) {
  if (!node) return false;
  const value = node.redundant ?? node.is_redundant;
  if (typeof value === 'string') return ['yes', 'true', '1', 'y'].includes(value.trim().toLowerCase());
  return Boolean(value);
}
