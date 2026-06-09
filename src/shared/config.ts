import { z } from "zod";
import { ClickUpClient, WorkspaceRegistry } from "./clickup-client";

export const rawPrimaryLang = process.env.CLICKUP_PRIMARY_LANGUAGE || process.env.LANG;
let detectedLanguageHint: string | undefined = undefined;

/**
 * Enhanced language detection that handles various formats and common language names
 */
function detectLanguage(rawLang: string): string | undefined {
  if (!rawLang) return undefined;
  
  const normalizedLang = rawLang.toLowerCase().trim();
  
  // German language detection
  if (normalizedLang === 'de' || normalizedLang === 'german' || normalizedLang === 'deutsch' || normalizedLang.startsWith('de_') || normalizedLang.startsWith('de-')) {
    return 'de';
  }
  
  // English language detection
  if (normalizedLang === 'en' || normalizedLang === 'english' || normalizedLang.startsWith('en_') || normalizedLang.startsWith('en-')) {
    return 'en';
  }
  
  // French language detection
  if (normalizedLang === 'fr' || normalizedLang === 'french' || normalizedLang === 'français' || normalizedLang.startsWith('fr_') || normalizedLang.startsWith('fr-')) {
    return 'fr';
  }
  
  // Spanish language detection
  if (normalizedLang === 'es' || normalizedLang === 'spanish' || normalizedLang === 'español' || normalizedLang.startsWith('es_') || normalizedLang.startsWith('es-')) {
    return 'es';
  }
  
  // Italian language detection
  if (normalizedLang === 'it' || normalizedLang === 'italian' || normalizedLang === 'italiano' || normalizedLang.startsWith('it_') || normalizedLang.startsWith('it-')) {
    return 'it';
  }
  
  // Fallback: extract the primary language part (e.g., 'en' from 'en_US.UTF-8' or 'en-GB')
  const langPart = normalizedLang.match(/^[a-zA-Z]{2,3}/);
  if (langPart) {
    return langPart[0].toLowerCase();
  }
  
  return undefined;
}

if (rawPrimaryLang) {
  detectedLanguageHint = detectLanguage(rawPrimaryLang);
}

// MCP Mode configuration
export type McpMode = 'read-minimal' | 'read' | 'write';
const rawMode = process.env.CLICKUP_MCP_MODE?.toLowerCase();
let mcpMode: McpMode = 'write'; // Default to write (full functionality)

if (rawMode === 'read-minimal' || rawMode === 'read') {
  mcpMode = rawMode;
} else if (rawMode && rawMode !== 'write') {
  console.error(`Invalid CLICKUP_MCP_MODE "${rawMode}". Using default "write". Valid options: read-minimal, read, write`);
}

// Global, workspace-independent settings.
export const CONFIG = {
  apiKey: process.env.CLICKUP_API_KEY!, // transitional; legacy tool files still read this until migrated to registry clients
  teamId: process.env.CLICKUP_TEAM_ID!,
  maxImages: process.env.MAX_IMAGES ? parseInt(process.env.MAX_IMAGES) : 4,
  maxResponseSizeMB: process.env.MAX_RESPONSE_SIZE_MB ? parseFloat(process.env.MAX_RESPONSE_SIZE_MB) : 1,
  primaryLanguageHint: detectedLanguageHint, // Store the cleaned code directly
  mode: mcpMode,
};

const workspaceEntrySchema = z.object({
  token: z.string().min(1, "token must be a non-empty string"),
  teamId: z.string().min(1, "teamId must be a non-empty string"),
  description: z.string().optional(),
});

const workspacesConfigSchema = z.object({
  default: z.string().min(1, "default must be a non-empty string").optional(),
  workspaces: z
    .record(z.string(), workspaceEntrySchema)
    .refine((w) => Object.keys(w).length > 0, {
      message: "must contain at least one workspace",
    }),
});

/**
 * Build the workspace registry from env. Prefers CLICKUP_WORKSPACES (JSON);
 * falls back to the legacy CLICKUP_API_KEY + CLICKUP_TEAM_ID single workspace.
 * Reads process.env at call time so it is directly unit-testable. The
 * `registry` export below invokes this at module load, which intentionally
 * throws when nothing is configured (the startup gate that replaced the old
 * top-level credential check).
 */
export function loadWorkspaces(): WorkspaceRegistry {
  const raw = process.env.CLICKUP_WORKSPACES;
  if (raw && raw.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new Error(
        `CLICKUP_WORKSPACES is not valid JSON: ${e instanceof Error ? e.message : String(e)}`
      );
    }
    const result = workspacesConfigSchema.safeParse(parsed);
    if (!result.success) {
      const detail = result.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      throw new Error(`CLICKUP_WORKSPACES is invalid: ${detail}`);
    }
    const cfg = result.data;
    const names = Object.keys(cfg.workspaces);
    if (cfg.default && !cfg.workspaces[cfg.default]) {
      throw new Error(
        `CLICKUP_WORKSPACES.default "${cfg.default}" does not match any configured workspace: ${names.join(", ")}`
      );
    }
    const defaultName = cfg.default ?? names[0];
    const clients = names.map(
      (name) =>
        new ClickUpClient({
          name,
          token: cfg.workspaces[name].token,
          teamId: cfg.workspaces[name].teamId,
          description: cfg.workspaces[name].description,
        })
    );
    return new WorkspaceRegistry(clients, defaultName);
  }

  // Backward-compatible single-workspace config.
  const apiKey = process.env.CLICKUP_API_KEY;
  const teamId = process.env.CLICKUP_TEAM_ID;
  if (!apiKey || !teamId) {
    throw new Error("Missing Clickup API key or team ID");
  }
  const client = new ClickUpClient({ name: "default", token: apiKey, teamId });
  return new WorkspaceRegistry([client], "default");
}

export const registry = loadWorkspaces();
export { workspaceParam } from "./clickup-client";
