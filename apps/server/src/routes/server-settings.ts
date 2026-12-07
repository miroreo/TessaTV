import type { OidcClient, SecretBox } from "@tessatv/auth";
import type { JellyfinHistorySource } from "@tessatv/jellyfin-import";
import {
  errorMessage,
  MAX_STREAM_HEIGHTS,
  type OidcSettings,
  type ServerSettings,
  type ServerSettingsRepository,
  type ServerSettingsResponse,
  type UserRepository,
  type UserSummary,
} from "@tessatv/domain";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAdmin } from "../require-admin.js";
import { redirectUri } from "../sso.js";

export interface ServerSettingsDependencies {
  readonly settings: ServerSettingsRepository;
  readonly users?: UserRepository;
  /** Needed to save single sign-on settings. */
  readonly sso?: { readonly client: OidcClient; readonly clientSecrets: SecretBox };
  /** Needed to save the Jellyfin import settings. */
  readonly jellyfin?: { readonly apiKeys: SecretBox; readonly sourceFor: (url: string, apiKey: string) => JellyfinHistorySource };
}

const maxStreamHeight = z.union([z.null(), ...MAX_STREAM_HEIGHTS.map((height) => z.literal(height))] as const);
const httpUrl = z
  .string()
  .trim()
  .url()
  .refine((value) => /^https?:$/.test(new URL(value).protocol), "Must be an http(s) address");
const groupName = z
  .string()
  .trim()
  .transform((value) => value || null)
  .nullable();

const devicePath = z
  .string()
  .trim()
  .regex(/^(\/dev\/[\w./-]+|nvenc:\d+)$/, "Must be a device path such as /dev/dri/renderD128, or an NVIDIA GPU such as nvenc:0");
const hardwareAccelInput = z.object({
  enabled: z.boolean(),
  devices: z.array(devicePath).max(16).refine((devices) => new Set(devices).size === devices.length, "Each device can be listed once"),
});

const oidcInput = z.object({
  enabled: z.boolean(),
  publicUrl: httpUrl,
  issuerUrl: httpUrl,
  clientId: z.string().trim().min(1),
  clientSecret: z.string().min(1).optional(),
  adminGroup: groupName,
  requiredGroup: groupName,
  buttonLabel: z.string().trim().min(1).max(60),
});

const jellyfinInput = z.object({ url: httpUrl, apiKey: z.string().trim().min(1).optional() });

/** Never sends a secret back, sealed or not: only whether one is set. */
/** `https://host/` → `https://host`, so stored base URLs join paths the same way. */
function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

/**
 * A secret field of a settings form: a newly entered value is sealed, a blank one keeps what was
 * saved. Returns the sealed value to store and its plaintext, null when there is none (or the
 * saved one no longer opens, e.g. after APP_SECRET changed).
 */
function sealOrKeep(box: SecretBox, entered: string | undefined, saved: string | undefined): { sealed: string; plain: string | null } {
  const sealed = entered ? box.seal(entered) : (saved ?? "");
  return { sealed, plain: box.open(sealed) };
}

function publicView(settings: ServerSettings): ServerSettingsResponse {
  const { oidc } = settings;
  return {
    maxStreamHeight: settings.maxStreamHeight,
    oidc: oidc
      ? {
          enabled: oidc.enabled,
          publicUrl: oidc.publicUrl,
          issuerUrl: oidc.issuerUrl,
          clientId: oidc.clientId,
          hasClientSecret: oidc.clientSecretSealed !== "",
          adminGroup: oidc.adminGroup,
          requiredGroup: oidc.requiredGroup,
          buttonLabel: oidc.buttonLabel,
        }
      : null,
    jellyfin: settings.jellyfin ? { url: settings.jellyfin.url, hasApiKey: settings.jellyfin.apiKeySealed !== "" } : null,
    fileHealthCheck: settings.fileHealthCheck,
    fileHealthFullSpeed: settings.fileHealthFullSpeed,
    hardwareAccel: settings.hardwareAccel,
  };
}

