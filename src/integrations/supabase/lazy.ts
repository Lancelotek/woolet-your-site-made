/**
 * Lazy Supabase client (speed, 29.11.2026).
 *
 * @supabase/supabase-js was ~30% of the main JS bundle and loaded on every page,
 * delaying LCP on mobile. Code that runs on landing pages (auth listener, Meta CAPI,
 * OpenAI pixel, VIP/checkout forms) gets the client through getSupabase(), so the
 * library downloads as its own chunk after first render.
 *
 * onSupabaseLoad() hooks run before getSupabase() resolves, so anything that
 * patches the client (openai-pixel invoke enrichment) is applied before the first
 * functions.invoke() call.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./types";

type Client = SupabaseClient<Database>;

let client: Client | null = null;
let pending: Promise<Client> | null = null;
const hooks: Array<(c: Client) => void> = [];

export function onSupabaseLoad(fn: (c: Client) => void): void {
  if (client) {
    try { fn(client); } catch { /* noop */ }
    return;
  }
  hooks.push(fn);
}

export function getSupabase(): Promise<Client> {
  if (!pending) {
    pending = import("./client").then((m) => {
      client = m.supabase as Client;
      for (const fn of hooks.splice(0)) {
        try { fn(client); } catch { /* noop */ }
      }
      return client;
    });
  }
  return pending;
}
