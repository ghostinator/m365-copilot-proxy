import { accountRoutingCommands, dashboardRoutingCommand } from "./dashboard-account-routing.js";
import { accountGateway, type AccountGateway } from "./account-gateway.js";
import { HANDOFF_TEXT_LIMIT, HandoffError } from "./account-handoff.js";
import { accountChecks } from "./operator-checks.js";
import { ClientProfiles } from "./client-profiles.js";
import { dirname } from "node:path";
import { backupScheduleSettings } from "./backup-scheduler.js";
import { backupDownloads } from "./backup-downloads.js";
import { administratorPassword } from "./operator-password.js";
import { diagnosticText } from "./error-diagnostics.js";
import { accountIdSchema, activityQuery, CHAT_ENDPOINTS } from "./activity-schema.js";
import { alertSettings } from "./alert-store.js";
import { notificationDestination } from "./notification-schema.js";
import { historyDownloads } from "./history-export.js";
import { z } from "zod/v4";
import { DASHBOARD_OPERATOR, operatorAccess, operatorCookie, operatorCredential, type OperatorAccess } from "./operator-access.js";
import { proxyApiKeys, type ApiKeyStore } from "./api-keys.js";
import { serviceCommand } from "./service-control.js";
import { replayRecording } from "./replay-recording.js";
import { modelCheckState } from "./model-checks.js";
import { boundedBytes, requestSignal, createLogger, getAvailableModels, modelRouteChanges, ModelRouteReloadError } from "@m365-copilot/core";
import type { HttpActivity } from "./http-activity.js";