/** Server-wide settings and accounts: admin-only, like everything else on the settings page. */
export function registerServerSettingsRoutes(server: FastifyInstance, deps: ServerSettingsDependencies): void {
  const app = server.withTypeProvider<ZodTypeProvider>();
  const admin = { preHandler: requireAdmin };
  const { settings } = deps;

  app.get("/api/settings", admin, async (): Promise<ServerSettingsResponse> => publicView(await settings.get()));

  app.patch(
    "/api/settings",
    {
      ...admin,
      schema: {
        body: z
          .object({ maxStreamHeight: maxStreamHeight.optional(), oidc: oidcInput.optional(), jellyfin: jellyfinInput.optional(), fileHealthCheck: z.boolean().optional(), fileHealthFullSpeed: z.boolean().optional(), hardwareAccel: hardwareAccelInput.nullable().optional() })
          .strict(),
      },
    },
    async (request, reply) => {
      const { maxStreamHeight: height, oidc: input, jellyfin: jellyfinChange, fileHealthCheck, fileHealthFullSpeed, hardwareAccel } = request.body;
      const changes: { -readonly [K in keyof ServerSettings]?: ServerSettings[K] } = {};
      if (height !== undefined) changes.maxStreamHeight = height;
      if (fileHealthCheck !== undefined) changes.fileHealthCheck = fileHealthCheck;
      if (fileHealthFullSpeed !== undefined) changes.fileHealthFullSpeed = fileHealthFullSpeed;
      if (hardwareAccel !== undefined) changes.hardwareAccel = hardwareAccel;
      if (input) {
        if (!deps.sso) return reply.code(503).send({ error: "sso_unavailable", message: "Single sign-on isn't available on this server" });
        const saved = (await settings.get()).oidc;
        const { sealed: clientSecretSealed, plain: clientSecret } = sealOrKeep(deps.sso.clientSecrets, input.clientSecret, saved?.clientSecretSealed);
        if (clientSecret === null) {
          return reply.code(400).send({ error: "missing_client_secret", message: "Enter the client secret from your provider" });
        }
        let oidc: OidcSettings = {
          enabled: input.enabled,
          publicUrl: stripTrailingSlashes(input.publicUrl),
          issuerUrl: input.issuerUrl,
          clientId: input.clientId,
          clientSecretSealed,
          adminGroup: input.adminGroup,
          requiredGroup: input.requiredGroup,
          buttonLabel: input.buttonLabel,
        };
        // Turning it on with an issuer that doesn't answer would only show up as failed sign-ins.
        if (oidc.enabled) {
          try {
            const { issuer } = await deps.sso.client.check({
              issuerUrl: oidc.issuerUrl,
              clientId: oidc.clientId,
              clientSecret,
              redirectUri: redirectUri(oidc.publicUrl),
            });
            oidc = { ...oidc, issuerUrl: issuer };
          } catch (error) {
            return reply.code(422).send({
              error: "issuer_unreachable",
              message: `Couldn't load the provider's OpenID configuration from ${oidc.issuerUrl}: ${errorMessage(error)}`,
            });
          }
        }
        changes.oidc = oidc;
      }
      if (jellyfinChange) {
        if (!deps.jellyfin) return reply.code(503).send({ error: "jellyfin_unavailable", message: "Jellyfin import isn't available on this server" });
        const saved = (await settings.get()).jellyfin;
        const url = stripTrailingSlashes(jellyfinChange.url);
        const { sealed: apiKeySealed, plain: apiKey } = sealOrKeep(deps.jellyfin.apiKeys, jellyfinChange.apiKey, saved?.apiKeySealed);
        if (apiKey === null) return reply.code(400).send({ error: "missing_api_key", message: "Enter an API key from the Jellyfin dashboard" });
        try {
          await deps.jellyfin.sourceFor(url, apiKey).listUsers();
        } catch (error) {
          return reply.code(422).send({
            error: "jellyfin_unreachable",
            message: `Couldn't read users from ${url} with that API key: ${errorMessage(error)}`,
          });
        }
        changes.jellyfin = { url, apiKeySealed };
      }
      return publicView(await settings.update(changes));
    },
  );

  if (deps.users) {
    const users = deps.users;
    app.get("/api/users", admin, async (): Promise<UserSummary[]> =>
      (await users.listUsers()).map((user) => ({
        id: user.id,
        username: user.username,
        isAdmin: user.isAdmin,
        hasPassword: user.passwordHash !== null,
        usesSso: user.oidcSubject !== null,
        createdAt: user.createdAt.toISOString(),
      })),
    );
  }
}
