// Run with: deno test --node-modules-dir=none supabase/functions/recipes/
import assert from "node:assert/strict";
import { type Config, handle, type RecipeFields } from "./handler.ts";

const KEY = "k".repeat(32);

function setup(overrides: Partial<Config> = {}) {
  const rows = new Map<number, RecipeFields>([[1, { name: "Lasagne", notes: "Mormors" }]]);
  const config: Config = {
    apiKey: KEY,
    appUrl: "https://madplan.example/",
    store: {
      findByName: (name) =>
        Promise.resolve(
          [...rows].find(([, r]) => String(r.name).toLowerCase() === name.toLowerCase())?.[0] ?? null,
        ),
      insert: (fields) => {
        rows.set(rows.size + 1, fields);
        return Promise.resolve(rows.size);
      },
      update: (id, fields) => {
        if (!rows.has(id)) return Promise.resolve(false);
        rows.set(id, { ...rows.get(id), ...fields });
        return Promise.resolve(true);
      },
    },
    ...overrides,
  };
  const send = async (method: string, path: string, body?: unknown, key = KEY) => {
    const res = await handle(
      new Request(`http://localhost${path}`, {
        method,
        headers: { authorization: `Bearer ${key}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      config,
    );
    return { status: res.status, body: await res.json() };
  };
  return { rows, send };
}

Deno.test("creates a recipe and returns its link", async () => {
  const { rows, send } = setup();
  const res = await send("POST", "/recipes", {
    name: " Bruschetta ",
    ingredients: [{ name: "burrata", quantity: 2, unit: "stk", section: "Dip" }, { name: "salt" }],
    tags: ["Nytår", "nytår"],
  });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body, { id: 2, url: "https://madplan.example/recipes/2" });
  assert.deepEqual(rows.get(2), {
    name: "Bruschetta",
    ingredients: [
      { name: "burrata", quantity: "2", unit: "stk", section: "Dip" },
      { name: "salt", quantity: null, unit: null },
    ],
    tags: ["nytår"],
    source: "conversation",
  });
});

Deno.test("does not overwrite a recipe with the same name", async () => {
  const { rows, send } = setup();
  const res = await send("POST", "/recipes", { name: "LASAGNE" });
  assert.equal(res.status, 409);
  assert.equal(res.body.id, 1);
  assert.equal(rows.size, 1);
});

Deno.test("updates only the fields that are sent", async () => {
  const { rows, send } = setup();
  const res = await send("PATCH", "/functions/v1/recipes/1", { servings: 4 });
  assert.equal(res.status, 200);
  assert.deepEqual(rows.get(1), { name: "Lasagne", notes: "Mormors", servings: 4 });
  assert.equal((await send("PATCH", "/recipes/99", { servings: 4 })).status, 404);
});

Deno.test("rejects a wrong key and stays closed when not configured", async () => {
  const body = { name: "X" };
  assert.equal((await setup().send("POST", "/recipes", body, "wrong")).status, 401);
  assert.equal((await setup({ apiKey: undefined }).send("POST", "/recipes", body, "undefined")).status, 503);
  assert.equal((await setup({ apiKey: "short" }).send("POST", "/recipes", body, "short")).status, 503);
  assert.equal((await setup({ store: null }).send("POST", "/recipes", body)).status, 503);
});

Deno.test("rejects invalid recipes", async () => {
  const { rows, send } = setup();
  const invalid: unknown[] = [
    {},
    [],
    { name: "  " },
    { name: "X", household_id: 2 },
    { name: "X", constructor: 1 },
    { name: "X", servings: 2.5 },
    { name: "X", cook_time_minutes: 40000 },
    { name: "X", ingredients: ["salt"] },
    { name: "X", ingredients: [{ quantity: "1" }] },
  ];
  for (const body of invalid) {
    assert.equal((await send("POST", "/recipes", body)).status, 422, JSON.stringify(body));
  }
  for (const body of [{}, { notes: "nyt" }, { name: "" }]) {
    assert.equal((await send("PATCH", "/recipes/1", body)).status, 422, JSON.stringify(body));
  }
  assert.equal(rows.size, 1);
});

Deno.test("offers no way to read or delete", async () => {
  const { send } = setup();
  assert.equal((await send("GET", "/recipes")).status, 405);
  assert.equal((await send("DELETE", "/recipes/1")).status, 405);
});
