/**
 * Supabase Edge Function: recipes
 *
 * Lets a trusted sender outside the app add finished recipes to the Family Food
 * Almanac. It can only create and update recipes, and only in one household.
 *
 *   POST  /functions/v1/recipes        create (409 with the id if the name exists)
 *   PATCH /functions/v1/recipes/<id>   update only the fields that are sent
 *
 * Secrets (set via `supabase secrets set NAME=...`):
 *   RECIPES_API_KEY       required, 32+ characters, sent as `Authorization: Bearer ...`
 *   RECIPES_HOUSEHOLD_ID  required, households.id that owns the recipes
 *   APP_URL               optional, web app address used for links in the response
 */

import { createClient } from "npm:@supabase/supabase-js@2";
import { handle, type RecipeStore } from "./handler.ts";

function householdStore(householdId: number): RecipeStore {
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  return {
    async findByName(name) {
      // Compared here because LIKE would treat % and _ in a name as wildcards.
      const { data, error } = await supabase
        .from("recipes")
        .select("id, name")
        .eq("household_id", householdId);
      if (error) throw error;
      const wanted = name.toLowerCase();
      return data.find((r) => r.name.trim().toLowerCase() === wanted)?.id ?? null;
    },
    async insert(fields) {
      const { data, error } = await supabase
        .from("recipes")
        .insert({ ...fields, household_id: householdId })
        .select("id")
        .single();
      if (error) throw error;
      return data.id;
    },
    async update(id, fields) {
      const { data, error } = await supabase
        .from("recipes")
        .update(fields)
        .eq("id", id)
        .eq("household_id", householdId)
        .select("id");
      if (error) throw error;
      return data.length > 0;
    },
  };
}

const householdId = Number(Deno.env.get("RECIPES_HOUSEHOLD_ID"));

const config = {
  apiKey: Deno.env.get("RECIPES_API_KEY"),
  appUrl: Deno.env.get("APP_URL"),
  store: Number.isInteger(householdId) && householdId > 0 ? householdStore(householdId) : null,
};

Deno.serve((req) => handle(req, config));
