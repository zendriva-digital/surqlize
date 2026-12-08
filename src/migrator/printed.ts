import type { SurrealSession } from "surrealdb";
import type { DatabaseEntity } from "../schema/ddl/entities";
import type { DefinableSchema } from "../schema/ddl/index";
import { type Diff, diff, printedKey } from "./diff";
import type { CurrentSchema, CurrentTable } from "./introspect";

/**
 * Declared definitions, keyed by {@link printedKey}, mapped to the text the
 * database prints for them.
 */
export type PrintedDefinitions = ReadonlyMap<string, string>;

interface TableInfo {
	fields?: Record<string, string>;
	indexes?: Record<string, string>;
	events?: Record<string, string>;
}

const EMPTY: CurrentSchema = {
	tables: {},
	entities: {
		analyzer: {},
		param: {},
		function: {},
		sequence: {},
		access: {},
		config: {},
	},
};

const ENTITY_KEYS: Record<string, string> = {
	FUNCTION: "functions",
	ANALYZER: "analyzers",
	PARAM: "params",
	SEQUENCE: "sequences",
};

const HEAD =
	/^DEFINE\s+(TABLE|FIELD|INDEX|EVENT|FUNCTION|ANALYZER|PARAM|SEQUENCE)\s+(?:OVERWRITE\s+|IF\s+NOT\s+EXISTS\s+)?([^\s(;]+)(?:\s+ON\s+(?:TABLE\s+)?([^\s;]+))?/i;

function bare(name: string): string {
	return name
		.replace(/^`(.*)`$/, "$1")
		.replace(/^⟨(.*)⟩$/, "$1")
		.replace(/\[\*\]/g, ".*");
}

interface Scratch {
	database: Record<string, Record<string, string>>;
	tables: Record<string, CurrentTable>;
}

/** Read every definition the scratch database holds, in two requests. */
async function readScratch(
	inScratch: (sql: string) => Promise<unknown[]>,
): Promise<Scratch> {
	const info = await inScratch("INFO FOR DB;");
	const database = (info[1] ?? {}) as Scratch["database"];
	const names = Object.keys(database.tables ?? {});
	const details = names.length
		? await inScratch(names.map((name) => `INFO FOR TABLE ${name};`).join("\n"))
		: [];

	const tables: Record<string, CurrentTable> = {};
	names.forEach((name, index) => {
		const table = (details[index + 1] ?? {}) as TableInfo;
		tables[name] = {
			name,
			definition: database.tables?.[name] ?? "",
			fields: table.fields ?? {},
			indexes: table.indexes ?? {},
			events: table.events ?? {},
		};
	});

	return { database, tables };
}

/** The text the scratch database holds for one declared definition. */
function printedText(statement: string, stored: Scratch): string | undefined {
	const head = statement.match(HEAD);
	if (!head) return undefined;

	const kind = (head[1] ?? "").toUpperCase();
	const name = bare(head[2] ?? "");
	const table = stored.tables[bare(head[3] ?? "")];

	if (kind === "TABLE") return stored.tables[name]?.definition;
	if (kind === "FIELD") return table?.fields[name];
	if (kind === "INDEX") return table?.indexes[name];
	if (kind === "EVENT") return table?.events[name];

	const entities = stored.database[ENTITY_KEYS[kind] ?? ""] ?? {};
	return entities[name.replace(/^fn::/, "").replace(/^\$/, "")];
}

/**
 * Ask the database how it prints every declared definition.
 *
 * SurrealDB rewrites the expressions it stores: `IN` becomes `INSIDE`,
 * parentheses it does not need are dropped, a closure parameter gains its
 * type, `option<T>` is printed as `none | T`. Text rules cannot follow every
 * such rewrite, so a definition that was applied unchanged can still look
 * different from what was declared. Here the declared definitions are applied
 * to a scratch database on the same server and read back, which gives the
 * exact text the server would store for them. The scratch database is removed
 * before this returns, and the session is pointed back at its own database.
 *
 * Access methods are left out: the database hides their keys when read back.
 *
 * @param surreal - A session allowed to define and remove a database
 * @param schemas - The tables, edges and entities the schema declares
 */
export async function printedByDatabase(
	surreal: SurrealSession,
	schemas: (DefinableSchema | DatabaseEntity)[],
): Promise<PrintedDefinitions> {
	const declared: Diff = diff(schemas, EMPTY);
	const statements = declared.up.filter(
		(statement) => !/^DEFINE\s+ACCESS\b/i.test(statement),
	);
	const printed = new Map<string, string>();
	if (statements.length === 0) return printed;

	const [home] = await surreal.query<[string]>("RETURN session::db();");
	if (typeof home !== "string" || home === "") {
		throw new Error(
			"The session has no database selected, so there is none to return to",
		);
	}
	const scratch = `surqlize_printed_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e9).toString(36)}`;
	const inScratch = (sql: string) =>
		surreal.query<unknown[]>(`USE DB ${scratch};\n${sql}\nUSE DB ${home};`);

	try {
		await surreal.query(`DEFINE DATABASE ${scratch};`);
		await inScratch(statements.join("\n"));
		const stored = await readScratch(inScratch);

		for (const statement of statements) {
			const text = printedText(statement, stored);
			if (text) printed.set(printedKey(statement), text);
		}
	} finally {
		await surreal
			.query(`USE DB ${home};\nREMOVE DATABASE IF EXISTS ${scratch};`)
			.catch(() => undefined);
	}

	return printed;
}
