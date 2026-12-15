// Compact schema text. Args render as a one-line TypeScript type; returns list field names, keeping literal
// discriminants (`ok: true`, `kind: "error"`) and expanding nested objects and arrays of objects.
type Schema = Record<string, unknown>;
type Walk = { root: unknown; open: Set<object>; refs: number; nodes: number };
const isSchema = (value: unknown): value is Schema => typeof value === "object" && value !== null && !Array.isArray(value);
const branches = (schema: Schema) => Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : undefined;
const hasProperties = (schema: Schema) => isSchema(schema.properties) && Object.keys(schema.properties).length > 0;
const union = (parts: string[]) => [...new Set(parts)].join(" | ") || "never";
const key = (name: string) => /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name);
const literal = (value: unknown) => JSON.stringify(value) ?? "unknown";
const requiredOf = (schema: Schema) => new Set(Array.isArray(schema.required) ? schema.required : []);

// True when `op` (" | " or " & ") separates `type` outside brackets and string literals.
function topLevel(type: string, op: string): boolean {
	let depth = 0;
	for (let i = 0; i < type.length; i++) {
		const char = type[i];
		if (char === '"') while (++i < type.length && type[i] !== '"') { if (type[i] === "\\") i++; }
		else if ("{[(".includes(char)) depth++;
		else if ("}])".includes(char)) depth--;
		else if (depth === 0 && type.startsWith(op, i)) return true;
	}
	return false;
}
const arrayOf = (type: string) => topLevel(type, " | ") || topLevel(type, " & ") ? "(" + type + ")[]" : type + "[]";

