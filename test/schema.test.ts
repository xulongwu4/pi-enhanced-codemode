import { test } from "bun:test";
import assert from "node:assert/strict";
import { renderFields, renderType } from "../src/schema.ts";

const obj = (properties: object, required: string[] = [], extra = {}) => ({ type: "object", properties, required, ...extra });

test("object properties, order and index signatures", () => {
	assert.equal(renderType(obj({ command: { type: "string" }, timeout: { type: "number" } }, ["command"])), "{ command: string; timeout?: number }");
	assert.equal(renderType(obj({ b: { type: "string" }, a: { type: "string" } }, ["b", "a"])), "{ b: string; a: string }", "schema property order");
	assert.equal(renderType(obj({ text: { type: "string" } }, ["text"], { additionalProperties: true })), "{ text: string }", "boolean additionalProperties ignored");
	assert.equal(renderType(obj({}, [], {})), "{}", "empty properties render as an empty object");
	assert.equal(renderType({ type: "object" }), "{ [key: string]: unknown }");
	assert.equal(renderType({ type: "object", additionalProperties: false }), "{}");
	assert.equal(renderType({ type: "object", additionalProperties: { type: "number" } }), "{ [key: string]: number }");
	assert.equal(renderType(obj({ metadata: { type: "object", patternProperties: { "^.*$": {} } } })), "{ metadata?: { [key: string]: unknown } }");
});

test("unions, intersections and array precedence", () => {
	assert.equal(renderType({ type: "string", enum: ["a", "b", "a"] }), '"a" | "b"');
	assert.equal(renderType({ anyOf: [{ const: "after" }, { const: "before" }] }), '"after" | "before"');
	assert.equal(renderType({ type: ["integer", "null"] }), "number | null");
	assert.equal(renderType({ type: "array", items: { anyOf: [{ type: "string" }, { type: "integer" }] } }), "(string | number)[]");
	assert.equal(renderType({ type: "array", items: obj({ a: { enum: ["x", "y"] } }, ["a"]) }), '{ a: "x" | "y" }[]', "inner unions need no parentheses");
	assert.equal(renderType({ type: "array", items: { enum: ["a | b", "c"] } }), '("a | b" | "c")[]');
	assert.equal(renderType({ type: "array", items: { const: "a | b" } }), '"a | b"[]', "operators inside literals are ignored");
	assert.equal(renderType({ type: "array" }), "unknown[]");
	assert.equal(renderType({ allOf: [obj({ a: { type: "string" } }, ["a"]), { anyOf: [{ type: "string" }, { type: "number" }] }] }), "{ a: string } & (string | number)");
});

test("quoted keys, empty schemas and missing notes", () => {
	assert.equal(renderType(obj({ "odd-name": { type: "boolean" } })), '{ "odd-name"?: boolean }');
	assert.equal(renderType(obj({ x: { type: "string" } }, ["x"]), true), "{ x: string }", "no notes stays one line");
	assert.equal(renderType(false), "never");
	assert.equal(renderType({}), "unknown");
});

test("local references, cycles, escapes and expansion limits", () => {
	const refs = { type: "object", required: ["root"], $defs: { Node: obj({ name: { type: "string" }, child: { $ref: "#/$defs/Node" } }, ["name"]) },
		properties: { root: { $ref: "#/$defs/Node" }, again: { $ref: "#/$defs/Node" }, self: { $ref: "#" }, remote: { $ref: "https://example.com/s" }, missing: { $ref: "#/$defs/None" } } };
	assert.equal(renderType(refs), "{ root: { name: string; child?: unknown }; again?: { name: string; child?: unknown }; self?: unknown; remote?: unknown; missing?: unknown }",
		"local refs resolve once per branch; cycles, remote, and missing refs are unknown");
	const many = { type: "object", $defs: { S: { type: "string" } }, properties: Object.fromEntries(Array.from({ length: 34 }, (_, i) => ["p" + i, { $ref: "#/$defs/S" }])) };
	assert.match(renderType(many), /p31\?: string; p32\?: unknown; p33\?: unknown/, "ref expansion cap");
	assert.equal(renderType({ $ref: "#/$defs/a~1b", $defs: { "a/b": { type: "boolean" } } }), "boolean", "JSON pointer escapes");
	assert.equal(renderType({ $ref: "#/$defs/100%", $defs: {} }), "unknown", "malformed pointer escapes are unresolvable");
});

