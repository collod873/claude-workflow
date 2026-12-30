import { keyName } from "./key-name.mjs";

const RESPONSES = new Set(["Response", "NextResponse"]);
const REQUEST_NAMES = new Set(["request", "req"]);
const REQUEST_TYPES = new Set(["Request", "NextRequest"]);
const REQUEST_ADDRESSES = new Set(["url", "nextUrl"]);
const PARTS_NAMING_THE_HOST = new Set(["href", "origin", "host", "hostname"]);
const KEEPS_THE_ADDRESS = new Set(["clone", "toString", "toJSON"]);
const REQUEST = "request";
const ADDRESS = "address";
const STILL_BEFORE_THE_PATH = /^(?:[a-z]*:?\/\/)?[^/?#]*$/i;
const INTERPOLATED = "x";

function isResponseRedirect({ callee }) {
  return (
    callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    RESPONSES.has(callee.object.name) &&
    keyName(callee.property, callee.computed) === "redirect"
  );
}

function definitionOf(sourceCode, identifier) {
  let scope = sourceCode.getScope(identifier);
  while (scope && !scope.set.has(identifier.name)) scope = scope.upper;
  return scope?.set.get(identifier.name).defs[0];
}

function isTypedAsRequest(definition) {
  if (definition?.type !== "Parameter") return false;
  const type = definition.name.typeAnnotation?.typeAnnotation;
  return type?.type === "TSTypeReference" && REQUEST_TYPES.has(type.typeName.name);
}

function isNamedAsRequest(name, definition) {
  const assignedWhole = definition?.type === "Variable" && definition.node.id.type === "Identifier";
  return REQUEST_NAMES.has(name) && !assignedWhole;
}

function keysTo(pattern, name) {
  if (pattern === name) return [];
  if (pattern?.type === "AssignmentPattern") return keysTo(pattern.left, name);
  if (pattern?.type !== "ObjectPattern") return null;
  for (const { key, computed, value } of pattern.properties) {
    const deeper = keysTo(value, name);
    if (deeper) return [keyName(key, computed), ...deeper];
  }
  return null;
}

function memberKind(kind, key) {
  if (kind === REQUEST && REQUEST_ADDRESSES.has(key)) return ADDRESS;
  if (kind === ADDRESS && PARTS_NAMING_THE_HOST.has(key)) return ADDRESS;
  return null;
}

function textPieces(node) {
  if (node.type === "BinaryExpression" && node.operator === "+") {
    return [...textPieces(node.left), ...textPieces(node.right)];
  }
  if (node.type === "TemplateLiteral") {
    return node.quasis.flatMap(({ value }, index) => [
      value.cooked,
      ...(node.expressions[index] ? textPieces(node.expressions[index]) : []),
    ]);
  }
  return [node.type === "Literal" ? String(node.value) : node];
}

function piecesNamingTheHost(node) {
  let before = "";
  return textPieces(node).filter((piece) => {
    const namesTheHost = STILL_BEFORE_THE_PATH.test(before);
    before += typeof piece === "string" ? piece : INTERPOLATED;
    return namesTheHost && typeof piece !== "string";
  });
}

function requestKindReader(sourceCode) {
  const following = new Set();

  function assignedKind({ name, node }) {
    const keys = keysTo(node.id, name);
    return keys?.reduce(memberKind, kindOf(node.init));
  }

  function identifierKind(identifier) {
    const definition = definitionOf(sourceCode, identifier);
    if (isTypedAsRequest(definition) || isNamedAsRequest(identifier.name, definition)) {
      return REQUEST;
    }
    if (definition?.type !== "Variable" || following.has(definition)) return null;
    following.add(definition);
    const kind = assignedKind(definition);
    following.delete(definition);
    return kind;
  }

  function callKind({ callee }) {
    if (callee.type !== "MemberExpression") return null;
    const keeps = KEEPS_THE_ADDRESS.has(keyName(callee.property, callee.computed));
    return keeps ? kindOf(callee.object) : null;
  }

  const addressAmong = (nodes) => (nodes.some((node) => kindOf(node) === ADDRESS) ? ADDRESS : null);

  function kindOf(node) {
    switch (node?.type) {
      case "Identifier":
        return identifierKind(node);
      case "MemberExpression":
        return memberKind(kindOf(node.object), keyName(node.property, node.computed));
      case "NewExpression":
        return node.callee.name === "URL" ? addressAmong(node.arguments) : null;
      case "CallExpression":
        return callKind(node);
      case "BinaryExpression":
      case "TemplateLiteral":
        return addressAmong(piecesNamingTheHost(node).filter((piece) => piece !== node));
      case "ConditionalExpression":
        return addressAmong([node.consequent, node.alternate]);
      case "LogicalExpression":
        return addressAmong([node.left, node.right]);
      case "ChainExpression":
      case "TSAsExpression":
      case "TSNonNullExpression":
      case "TSSatisfiesExpression":
        return kindOf(node.expression);
      default:
        return null;
    }
  }

  return kindOf;
}

export const noRedirectToRequestAddress = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Ban a Response.redirect or NextResponse.redirect whose address is built from the request's own.",
    },
    schema: [],
    messages: {
      requestAddress:
        "Redirect built from the request's own address: behind a host's proxy that is https://localhost:8080, so the person is sent to their own computer. Build it from the app's configured address, new URL(path, <the app's base URL from its env>). A test that hands the route a request with a real host never shows this.",
    },
  },
  create(context) {
    const kindOf = requestKindReader(context.sourceCode);
    return {
      CallExpression(node) {
        if (isResponseRedirect(node) && kindOf(node.arguments[0]) === ADDRESS) {
          context.report({ node, messageId: "requestAddress" });
        }
      },
    };
  },
};
