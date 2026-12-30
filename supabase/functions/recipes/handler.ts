/**
 * Request handling for the `recipes` function, kept free of Supabase imports so
 * it can be tested on its own. See index.ts for the setup.
 */

// ── Types ─────────────────────────────────────────────────────────────────────
export interface Ingredient {
  name: string;
  quantity: string | null;
  unit: string | null;
  section?: string;
}

export type RecipeFields = Record<string, unknown>;

/** Storage, already limited to one household. */
export interface RecipeStore {
  findByName(name: string): Promise<number | null>;
  insert(fields: RecipeFields): Promise<number>;
  /** Returns false when the household has no recipe with that id. */
  update(id: number, fields: RecipeFields): Promise<boolean>;
}

export interface Config {
  apiKey: string | undefined;
  /** Public address of the web app, used to build links. Optional. */
  appUrl: string | undefined;
  /** Null when the household is not configured. */
  store: RecipeStore | null;
}

class InvalidRecipe extends Error {}

// ── Limits ────────────────────────────────────────────────────────────────────
const MIN_KEY_LENGTH = 32;
const MAX_BODY_BYTES = 100_000;
const MAX_SMALLINT = 32767;

// ── Helpers ───────────────────────────────────────────────────────────────────
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Compares digests so response time does not reveal how much of the key matched. */
async function sameSecret(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all(
    [a, b].map(async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)))),
  );
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// ── Validation ────────────────────────────────────────────────────────────────
function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") throw new InvalidRecipe(`${field} must be text`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new InvalidRecipe(`${field} is longer than ${max} characters`);
  return trimmed;
}

function requiredText(value: unknown, field: string, max: number): string {
  const result = text(value, field, max);
  if (!result) throw new InvalidRecipe(`${field} must not be empty`);
  return result;
}

function positiveInt(value: unknown, field: string): number | null {
  if (value === null) return null;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > MAX_SMALLINT) {
    throw new InvalidRecipe(`${field} must be a whole number from 1 to ${MAX_SMALLINT}`);
  }
  return value as number;
}

function list(value: unknown, field: string, max: number): unknown[] {
  if (!Array.isArray(value)) throw new InvalidRecipe(`${field} must be a list`);
  if (value.length > max) throw new InvalidRecipe(`${field} has more than ${max} entries`);
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ingredient(value: unknown, index: number): Ingredient {
  const at = `ingredients[${index}]`;
  if (!isObject(value)) throw new InvalidRecipe(`${at} must be an object`);
  for (const key of Object.keys(value)) {
    if (!["name", "quantity", "unit", "section"].includes(key)) {
      throw new InvalidRecipe(`${at} has an unknown field: ${key}`);
    }
  }
  // The app joins quantity and unit as strings, so numbers are stored as text.
  const quantity = typeof value.quantity === "number" ? String(value.quantity) : value.quantity;
  const result: Ingredient = {
    name: requiredText(value.name, `${at}.name`, 300),
    quantity: quantity == null ? null : text(quantity, `${at}.quantity`, 50) || null,
    unit: value.unit == null ? null : text(value.unit, `${at}.unit`, 50) || null,
  };
  const section = value.section == null ? "" : text(value.section, `${at}.section`, 100);
  if (section) result.section = section;
  return result;
}

const FIELDS: Record<string, (value: unknown) => unknown> = {
  name: (v) => requiredText(v, "name", 200),
  description: (v) => text(v, "description", 2000),
  ingredients: (v) => list(v, "ingredients", 200).map(ingredient),
  instructions: (v) => text(v, "instructions", 30_000),
  servings: (v) => positiveInt(v, "servings"),
  cook_time_minutes: (v) => positiveInt(v, "cook_time_minutes"),
  tags: (v) => [...new Set(list(v, "tags", 20).map((t) => requiredText(t, "tags", 50).toLowerCase()))],
  notes: (v) => text(v, "notes", 5000),
};

/** Keeps only fields that were sent, so an update leaves the rest untouched. */
function parseFields(body: unknown): RecipeFields {
  if (!isObject(body)) throw new InvalidRecipe("The body must be a JSON object");
  const fields: RecipeFields = {};
  for (const [key, value] of Object.entries(body)) {
    if (!Object.hasOwn(FIELDS, key)) throw new InvalidRecipe(`Unknown field: ${key}`);
    fields[key] = FIELDS[key](value);
  }
  return fields;
}

async function readBody(req: Request): Promise<unknown> {
  const raw = await req.arrayBuffer();
  if (raw.byteLength > MAX_BODY_BYTES) throw new InvalidRecipe("The recipe is too large");
  try {
    return JSON.parse(new TextDecoder().decode(raw));
  } catch {
    throw new InvalidRecipe("The body is not valid JSON");
  }
}

// ── Entry point ───────────────────────────────────────────────────────────────
export async function handle(req: Request, config: Config): Promise<Response> {
  // Without a proper key and a household the function stays closed.
  if (!config.apiKey || config.apiKey.length < MIN_KEY_LENGTH || !config.store) {
    console.error("RECIPES_API_KEY (32+ characters) and RECIPES_HOUSEHOLD_ID must be set.");
    return json(503, { error: "The function is not configured" });
  }

  const auth = req.headers.get("authorization") ?? "";
  if (!(await sameSecret(auth, `Bearer ${config.apiKey}`))) {
    return json(401, { error: "Unauthorized" });
  }

  const { store } = config;
  const base = config.appUrl?.replace(/\/+$/, "");
  const link = (id: number) => (base ? `${base}/recipes/${id}` : null);

  // Matches /recipes and /recipes/<id>, with or without a /functions/v1 prefix.
  const match = new URL(req.url).pathname.match(/\/recipes(?:\/(\d{1,15}))?\/?$/);
  if (!match) return json(404, { error: "Not found" });
  const id = match[1] ? Number(match[1]) : null;

  try {
    if (req.method === "POST" && id === null) {
      const fields = parseFields(await readBody(req));
      if (!fields.name) throw new InvalidRecipe("name is required");

      const existing = await store.findByName(fields.name as string);
      if (existing !== null) {
        return json(409, {
          error: "A recipe with that name already exists",
          id: existing,
          url: link(existing),
        });
      }
      const created = await store.insert({ ...fields, source: "conversation" });
      return json(201, { id: created, url: link(created) });
    }

    if (req.method === "PATCH" && id !== null) {
      const fields = parseFields(await readBody(req));
      if ("notes" in fields) {
        throw new InvalidRecipe("notes belong to the family and can only be set on a new recipe");
      }
      if (!Object.keys(fields).length) throw new InvalidRecipe("There is nothing to update");

      if (!(await store.update(id, fields))) return json(404, { error: "Recipe not found" });
      return json(200, { id, url: link(id) });
    }

    return json(405, { error: "Use POST /recipes or PATCH /recipes/<id>" });
  } catch (err) {
    if (err instanceof InvalidRecipe) return json(422, { error: err.message });
    console.error("Saving the recipe failed:", err);
    return json(500, { error: "The recipe could not be saved" });
  }
}