test("sibling properties, required-only variants and tuples", () => {
	assert.equal(renderType(obj({ a: { type: "string" } }, ["a"], { allOf: [obj({ b: { type: "number" } })] })), "{ a: string } & { b?: number }", "sibling properties with allOf");
	assert.equal(renderType(obj({ a: { type: "string" }, b: { type: "string" } }, [], { oneOf: [{ required: ["a"] }, { required: ["b"] }] })), "{ a?: string; b?: string }", "required-only oneOf keeps properties");
	assert.equal(renderType({ type: "array", prefixItems: [{ type: "string" }, { type: "integer" }] }), "[string, number]");
	assert.equal(renderType({ type: "array", items: [{ type: "boolean" }] }), "[boolean]", "draft-07 tuple items");
});

test("result discriminants, depth, arrays and primitive variants", () => {
	const failure = obj({ ok: { type: "boolean", const: false }, kind: { const: "error" }, error: obj({ code: { type: "string" }, message: { type: "string" } }, ["code", "message"]) }, ["ok", "kind", "error"]);
	const line = obj({ line: { type: "integer" }, anchor: { type: "string" } }, ["line", "anchor"]);
	const grepResult = { anyOf: [obj({ ok: { const: true }, kind: { const: "grep" }, matches: { type: "integer" },
		results: { type: "array", items: obj({ path: { type: "string" }, lines: { type: "array", items: line } }, ["path", "lines"]) } },
		["ok", "kind", "matches", "results"]), failure] };
	assert.equal(renderFields(grepResult), '{ ok: true, kind: "grep", matches, results: { path, lines: { line, anchor }[] }[] } | { ok: false, kind: "error", error: { code, message } }');
	assert.equal(renderFields(grepResult, 1), '{ ok: true, kind: "grep", matches, results: { path, lines }[] } | { ok: false, kind: "error", error: { code, message } }');
	assert.equal(renderFields(grepResult, 0), '{ ok: true, kind: "grep", matches, results } | { ok: false, kind: "error", error }', "literals survive at depth 0");
	assert.equal(renderFields({ anyOf: [obj({ type: { const: "image" }, data: { type: "string" } }, ["type", "data"]), { type: "string" }] }),
		'{ type: "image", data } | string', "non-object variants render as types");
	assert.equal(renderFields(obj({ memories: { type: "array", items: { anyOf: [obj({ id: {}, truncated: { const: false } }, ["id"]), obj({ id: {}, truncated: { const: true } }, ["id", "truncated"])] } },
		status: { enum: ["saved"] }, mode: { enum: ["a", "b"] } })), "{ memories?: ({ id, truncated?: false } | { id, truncated: true })[], status?: \"saved\", mode? }");
	assert.equal(renderFields(obj({ next: { anyOf: [line, { type: "null" }] } })), "{ next?: { line, anchor } | null }");
	assert.equal(renderFields({ type: "array", items: line }), "{ line, anchor }[]");
	assert.equal(renderFields({ type: "string" }), "string");
	assert.equal(renderFields({ type: "array", items: { type: "array", items: line } }), "{ line, anchor }[][]", "nested arrays keep field names");
});

test("result lookahead does not spend the reference budget", () => {
	const defs = { S: { const: "ok" }, Line: obj({ line: { type: "integer" } }, ["line"]) };
	const props = Object.fromEntries([["first", { $ref: "#/$defs/S" }], ...Array.from({ length: 31 }, (_, i) => ["p" + i, { type: "array", items: { $ref: "#/$defs/Line" } }])]);
	assert.match(renderFields({ ...obj(props), $defs: defs }), /p30\?: \{ line \}\[\] \}$/, "lookahead does not spend the ref budget");
});

test("recursive result references", () => {
	assert.equal(renderFields({ $ref: "#/$defs/R", $defs: { R: obj({ me: { $ref: "#/$defs/R" } }) } }), "{ me? }", "recursive results stop at the cycle");
});