const historyLog = createLogger("operator-history");
const routingKeyId = z.union([z.uuid(), z.literal("legacy")]);
const handoffFields = {
  keyId: routingKeyId,
  model: z.string().min(1).max(100),
  source: accountIdSchema,
  destination: accountIdSchema,
  sourceConversationId: z.string().min(1).max(256).refine(id => !/[\x00-\x1f\x7f]/.test(id)).optional(),
  context: z.string().min(1).max(HANDOFF_TEXT_LIMIT),
};
const command = z.discriminatedUnion("action", [
  ...accountRoutingCommands,
  z.strictObject({ action: z.literal("account-checks") }),
  z.strictObject({ action: z.literal("account-model-verify"), keyId: routingKeyId, model: z.string().max(100), accountId: accountIdSchema.optional(), confirm: z.literal(true) }),
  z.strictObject({ action: z.literal("account-handoff-preview"), ...handoffFields }),
  z.strictObject({ action: z.literal("account-handoff-finish"), ...handoffFields, token: z.string().max(130), confirm: z.literal(true) }),
  z.strictObject({ action: z.literal("account-enrollment-status") }),
  z.strictObject({ action: z.literal("account-enrollment-start"), accountId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).refine(id => !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(id)) }),
  z.object({ action: z.enum(["conversation-recording-status", "conversation-recording-stop", "conversation-recording-export", "conversation-recording-replay"]) }).strict(),
  z.object({ action: z.literal("conversation-recording-arm"), model: z.string().max(96).refine(model => getAvailableModels().includes(model)).optional() }).strict(),
  z.object({ action: z.literal("model-routes-preview") }).strict(),
  z.object({ action: z.literal("model-routes-reload"), revision: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
  z.object({action:z.literal("profile-list")}).strict(),
  z.object({action:z.literal("profile-set"),keyId:z.uuid(),model:z.string().max(96)}).strict(),
  z.object({action:z.literal("profile-remove"),keyId:z.uuid()}).strict(),
  z.object({action:z.enum(["update-status","update-check","update-apply","update-rollback"])}).strict(),
  z.object({action:z.literal("update-stage"),version:z.string().regex(/^v?\d+\.\d+\.\d+$/)}).strict(),
  z.object({ action: z.literal("unlock") }).strict(),
  z.object({ action: z.literal("admin-status") }).strict(),
  z.object({ action: z.literal("admin-login"), password: z.string().min(1).max(256), remember: z.literal(true).optional() }).strict(),
  z.object({ action: z.literal("admin-session") }).strict(),
  z.object({ action: z.literal("admin-password"), password: administratorPassword }).strict(),
  z.object({ action: z.literal("admin-logout") }).strict(),
  z.object({ action: z.literal("admin-revoke") }).strict(),
  z.object({ action: z.literal("notifications-status"), offset: z.number().int().min(0).max(10000000).default(0) }).strict(),
  z.object({ action: z.literal("notifications-save"), id: z.uuid().optional(), destination: notificationDestination }).strict(),
  z.object({ action: z.literal("notifications-enable"), id: z.uuid(), enabled: z.boolean() }).strict(),
  z.object({ action: z.literal("notifications-remove"), id: z.uuid(), confirm: z.literal(true) }).strict(),
  z.object({ action: z.literal("notifications-preview"), id: z.uuid() }).strict(),
  z.object({ action: z.literal("notifications-test"), id: z.uuid(), confirm: z.literal(true) }).strict(),
  z.object({ action: z.literal("alerts-configure"), settings: alertSettings }).strict(),
  z.object({ action: z.literal("alerts-acknowledge"), id: z.uuid() }).strict(),
  z.object({ action: z.literal("alerts-history"), offset: z.number().int().min(0).max(10000000).default(0) }).strict(),
  z.object({ action: z.literal("export-create"), format: z.enum(["json", "csv"]), query: activityQuery.partial().strict() }).strict(),
  z.object({ action: z.literal("backup-list"), offset: z.number().int().min(0).max(1000000).default(0) }).strict(),
  z.object({ action: z.literal("backup-create") }).strict(),
  z.object({ action: z.literal("backup-schedule-status"), offset: z.number().int().min(0).max(10000000).default(0) }).strict(),
  z.object({ action: z.literal("backup-schedule-configure"), settings: backupScheduleSettings }).strict(),
  z.object({ action: z.literal("backup-download"), id: z.uuid() }).strict(),
  z.object({ action: z.literal("backup-verify"), id: z.uuid() }).strict(),
  z.object({ action: z.literal("key-create"), label: z.string().min(1).max(100) }).strict(),
  z.object({ action: z.literal("key-rename"), id: z.uuid(), label: z.string().min(1).max(100) }).strict(),
  z.object({ action: z.literal("key-revoke"), id: z.uuid() }).strict(),
  z.object({ action: z.literal("key-mode"), required: z.boolean() }).strict(),
  z.object({ action: z.enum(["status", "restart", "startup-enable", "startup-disable"]) }).strict(),
]);
export async function operatorAction(req: Request, activity: HttpActivity, access: OperatorAccess = operatorAccess, keys: ApiKeyStore = proxyApiKeys, source?: string, gateway: AccountGateway | undefined = accountGateway()): Promise<Response> {
  const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
  if (req.method !== "POST") return Response.json({ error: { message: "Use POST." } }, { status: 405, headers });
  if (req.headers.get("origin") !== new URL(req.url).origin) return Response.json({ error: { message: "Same-origin management requests are required." } }, { status: 403, headers });
  if (!req.headers.get("content-type")?.startsWith("application/json")) return Response.json({ error: { message: "Expected application/json." } }, { status: 415, headers });
  let value: z.infer<typeof command>;
  try {
    const maxBytes = gateway && access.allows(req) ? 256 * 1024 : 4096;
    const bytes = await boundedBytes(new Response(req.body, { headers: req.headers.has("content-length") ? { "content-length": req.headers.get("content-length")! } : undefined }), maxBytes, requestSignal(req.signal, 10_000));
    value = command.parse(JSON.parse(bytes.toString("utf8")));
    if (bytes.length > 4096 && value.action !== "account-routing-preview" && value.action !== "account-routing-apply" &&
      value.action !== "account-routing-quick-preview" && value.action !== "account-routing-quick-apply" &&
      value.action !== "account-handoff-preview" && value.action !== "account-handoff-finish") throw new Error();
  } catch { return Response.json({ error: { message: "Invalid operator command or request exceeds its size limit." } }, { status: 400, headers: { ...headers, Connection: "close" } }); }
  try {
    if (value.action === "admin-status") return Response.json({ configured: access.password.configured() }, { headers });
    if (value.action === "admin-session") {
      const expiry = req.headers.get("x-m365-operator") === DASHBOARD_OPERATOR
        ? access.password.sessionExpiry(operatorCredential(req)) : undefined;
      return Response.json({ expiresAt: expiry === undefined ? null : new Date(expiry).toISOString() }, { headers });
    }
    if (value.action === "admin-login") {
      const result = await access.password.login(value.password, source, value.remember);
      if (result && "limited" in result) return Response.json({ error: { message: "Too many administrator sign-in attempts. Retry in one minute." } }, { status: 429, headers: { ...headers, "Retry-After": "60" } });
      if (!result) return Response.json({ error: { message: "Administrator sign-in failed." } }, { status: 403, headers });
      return value.remember
        ? Response.json({ expiresAt: result.expiresAt }, { headers: { ...headers, "Set-Cookie": operatorCookie(req, result.token) } })
        : Response.json(result, { headers });
    }
    if (!access.allows(req)) return Response.json({ error: { message: "Management is locked. Sign in with the administrator password, or use a host grant for first-time setup/recovery." } }, { status: 403, headers });
    if (value.action === "account-checks" || value.action === "account-model-verify" ||
      value.action === "account-handoff-preview" || value.action === "account-handoff-finish") {
      if (!gateway) return Response.json({ error: { message: "The account gateway is unavailable." } }, { status: 409, headers });
      if (value.action === "account-checks") return Response.json(accountChecks(gateway), { headers });
      const application = gateway.authorize(req.headers);
      if (application instanceof Response) return application;
      if (value.action === "account-model-verify") {
        try { return Response.json(await gateway.verifyModel(req, value, activity), { headers }); }
        catch { return Response.json({ error: { message: "Verify a registered model for an active application with eligible accounts. Wait for any verification already running." } }, { status: 409, headers }); }
      }
      try {
        const result = value.action === "account-handoff-preview"
          ? gateway.previewHandoff(application, value)
          : gateway.finishHandoff(application, value, value.token);
        return Response.json(result, { headers });
      } catch (error) {
        const message = error instanceof HandoffError ? error.message : "The handoff could not be reserved. Refresh the route and preview again.";
        return Response.json({ error: { message } }, { status: 409, headers });
      }
    }
    if (value.action === "account-enrollment-start" || value.action === "account-enrollment-status") {
      if (!gateway) return Response.json({ state: "unavailable" }, { headers });
      const application = gateway.authorize(req.headers);
      if (application instanceof Response) return application;
      try {
        if (value.action === "account-enrollment-status") return Response.json(await gateway.enrollmentStatus(), { headers });
        const result = await gateway.startEnrollment(value.accountId);
        return Response.json(result, { status: result.state === "queued" ? 202 : 200, headers });
      } catch {
        return Response.json({ state: "failed", message: "Enrollment could not be started or checked. Inspect the Windows enrollment helper on the proxy host." }, { headers });
      }
    }
    if (value.action === "account-routing-quick-preview" || value.action === "account-routing-quick-apply") {
      if (!gateway) return Response.json({ error: { message: "Account routing is unavailable." } }, { status: 409, headers });
      const application = gateway.authorize(req.headers);
      if (application instanceof Response) return application;
    }
    if (value.action === "account-routing-status" || value.action === "account-routing-preview" || value.action === "account-routing-apply" ||
        value.action === "account-routing-quick-preview" || value.action === "account-routing-quick-apply") {
      try { return Response.json(dashboardRoutingCommand(gateway, value), { headers }); }
      catch (error) {
        const message = error instanceof Error && error.message.includes("revision")
          ? "The routing revision has changed. Refresh and preview again."
          : "Account policy validation failed or does not match the preview. Check enrolled accounts, current keys, registered models and the account order.";
        return Response.json({ error: { message } }, { status: 409, headers });
      }
    }
    if (value.action === "model-routes-preview") return Response.json(modelRouteChanges(), { headers });
    if (value.action === "model-routes-reload") {
      if (gateway) throw new ModelRouteReloadError("Restart the account gateway to load a changed model registry.");
      const preview = modelRouteChanges();
      if (value.revision !== preview.revision) throw new ModelRouteReloadError("The route file or live registry changed. Preview it again.");
      if (activity.snapshot().live.some(item => CHAT_ENDPOINTS.some(path => path === item.endpoint) || item.endpoint === "/v1/proxy/model-check") ||
          modelCheckState().runningModel) {
        throw new ModelRouteReloadError("Wait for active and queued chats and model checks to finish, then preview again.");
      }
      if (preview.removed.length) {
        const profiles = new ClientProfiles(dirname(keys.path)).snapshot(keys).profiles;
        if (profiles.some(profile => preview.removed.includes(profile.defaultModel))) {
          throw new ModelRouteReloadError("A route marked for removal is a client profile default. Change that profile before reloading.");
        }
      }
      return Response.json(modelRouteChanges(value.revision), { headers });
    }
    if (gateway && value.action === "conversation-recording-arm") {
      return Response.json({ error: { message: "New conversation recordings are unavailable in account gateway mode." } }, { status: 409, headers });
    }
    if (gateway && (value.action === "update-apply" || value.action === "update-rollback")) {
      return Response.json({ error: { message: "Managed release activation is unavailable in account gateway mode. Use the host rollout guide." } }, { status: 409, headers });
    }
    if (gateway && value.action === "key-mode") {
      return Response.json({ error: { message: "Account gateway mode always requires an application key." } }, { status: 409, headers });
    }
    const recorder = activity.sources.conversationRecorder;
    if (value.action === "conversation-recording-status") return Response.json(recorder.status(), { headers });
    if (value.action === "conversation-recording-arm") return Response.json(recorder.arm(value.model), { headers });
    if (value.action === "conversation-recording-stop") return Response.json(recorder.stop(), { headers });
    if (value.action === "conversation-recording-export") return Response.json({ recording: recorder.exportData() }, { headers });
    if (value.action === "conversation-recording-replay") {
      const recording = recorder.exportData();
      return Response.json({ replay: recording ? replayRecording(recording) : null, recordingStartedAt: recording?.startedAt ?? null }, { headers });
    }
    if (gateway && (value.action === "profile-set" || value.action === "profile-remove")) {
      return Response.json({ error: { message: "Manage application defaults under Account routing in gateway mode." } }, { status: 409, headers });
    }
    if(value.action==='profile-list')return Response.json(new ClientProfiles(dirname(keys.path)).snapshot(keys),{headers});
    if(value.action==='profile-set'||value.action==='profile-remove')return Response.json(new ClientProfiles(dirname(keys.path)).set(value.keyId,value.action==='profile-set'?value.model:null,keys),{headers});
    if (value.action === "admin-password") { await access.password.set(value.password); return Response.json({ updated: true, sessionsRevoked: true }, { headers: { ...headers, "Set-Cookie": operatorCookie(req) } }); }
    if (value.action === "admin-logout") {
      access.password.logout(operatorCredential(req));
      return Response.json({ locked: true }, { headers: req.headers.get("x-m365-operator") === DASHBOARD_OPERATOR ? { ...headers, "Set-Cookie": operatorCookie(req) } : headers });
    }
    if (value.action === "admin-revoke") { access.password.revokeAll(); return Response.json({ sessionsRevoked: true }, { headers: { ...headers, "Set-Cookie": operatorCookie(req) } }); }
    if (value.action === "export-create") return Response.json(historyDownloads.create(activity.sources.exportCursor(value.query), value.format), { headers });
    if (value.action === "backup-list") return Response.json(activity.sources.backupStore().list(value.offset), { headers });
    if (value.action === "backup-download") return Response.json(await backupDownloads.create(activity.sources.backupStore(), value.id), { headers });
    if (value.action === "backup-schedule-status") return Response.json(activity.sources.backups.snapshot(value.offset), { headers });
    if (value.action === "backup-schedule-configure") return Response.json(activity.sources.backups.configure(value.settings), { headers });
    if (value.action === "backup-create") return Response.json(await activity.sources.backupStore().create(), { status: 201, headers });
    if (value.action === "backup-verify") return Response.json(await activity.sources.backupStore().restore(value.id), { headers });
    if (value.action === "unlock") return Response.json({ unlocked: true }, { headers });
    if (value.action === "notifications-status") return Response.json(activity.sources.alerts.notifications.snapshot(value.offset), { headers });
    if (value.action === "notifications-save") return Response.json(activity.sources.alerts.notifications.save(value.destination, value.id), { headers });
    if (value.action === "notifications-enable") return Response.json(activity.sources.alerts.notifications.enable(value.id, value.enabled), { headers });
    if (value.action === "notifications-remove") return Response.json(activity.sources.alerts.notifications.remove(value.id), { headers });
    if (value.action === "notifications-preview") return Response.json(activity.sources.alerts.notifications.preview(value.id), { headers });
    if (value.action === "notifications-test") return Response.json(activity.sources.alerts.notifications.test(value.id), { status: 202, headers });
    if (value.action === "alerts-configure") return Response.json(activity.sources.alerts.configure(value.settings), { headers });
    if (value.action === "alerts-acknowledge") return Response.json(activity.sources.alerts.acknowledge(value.id), { headers });
    if (value.action === "alerts-history") return Response.json(activity.sources.alerts.snapshot(value.offset), { headers });
    if (value.action === "key-create") return Response.json(keys.create(value.label), { status: 201, headers });
    if (value.action === "key-rename") { keys.rename(value.id, value.label); return Response.json({ updated: true }, { headers }); }
    if (value.action === "key-revoke") { keys.revoke(value.id); return Response.json({ updated: true }, { headers }); }
    if (value.action === "key-mode") { keys.mode(value.required); return Response.json({ updated: true, required: keys.status().required }, { headers }); }
    return Response.json(await serviceCommand(value.action, activity, "version" in value?value.version:undefined), { status: ["restart","update-apply","update-rollback","update-stage"].includes(value.action) ? 202 : 200, headers });
  } catch (error) {
    if (value.action.startsWith("model-routes-")) {
      return Response.json({ error: { message: error instanceof ModelRouteReloadError ? error.message : "Could not reload model-routes.json. Check the host configuration before trying again." } }, { status: 409, headers });
    }
    if (value.action.startsWith("conversation-recording-")) return Response.json({ error: { message: "Recording operation failed. Stop any active recording and check local storage before trying again." } }, { status: 409, headers });
    if(value.action.startsWith("profile-"))return Response.json({error:{message:"Profile operation failed. Choose an active named key and registered model; check host profile storage."}},{status:409,headers});
    if(value.action.startsWith("update-"))return Response.json({error:{message:"Update operation failed. Check the published platform assets, selected source, verified staged release, update lock and host storage. The current process was preserved unless a handoff was already accepted."}},{status:409,headers});
    if (value.action.startsWith("notifications-")) return Response.json({ error: { type: "notification_operation_failed", message: "Notification operation failed. Check the selected destination, complete configuration, enablement, one-minute test cooldown and host storage. Saving or previewing never sends a message." } }, { status: 409, headers });
    if (value.action.startsWith("backup-") || value.action === "export-create") {
      historyLog.error(diagnosticText(error instanceof Error ? error.message : "History operation failed"));
      const message = value.action === "backup-verify" ? "Backup verification failed. It may be missing, incomplete, corrupt or unsupported. Nothing was restored."
        : value.action === "export-create" ? "Export could not start. At most four downloads can be pending/active; check history storage and retry after existing downloads finish."
        : "Backup operation failed. Check free disk space, database access and history-operation locks; refresh the inventory before retrying.";
      return Response.json({ error: { type: "history_operation_failed", message } }, { status: 409, headers });
    }
    // Never echo validation input, filesystem paths or command output to remote clients.
    return Response.json({ error: { message: error instanceof z.ZodError ? "Invalid key label." : "Operation failed. Check the host configuration and service logs; no credentials are included here." } }, { status: 409, headers });
  }
}
