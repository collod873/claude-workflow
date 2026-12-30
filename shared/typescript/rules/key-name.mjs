export function keyName(node, computed) {
  if (!computed && node.type === "Identifier") return node.name;
  return node.type === "Literal" ? node.value : null;
}