function pointer(root: unknown, ref: string): unknown {
	if (ref === "#") return root;
	if (!ref.startsWith("#/")) return undefined;
	let node = root;
	for (const raw of ref.slice(2).split("/")) {
		let part: string;
		try { part = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~"); } catch { return undefined; }
		node = (isSchema(node) || Array.isArray(node)) && Object.hasOwn(node, part) ? (node as Schema)[part] : undefined;
	}
	return node;
}

// Resolves local "#/..." refs before rendering; cycles, other refs, and more than 32 expansions use `fallback`.
function visit<T>(schema: unknown, walk: Walk, fallback: T, render: (schema: Schema) => T): T {
	if (++walk.nodes > 10_000) throw new Error("schema too large");
	if (!isSchema(schema)) return fallback;
	if (typeof schema.$ref !== "string") return render(schema);
	const target = pointer(walk.root, schema.$ref);
	if (!isSchema(target) || walk.open.has(target) || ++walk.refs > 32) return fallback;
	walk.open.add(target);
	try { return visit(target, walk, fallback, render); } finally { walk.open.delete(target); }
}

function typeOf(schema: unknown, walk: Walk, describe = false): string {
	if (schema === false) return "never";
	return visit(schema, walk, "unknown", (s) => {
		if ("const" in s) return literal(s.const);
		if (Array.isArray(s.enum)) return union(s.enum.map(literal));
		const options = branches(s);
		if (options || Array.isArray(s.allOf)) {
			// Sibling properties intersect with combinators; parts that add nothing (`unknown`) are dropped.
			const parts = [
				...(hasProperties(s) ? [objectOf(s, walk, describe)] : []),
				...(options ? [union(options.map((option) => typeOf(option, walk)))] : []),
				...(Array.isArray(s.allOf) ? s.allOf.map((part) => typeOf(part, walk)) : []),
			];
			const kept = [...new Set(parts.filter((part) => part !== "unknown"))];
			return kept.length > 1 ? kept.map((part) => topLevel(part, " | ") ? "(" + part + ")" : part).join(" & ") : kept[0] ?? "unknown";
		}
		if (Array.isArray(s.type)) return union(s.type.map((type) => typeOf({ ...s, type }, walk, describe)));
		if (s.type === "string" || s.type === "number" || s.type === "boolean" || s.type === "null") return s.type;
		if (s.type === "integer") return "number";
		if (s.type === "array" || Array.isArray(s.prefixItems)) {
			const tuple = Array.isArray(s.prefixItems) ? s.prefixItems : Array.isArray(s.items) ? s.items : undefined;
			if (tuple) return "[" + tuple.map((item) => typeOf(item, walk)).join(", ") + "]";
			return isSchema(s.items) ? arrayOf(typeOf(s.items, walk)) : "unknown[]";
		}
		return s.type === "object" || isSchema(s.properties) ? objectOf(s, walk, describe) : "unknown";
	});
}

// Boolean additionalProperties is ignored when properties exist; schema-valued ones become an index signature.
function objectOf(schema: Schema, walk: Walk, describe: boolean): string {
	const required = requiredOf(schema);
	const properties = isSchema(schema.properties) ? Object.entries(schema.properties) : [];
	const fields = properties.map(([name, property]) => ({
		text: key(name) + (required.has(name) ? "" : "?") + ": " + typeOf(property, walk),
		note: describe && isSchema(property) && typeof property.description === "string" ? property.description.replace(/\s+/g, " ").trim() : "",
	}));
	const patterns = isSchema(schema.patternProperties) ? Object.values(schema.patternProperties) : [];
	const index = [schema.additionalProperties, ...patterns].filter(isSchema);
	if (index.length) fields.push({ text: "[key: string]: " + union(index.map((value) => typeOf(value, walk))), note: "" });
	else if (!isSchema(schema.properties) && schema.additionalProperties !== false) fields.push({ text: "[key: string]: unknown", note: "" });
	if (!fields.length) return "{}";
	if (fields.some((field) => field.note)) {
		return "{\n" + fields.map((field) => "  " + field.text + ";" + (field.note ? " // " + field.note : "")).join("\n") + "\n}";
	}
	return "{ " + fields.map((field) => field.text).join("; ") + " }";
}

// Lookahead runs on a copy so probing does not spend the ref budget.
const hasFields = (schema: unknown, walk: Walk, probe: Walk = { ...walk }): boolean => visit(schema, probe, false, (s) => {
	const options = branches(s);
	return options ? options.some((option) => hasFields(option, walk, probe)) : hasProperties(s);
});

function fieldsOf(schema: unknown, walk: Walk, depth: number): string {
	return visit(schema, walk, "unknown", (s) => {
		if ("const" in s || Array.isArray(s.enum)) return typeOf(s, walk);
		const options = branches(s);
		if (options) return union(options.map((option) => fieldsOf(option, walk, depth)));
		if (s.type === "array" && isSchema(s.items)) return arrayOf(fieldsOf(s.items, walk, depth));
		if (!hasProperties(s)) return typeOf(s, walk);
		const required = requiredOf(s);
		return "{ " + Object.entries(s.properties as Schema).map(([name, property]) =>
			key(name) + (required.has(name) ? "" : "?") + detail(property, walk, depth)).join(", ") + " }";
	});
}

// A field shows its literal value, or its nested fields while depth remains; otherwise only its name.
function detail(property: unknown, walk: Walk, depth: number): string {
	const text = visit(property, walk, "", (s) => {
		if ("const" in s) return literal(s.const);
		if (Array.isArray(s.enum) && s.enum.length === 1) return literal(s.enum[0]);
		if (depth <= 0) return "";
		if (hasFields(s, walk)) return fieldsOf(s, walk, depth - 1);
		return s.type === "array" && hasFields(s.items, walk) ? arrayOf(fieldsOf(s.items, walk, depth - 1)) : "";
	});
	return text ? ": " + text : "";
}

// The root counts as open, so "#" refs inside it are cycles.
const walker = (root: unknown): Walk => ({ root, open: new Set(isSchema(root) ? [root] : []), refs: 0, nodes: 0 });
export const renderType = (schema: unknown, argDescriptions = false) =>
	typeOf(schema, walker(schema), argDescriptions);
export const renderFields = (schema: unknown, depth = 2) => fieldsOf(schema, walker(schema), depth);
