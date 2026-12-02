// Checks every gallery template and the manifest that lists them, the same way the
// StratoNext app does when it imports one, plus the repository's own layout rules:
//
// - each templates/<provider>/<id>.yaml has a frontmatter block and a body, and the
//   two merged validate against the template JSON Schema the platform serves;
// - the file name matches its `id`, and its folder is its `cloudProvider` in lowercase;
// - templates/index.json is a list with one entry per template file, no duplicate ids,
//   every `path` exists, and every entry's fields match the file's frontmatter.
//
// Usage: node scripts/validate-templates.mjs [schema URL]
// The schema URL defaults to the production API's; set TEMPLATE_SCHEMA_URL or pass it
// as an argument to check against another release.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { parse, parseAllDocuments } from "yaml";

const DEFAULT_SCHEMA_URL = "https://api.prod.stratonext.com/v1/templates/schema";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATES_DIR = join(ROOT, "templates");
const MANIFEST_PATH = join(TEMPLATES_DIR, "index.json");
// Manifest fields that repeat the template's frontmatter and must stay in sync with it.
const MIRRORED_FIELDS = ["id", "name", "description", "cloudProvider", "category"];

const errors = [];
const fail = (where, message) => errors.push(`${where}: ${message}`);

/** Collapses whitespace, so a folded YAML string compares equal to its one-line copy. */
const normalize = (value) =>
	typeof value === "string" ? value.replace(/\s+/g, " ").trim() : value;

/** Every .yaml file under `dir`, as paths relative to the repository root. */
function listTemplateFiles(dir) {
	return readdirSync(dir).flatMap((name) => {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) return listTemplateFiles(full);
		return name.endsWith(".yaml") || name.endsWith(".yml")
			? [relative(ROOT, full)]
			: [];
	});
}

async function fetchSchema(url) {
	const response = await fetch(url);
	if (!response.ok) {
		throw new Error(`Fetching the schema from ${url} failed (${response.status})`);
	}
	return parse(await response.text());
}

/** Parses a template file into its frontmatter and the merged template, or null. */
function readTemplate(path) {
	const docs = parseAllDocuments(readFileSync(join(ROOT, path), "utf8"));
	if (docs.length !== 2) {
		fail(path, 'needs a frontmatter block and a body, separated by "---"');
		return null;
	}
	const parseErrors = docs.flatMap((d) => d.errors);
	if (parseErrors.length > 0) {
		for (const e of parseErrors) fail(path, `YAML error: ${e.message}`);
		return null;
	}
	const [frontmatter, body] = docs.map((d) => d.toJS());
	if (typeof frontmatter !== "object" || frontmatter === null) {
		fail(path, "frontmatter is not a YAML mapping");
		return null;
	}
	if (typeof body !== "object" || body === null) {
		fail(path, "body is not a YAML mapping");
		return null;
	}
	return { frontmatter, template: { ...frontmatter, ...body } };
}

function readManifest() {
	let manifest;
	try {
		manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
	} catch (e) {
		fail("templates/index.json", `is not valid JSON: ${e.message}`);
		return [];
	}
	if (!Array.isArray(manifest)) {
		fail("templates/index.json", "must be a list of templates");
		return [];
	}
	return manifest;
}

async function main() {
	const schemaUrl =
		process.argv[2] ?? process.env.TEMPLATE_SCHEMA_URL ?? DEFAULT_SCHEMA_URL;
	const schema = await fetchSchema(schemaUrl);
	const ajv = new Ajv2020({ allErrors: true, strict: false });
	const validate = ajv.compile(schema);

	// Templates, by file path.
	const frontmatterByPath = new Map();
	const files = listTemplateFiles(TEMPLATES_DIR);
	for (const path of files) {
		const read = readTemplate(path);
		if (!read) continue;
		const { frontmatter, template } = read;
		frontmatterByPath.set(path, frontmatter);
		if (!validate(template)) {
			for (const e of validate.errors ?? []) {
				const extra = e.params?.additionalProperty;
				fail(
					path,
					`${e.instancePath || "(root)"} ${e.message}${extra ? ` ("${extra}")` : ""}`,
				);
			}
		}
		const fileId = basename(path).replace(/\.ya?ml$/, "");
		if (template.id !== fileId) {
			fail(path, `id "${template.id}" must equal the file name "${fileId}"`);
		}
		const folder = basename(dirname(path));
		if (typeof template.cloudProvider === "string" && folder !== template.cloudProvider.toLowerCase()) {
			fail(
				path,
				`lives in "${folder}/" but its cloudProvider is "${template.cloudProvider}" (expected folder "${template.cloudProvider.toLowerCase()}/")`,
			);
		}
	}

	// The manifest.
	const listed = new Set();
	const seenIds = new Set();
	readManifest().forEach((entry, i) => {
		const where = `templates/index.json[${i}]`;
		if (typeof entry !== "object" || entry === null) {
			fail(where, "is not an object");
			return;
		}
		for (const field of [...MIRRORED_FIELDS, "path"]) {
			if (typeof entry[field] !== "string" || entry[field].length === 0) {
				fail(where, `is missing required field "${field}"`);
			}
		}
		if (seenIds.has(entry.id)) fail(where, `duplicate id "${entry.id}"`);
		seenIds.add(entry.id);
		if (typeof entry.path !== "string") return;
		const path = entry.path.replace(/^\/+/, "");
		listed.add(path);
		if (!files.includes(path)) {
			fail(where, `path "${entry.path}" does not exist`);
			return;
		}
		const frontmatter = frontmatterByPath.get(path);
		if (!frontmatter) return; // Already reported as unreadable.
		for (const field of MIRRORED_FIELDS) {
			if (normalize(entry[field]) !== normalize(frontmatter[field])) {
				fail(where, `"${field}" does not match ${path}`);
			}
		}
	});
	for (const path of files) {
		if (!listed.has(path)) fail(path, "is not listed in templates/index.json");
	}

	if (errors.length > 0) {
		console.error(`${errors.length} problem(s) found:\n`);
		for (const e of errors) console.error(`  - ${e}`);
		process.exit(1);
	}
	console.log(`${files.length} template(s) and templates/index.json are valid (schema: ${schemaUrl}).`);
}

main().catch((e) => {
	console.error(e.message);
	process.exit(1);
});
