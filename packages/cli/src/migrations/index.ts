/**
 * Migration manifests for Trellis versions
 *
 * Each version's migrations are stored in separate JSON files under manifests/
 * Format: manifests/{version}.json (e.g., manifests/0.1.9.json)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { VERSION } from "../constants/version.js";
import { validateManagedRelativePath } from "../utils/managed-removal.js";

import type {
  ConfigSectionAdded,
  MigrationItem,
  MigrationManifest,
} from "../types/migration.js";
import { compareVersions } from "../utils/compare-versions.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MANIFESTS_DIR = path.join(__dirname, "manifests");
const relativePath = z.string().superRefine((value, context) => {
  try {
    validateManagedRelativePath(value);
  } catch (error) {
    context.addIssue({
      code: "custom",
      message: error instanceof Error ? error.message : String(error),
    });
  }
});
const migrationSchema = z
  .looseObject({
    type: z.enum(["rename", "rename-dir", "delete", "safe-file-delete"]),
    from: relativePath,
    to: relativePath.optional(),
    description: z.string().optional(),
    reason: z.string().optional(),
    allowed_hashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).optional(),
  })
  .refine(
    (item) =>
      !["rename", "rename-dir"].includes(item.type) || item.to !== undefined,
    {
      message: "Rename migration requires a target path",
    },
  );
const manifestSchema = z.looseObject({
  version: z.string(),
  migrations: z.array(migrationSchema),
  description: z.string().optional(),
  // Three shipped manifests predate the string form; decode their actual
  // string/object entries at this boundary rather than rejecting valid history.
  changelog: z
    .union([
      z.string(),
      z
        .array(
          z.union([
            z.string(),
            z
              .object({
                type: z.string(),
                scope: z.string(),
                description: z.string(),
              })
              .transform(
                (entry) =>
                  `${entry.type}(${entry.scope}): ${entry.description}`,
              ),
          ]),
        )
        .transform((entries) => entries.join("\n")),
    ])
    .optional(),
  breaking: z.boolean().optional(),
  recommendMigrate: z.boolean().optional(),
  migrationGuide: z.string().optional(),
  aiInstructions: z.string().optional(),
  configSectionsAdded: z
    .array(
      z.object({
        file: relativePath,
        sentinel: z.string().min(1),
        sectionHeading: z.string().min(1),
      }),
    )
    .optional(),
});

/**
 * Cache for loaded manifests
 */
let manifestCache: Record<string, MigrationManifest> | null = null;

/**
 * Load all migration manifests from JSON files
 */
