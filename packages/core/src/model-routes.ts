import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { createLogger } from "./log.js";
import { CONFIG_DIR } from "./storage.js";

const MAX_BYTES = 64 * 1024;
const retiredTone = /_Quick$|^Gpt_(Chat|Reasoning)$/i;
const reservedIds = new Set(["default", "null", "prototype", "undefined"]);
const routeSchema = z.strictObject({
  id: z.string().max(96).regex(/^[a-z0-9][a-z0-9._-]*$/),
  tone: z.string().max(96).regex(/^[A-Za-z][A-Za-z0-9_]*$/).refine(tone => !retiredTone.test(tone)),
  scenario: z.enum(["included", "paid"]),
});
const catalogSchema = z.strictObject({ version: z.literal(1), routes: z.array(routeSchema).max(100) });
type Route = z.infer<typeof routeSchema>;
type Catalog = ReadonlyMap<string, Route>;
type CatalogState = { routes: Catalog; generation: number };

const log = createLogger("model-routes");

function readCatalog(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error();
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > MAX_BYTES) throw new Error();
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
  } finally {
    closeSync(fd);
  }
}

function loadCatalog(path: string, builtIns: Readonly<Record<string, string>>): Catalog {
  const { routes } = catalogSchema.parse(readCatalog(path));
  const catalog = new Map<string, Route>();
  for (const route of routes) {
    if (Object.hasOwn(builtIns, route.id) || Object.hasOwn(Object.prototype, route.id) ||
        reservedIds.has(route.id) || catalog.has(route.id)) throw new Error();
    catalog.set(route.id, route);
  }
  return catalog;
}

function initialCatalog(path: string, builtIns: Readonly<Record<string, string>>): Catalog {
  try {
    return loadCatalog(path, builtIns);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      log.error("Could not load model-routes.json. Check its format and permissions, then restart. Built-in model routes are available.");
    }
    return new Map();
  }
}

// The standalone launcher and its Nitro bundle can each import a copy of core.
const slot = Symbol.for("m365.core.model-routes.v1");
const globals = globalThis as typeof globalThis & { [slot]?: Map<string, CatalogState> };

export function startupModelRoutes(builtIns: Readonly<Record<string, string>>) {
  const path = join(CONFIG_DIR, "model-routes.json");
  const catalogs = globals[slot] ??= new Map();
  const state = catalogs.get(path) ?? { routes: initialCatalog(path, builtIns), generation: 0 };
  catalogs.set(path, state);
  return {
    get routes() { return state.routes; },
    changes(expectedRevision?: string) {
      let candidate: Catalog;
      let missing = false;
      try {
        candidate = loadCatalog(path, builtIns);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new ModelRouteReloadError("Could not validate model-routes.json. Check its format and permissions on the proxy host.");
        }
        if (state.routes.size) {
          throw new ModelRouteReloadError("model-routes.json is missing. Restore it or use an explicit empty routes list to remove the imported routes.");
        }
        candidate = new Map();
        missing = true;
      }
      const added: string[] = [], changed: string[] = [], removed: string[] = [];
      for (const [id, route] of candidate) {
        const previous = state.routes.get(id);
        if (!previous) added.push(id);
        else if (previous.tone !== route.tone || previous.scenario !== route.scenario) changed.push(id);
      }
      for (const id of state.routes.keys()) if (!candidate.has(id)) removed.push(id);
      const revision = createHash("sha256")
        .update(JSON.stringify([state.generation, [...state.routes.values()], missing, [...candidate.values()]]))
        .digest("hex");
      if (expectedRevision !== undefined) {
        if (expectedRevision !== revision) throw new ModelRouteReloadError("The route file or live registry changed. Preview it again.");
        if (added.length || changed.length || removed.length) {
          state.routes = candidate;
          state.generation++;
        }
      }
      return { revision, missing, added, changed, removed };
    },
  };
}

export class ModelRouteReloadError extends Error {}