function loadManifests(): Record<string, MigrationManifest> {
  if (manifestCache) {
    return manifestCache;
  }

  const manifests: Record<string, MigrationManifest> = {};

  // Load all JSON files from manifests directory
  const files = fs
    .readdirSync(MANIFESTS_DIR)
    .filter((f) => f.endsWith(".json"));
  if (!files.includes(`${VERSION}.json`)) {
    throw new Error(`Missing bundled migration manifest for ${VERSION}`);
  }

  for (const file of files) {
    try {
      const filePath = path.join(MANIFESTS_DIR, file);
      if (!fs.lstatSync(filePath).isFile())
        throw new Error("Manifest must be a regular file");
      const content = fs.readFileSync(filePath, "utf-8");
      const manifest = manifestSchema.parse(JSON.parse(content));

      if (manifest.version !== path.basename(file, ".json")) {
        throw new Error("Manifest version does not match its filename");
      }
      manifests[manifest.version] = manifest;
    } catch (error) {
      throw new Error(
        `Failed to load migration manifest ${file}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  manifestCache = manifests;
  return manifests;
}

/**
 * Get all migrations needed to upgrade from one version to another
 *
 * @param fromVersion - Current installed version
 * @param toVersion - Target version to upgrade to
 * @returns Array of migration items to apply, in version order
 */
export function getMigrationsForVersion(
  fromVersion: string,
  toVersion: string,
): MigrationItem[] {
  const manifests = loadManifests();

  // Get all versions that have migrations
  const versions = Object.keys(manifests).sort(compareVersions);

  // Filter to versions > fromVersion and <= toVersion
  const applicableVersions = versions.filter((v) => {
    const afterFrom = compareVersions(v, fromVersion) > 0;
    const atOrBeforeTo = compareVersions(v, toVersion) <= 0;
    return afterFrom && atOrBeforeTo;
  });

  // Collect all migrations from applicable versions
  const allMigrations: MigrationItem[] = [];
  for (const version of applicableVersions) {
    const manifest = manifests[version];
    if (manifest) {
      allMigrations.push(...manifest.migrations);
    }
  }

  return allMigrations;
}

/**
 * Check if there are any pending migrations between versions
 */
export function hasPendingMigrations(
  fromVersion: string,
  toVersion: string,
): boolean {
  return getMigrationsForVersion(fromVersion, toVersion).length > 0;
}

/**
 * Get human-readable summary of pending migrations
 */
export function getMigrationSummary(
  fromVersion: string,
  toVersion: string,
): { renames: number; deletes: number; safeFileDeletes: number } {
  const migrations = getMigrationsForVersion(fromVersion, toVersion);
  return {
    renames: migrations.filter((m) => m.type === "rename").length,
    deletes: migrations.filter((m) => m.type === "delete").length,
    safeFileDeletes: migrations.filter((m) => m.type === "safe-file-delete")
      .length,
  };
}

/**
 * Get all registered migration versions
 */
export function getAllMigrationVersions(): string[] {
  const manifests = loadManifests();
  return Object.keys(manifests).sort(compareVersions);
}

/**
 * Get ALL migrations from all manifests (regardless of version)
 * Used for detecting orphaned migrations that should have been applied
 */
export function getAllMigrations(): MigrationItem[] {
  const manifests = loadManifests();
  const allMigrations: MigrationItem[] = [];
  for (const manifest of Object.values(manifests)) {
    allMigrations.push(...manifest.migrations);
  }
  return allMigrations;
}

/**
 * Clear the manifest cache (useful for testing)
 */
export function clearManifestCache(): void {
  manifestCache = null;
}

/**
 * Collect every `configSectionsAdded` entry from manifests strictly between
 * `fromVersion` (exclusive) and `toVersion` (inclusive). Used by `update.ts`
 * to apply additive config.yaml sections that were introduced after the
 * user's installed version.
 */
export function getConfigSectionsAddedBetween(
  fromVersion: string,
  toVersion: string,
): ConfigSectionAdded[] {
  const manifests = loadManifests();
  const versions = Object.keys(manifests).sort(compareVersions);

  const applicableVersions = versions.filter((v) => {
    const afterFrom = compareVersions(v, fromVersion) > 0;
    const atOrBeforeTo = compareVersions(v, toVersion) <= 0;
    return afterFrom && atOrBeforeTo;
  });

  const collected: ConfigSectionAdded[] = [];
  for (const version of applicableVersions) {
    const manifest = manifests[version];
    if (manifest && Array.isArray(manifest.configSectionsAdded)) {
      collected.push(...manifest.configSectionsAdded);
    }
  }
  return collected;
}

/**
 * Get aggregated metadata for migrations between versions
 * Returns combined changelog, breaking status, migrate recommendation, and migration guides
 */
export function getMigrationMetadata(
  fromVersion: string,
  toVersion: string,
): {
  changelog: string[];
  breaking: boolean;
  recommendMigrate: boolean;
  migrationGuides: {
    version: string;
    guide: string;
    aiInstructions?: string;
  }[];
} {
  const manifests = loadManifests();
  const versions = Object.keys(manifests).sort(compareVersions);

  // Filter to versions > fromVersion and <= toVersion
  const applicableVersions = versions.filter((v) => {
    const afterFrom = compareVersions(v, fromVersion) > 0;
    const atOrBeforeTo = compareVersions(v, toVersion) <= 0;
    return afterFrom && atOrBeforeTo;
  });

  const result = {
    changelog: [] as string[],
    breaking: false,
    recommendMigrate: false,
    migrationGuides: [] as {
      version: string;
      guide: string;
      aiInstructions?: string;
    }[],
  };

  for (const version of applicableVersions) {
    const manifest = manifests[version];
    if (manifest) {
      if (manifest.changelog) {
        result.changelog.push(`v${version}: ${manifest.changelog}`);
      }
      if (manifest.breaking) {
        result.breaking = true;
      }
      if (manifest.recommendMigrate) {
        result.recommendMigrate = true;
      }
      if (manifest.migrationGuide) {
        result.migrationGuides.push({
          version,
          guide: manifest.migrationGuide,
          aiInstructions: manifest.aiInstructions,
        });
      }
    }
  }

  return result;
}
