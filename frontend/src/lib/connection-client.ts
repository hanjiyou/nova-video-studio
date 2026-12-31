'use client';
import { generateUUID } from '@/lib/uuid';
export type TransportRoute = 'cn' | 'com';
export type ConnectionProvider = 'opensosen' | 'toapis' | 'openai-compatible';
/** Optional only for summaries returned by an older host. */
export interface ConnectionRouteFields {
  routeSupported?: boolean; route?: TransportRoute | null; routeRevision?: number | null;
}
export interface ConnectionSummary extends ConnectionRouteFields {
  connectionId: string;
  connectionVersionId: string;
  displayName: string;
  baseUrl: string;
  provider: string;
  protocol: 'openai';
  hasCredential: boolean;
  credentialState: 'ready' | 'missing' | 'unavailable';
  validationState: string;
  lastCheckedAt: string | null;
  lastSuccessAt: string | null;
  modelsFetchedAt: string | null;
  errorCode: string | null;
  defaultImageModel: string;
  defaultVideoModel: string;
  isDefault: boolean;
  isImageDefault?: boolean;
  isVideoDefault?: boolean;
  supportsImage?: boolean;
  supportsVideo?: boolean;
  activeTaskCount?: number;
  historicalTaskCount?: number;
}
export interface PurposeDefaultSlot {
  connectionId: string | null;
  connectionVersionId: string | null;
  model: string | null;
}
export interface PurposeDefaults {
  revision: number;
  explicit: boolean;
  image: PurposeDefaultSlot;
  video: PurposeDefaultSlot;
  updatedAt: string | null;
}
export interface ConnectionWorkspace {
  connection: ConnectionSummary | null;
  connections: ConnectionSummary[];
  purposeDefaults: PurposeDefaults;
}
export interface SaveConnectionInput {
  connectionId?: string;
  expectedVersionId?: string;
  displayName?: string;
  baseUrl?: string;
  provider?: ConnectionProvider;
  /** Transient save input only. Never written to browser storage. */
  apiKey?: string;
  defaultImageModel?: string;
  defaultVideoModel?: string;
  route?: TransportRoute;
  expectedRouteRevision?: number;
}
export interface SavePurposeDefaultsInput {
  expectedRevision: number;
  imageConnectionId: string | null;
  imageModel: string | null;
  videoConnectionId: string | null;
  videoModel: string | null;
  expectedImageVersionId?: string;
  expectedVideoVersionId?: string;
  enableHiddenImageModel?: boolean;
  enableHiddenVideoModel?: boolean;
  expectedImageDisplayRevision?: number;
  expectedVideoDisplayRevision?: number;
}
export interface PurposeDefaultsResult {
  ok: boolean;
  purposeDefaults?: PurposeDefaults;
  connections?: ConnectionSummary[];
  code?: string;
}
export interface RemoveConnectionInput {
  connectionId: string;
  expectedVersionId: string;
  allowActiveTasks?: boolean;
}
export interface RemoveConnectionResult {
  ok: boolean;
  removed?: boolean;
  connectionId?: string;
  purposeDefaults?: PurposeDefaults;
  connections?: ConnectionSummary[];
  code?: string;
}
export interface ConnectionVersionInput { connectionId: string; expectedVersionId: string }
export interface ConnectionResult { ok: boolean; connection?: ConnectionSummary; code?: string }
export interface CapabilitySummary {
  capabilityVersionId: string; provider: string; baseUrl: string; model: string; mode: string; protocol: string;
  parameters: Record<string, unknown>; evidenceLevel: string; evidenceVersion: string; isCurrent?: boolean; configurationCurrent?:boolean;
  evidence: { sourceIds: string[]; applicationVerified: boolean; referenceSemantics?: string; submissionPolicy?: string; supplierMaximumReferences?: number | null; configuredProtocol?: string; submissionEnabled?: boolean; pricingVersion?: string };
}
export interface ModelDisplaySettings {
  revision: number;
  imageModels: string[];
  videoModels: string[];
  defaultImageModel: string | null;
  defaultVideoModel: string | null;
  pricingGroup: string | null;
}
export interface ToapisDynamicPrice {
  chargeType: string | null;
  unit: string | null;
  priceBasis: string | null;
  group: string | null;
  unitPrice: string | null;
  inputUnitPrice: string | null;
  inputImageUnitPrice: string | null;
  freeInputImageCount: number | null;
  conditions: Record<string, string | number | boolean> | null;
  unsupportedStructure?: boolean;
  unsupportedConditions?: boolean;
  polluted?: boolean;
}
export interface ToapisBalance {
  creditsPerUsd: number | null;
  account: {
    remainCredits: number | null;
    usedCredits: number | null;
    remainBalance: number | null;
    usedBalance: number | null;
  };
  key: {
    remainCredits: number | null;
    usedCredits: number | null;
    unlimited: boolean | null;
  };
}
export interface ToapisUsageToday {
  start: string;
  end: string;
  count: number | null;
  costUsd: number | null;
  credits: number | null;
  models: Array<{
    model: string;
    count: number | null;
    credits: number | null;
    costUsd: number | null;
  }>;
}
export interface ToapisAccountSnapshot {
  connectionVersionId: string;
  stale: boolean;
  cached: boolean;
  balance: ToapisBalance | null;
  usageToday: ToapisUsageToday | null;
  fetchedAt: string | null;
  balanceFetchedAt?: string | null;
  usageFetchedAt?: string | null;
  usageDateKey?: string | null;
  usageRolledOver?: boolean;
  balanceError: string | null;
  usageError: string | null;
  cnyPerCreditRef: number;
}
export interface ToapisModelDocs {
  model: string;
  sourceUrl: string | null;
  language: string | null;
  stale: boolean;
  notice: string | null;
  markdown: string;
  truncated?: boolean;
}
export interface ToapisModelDocsResponse {
  connectionVersionId: string;
  model: string;
  stale: boolean;
  cached: boolean;
  docs: ToapisModelDocs | null;
  fetchedAt: string | null;
}
export interface ConnectionModels extends ConnectionRouteFields {
  videoRules?: Record<string, import('./workbench-model-catalog').VideoRule>;
  videoRuleVersion?: string;
  displaySettings?: ModelDisplaySettings;
  pricingGroups?: string[];
  validationState?: string;
  catalogSource?: 'mcp' | 'http_fallback' | 'none' | 'http';
  mcpCatalogError?: string | null;
  toapisCreditsPerUsd?: number | null;
  transportEvidence?: 'generation_unverified' | 'see_capability_evidence';
  connectionVersionId: string; modelsFetchedAt: string | null;
  models: Array<{
    model: string;
    visibility: 'visible' | 'absent' | 'unknown';
    categories?: string[];
    authorizedCategories?: string[];
    classificationSource?: string;
    endpointTypes?: string[];
    custom?: boolean;
    submissionEnabled?: boolean;
    submissionEnabledByKind?: {image:boolean;video:boolean};
    submissionReasonByKind?: {image:string|null;video:string|null};
    historical?: boolean;
    docsAvailable?: boolean;
    dynamicPrices?: ToapisDynamicPrice[] | null;
    priceCurrency?: string | null;
    dynamicPricesByKind?: { video: ToapisDynamicPrice[] | null; image: ToapisDynamicPrice[] | null };
    priceCurrencyByKind?: { video: string | null; image: string | null };
  }>;
  refreshError?: string | null;
  modelSettings?: Record<string,{categories?: string[];custom?: boolean;defaultSeconds?: number}>;
  capabilities: CapabilitySummary[];
}
export interface ConnectionCheck extends Partial<ConnectionModels> {
  stale: boolean; cached: boolean; connection?: ConnectionSummary;
}
export const isDesktopConnectionMode = () => typeof window !== 'undefined' && Boolean(window.novaDesktop);
export function currentLocalDateKey(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}
async function read<T>(route: string, options?: RequestInit): Promise<T> {
  const response = await fetch(route, {cache: 'no-store', ...options});
  const value = await response.json();
  if (!response.ok) throw new Error(value.code || 'CONNECTION_OPERATION_FAILED');
  return value as T;
}
export function derivePurposeDefaults(connection: ConnectionSummary | null): PurposeDefaults {
  const empty: PurposeDefaultSlot = { connectionId: null, connectionVersionId: null, model: null };
  if (!connection) return { revision: 0, explicit: false, image: { ...empty }, video: { ...empty }, updatedAt: null };
  const imageSupported = connection.provider !== 'toapis';
  return {
    revision: 0,
    explicit: false,
    image: imageSupported ? { connectionId: connection.connectionId, connectionVersionId: connection.connectionVersionId, model: connection.defaultImageModel || null } : { ...empty },
    video: { connectionId: connection.connectionId, connectionVersionId: connection.connectionVersionId, model: connection.defaultVideoModel || null },
    updatedAt: null,
  };
}
export async function getConnectionWorkspace(): Promise<ConnectionWorkspace> {
  const raw = await read<{ connection: ConnectionSummary | null; connections?: ConnectionSummary[]; purposeDefaults?: PurposeDefaults }>('/api/nova/connections/current');
  const connection = raw.connection ?? null;
  const connections = Array.isArray(raw.connections) ? raw.connections : connection ? [connection] : [];
  const purposeDefaults = raw.purposeDefaults ?? derivePurposeDefaults(connection);
  return { connection, connections, purposeDefaults };
}
export async function getConnections(): Promise<{ connections: ConnectionSummary[]; currentConnection: ConnectionSummary | null; purposeDefaults: PurposeDefaults }> {
  const raw = await read<{ connections: ConnectionSummary[]; currentConnection: ConnectionSummary | null; purposeDefaults?: PurposeDefaults }>('/api/nova/connections');
  return { connections: raw.connections, currentConnection: raw.currentConnection, purposeDefaults: raw.purposeDefaults ?? derivePurposeDefaults(raw.currentConnection) };
}
export async function getCurrentConnection(): Promise<ConnectionSummary | null> {
  return (await read<{connection: ConnectionSummary | null}>('/api/nova/connections/current')).connection;
}
export const getConnection = (connectionId: string) => read<{connection: ConnectionSummary}>('/api/nova/connections/' + encodeURIComponent(connectionId)).then(value => value.connection);
/** Connection identity stays fixed when only the transport route changes. */
export function sameConnectionTransport(connection: ConnectionSummary, value: ConnectionModels): boolean {
  return value.connectionVersionId === connection.connectionVersionId && (connection.routeRevision == null || (value.routeRevision === connection.routeRevision && value.route === connection.route));
}
export function isPurposeSlotUsable(
  connection: ConnectionSummary | null | undefined,
  catalog: ConnectionModels | null | undefined,
  modelName: string | null | undefined,
  kind: 'image' | 'video',
): boolean {
  if (!connection || !modelName) return false;
  if (!connection.hasCredential || connection.credentialState !== 'ready' || connection.validationState !== 'verified') return false;
  if (kind === 'image' && (connection.supportsImage === false || connection.provider === 'toapis')) return false;
  if (!catalog || !sameConnectionTransport(connection, catalog)) return true;
  const item = catalog.models.find(m => m.model === modelName);
  if (!item || item.visibility !== 'visible') return false;
  if (!(item.categories || []).includes(kind)) return false;
  if (item.submissionEnabledByKind ? !item.submissionEnabledByKind[kind] : item.submissionEnabled === false) return false;
  const display = catalog.displaySettings;
  if (display && display.revision > 0) {
    const listKey = kind === 'image' ? 'imageModels' : 'videoModels';
    if (!display[listKey].includes(modelName)) return false;
  }
  return true;
}
export const getConnectionModels = (connectionId: string) => read<ConnectionModels>('/api/nova/connections/' + encodeURIComponent(connectionId) + '/models');
export const checkConnection = (connection: ConnectionSummary, force = false, reason = 'manual') => read<ConnectionCheck>('/api/nova/connections/' + encodeURIComponent(connection.connectionId) + '/check', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({connectionVersionId: connection.connectionVersionId, ...(connection.routeRevision != null ? {expectedRouteRevision: connection.routeRevision} : {}), force, ...(reason==='manual'?{}:{reason})})});
export async function saveConnection(input: SaveConnectionInput): Promise<ConnectionSummary> {
  const transient = {...input};
  try {
    const result = await window.novaDesktop?.saveConnection(transient);
    if (!result?.ok || !result.connection) throw new Error(result?.code || 'CONNECTION_SERVICE_NOT_READY');
    return result.connection;
  } finally { delete transient.apiKey; }
}
export async function clearConnectionCredential(input: ConnectionVersionInput): Promise<ConnectionSummary> {
  const result = await window.novaDesktop?.clearConnectionCredential(input);
  if (!result?.ok || !result.connection) throw new Error(result?.code || 'CONNECTION_SERVICE_NOT_READY');
  return result.connection;
}
export async function selectConnection(input: ConnectionVersionInput): Promise<ConnectionSummary> {
  const result = await window.novaDesktop?.selectConnection(input);
  if (!result?.ok || !result.connection) throw new Error(result?.code || 'CONNECTION_SERVICE_NOT_READY');
  return result.connection;
}
export async function savePurposeDefaults(input: SavePurposeDefaultsInput): Promise<{ purposeDefaults: PurposeDefaults; connections: ConnectionSummary[] }> {
  const result = await window.novaDesktop?.savePurposeDefaults?.(input);
  if (!result?.ok || !result.purposeDefaults || !result.connections) throw new Error(result?.code || 'CONNECTION_SERVICE_NOT_READY');
  return { purposeDefaults: result.purposeDefaults, connections: result.connections };
}
export async function removeConnection(input: RemoveConnectionInput): Promise<{ removed: boolean; connectionId: string; purposeDefaults: PurposeDefaults; connections: ConnectionSummary[] }> {
  const result = await window.novaDesktop?.removeConnection?.(input);
  if (!result?.ok || !result.purposeDefaults || !result.connections) throw new Error(result?.code || 'CONNECTION_SERVICE_NOT_READY');
  return { removed: Boolean(result.removed), connectionId: result.connectionId || input.connectionId, purposeDefaults: result.purposeDefaults, connections: result.connections };
}
const desktopIntents = new WeakMap<object, Promise<{localRequestId: string; connectionVersionId: string}>>();
/** Image and plugin/video clients share a stable local intent and immutable connection.
 * Reuse the input object or supply localRequestId when explicitly retrying a lost local ACK.
 * This local identifier is never an upstream idempotency guarantee.
 */
export async function desktopTaskPayload<T extends object>(input: T): Promise<Omit<T, 'apiKey' | 'baseUrl' | 'protocol'>> {
  const payload = {...input} as Record<string, unknown>;
  delete payload.apiKey; delete payload.baseUrl; delete payload.protocol; delete payload.credentialRef;
  let intent = desktopIntents.get(input);
  if (!intent) {
    intent = (async () => {
      const localRequestId = typeof payload['localRequestId'] === 'string' ? payload['localRequestId'] : generateUUID();
      if (typeof payload['connectionVersionId'] === 'string') return { localRequestId, connectionVersionId: payload['connectionVersionId'] };
      const connection = await getCurrentConnection();
      if (!connection?.hasCredential || connection.credentialState !== 'ready') throw new Error('请先保存可用的连接凭据。');
      return { localRequestId, connectionVersionId: connection.connectionVersionId };
    })();
    desktopIntents.set(input, intent);
    void intent.catch(() => desktopIntents.delete(input));
  }
  const fixed = await intent;
  payload['localRequestId'] ??= fixed.localRequestId;
  payload['connectionVersionId'] ??= fixed.connectionVersionId;
  return payload as Omit<T, 'apiKey' | 'baseUrl' | 'protocol'>;
}

export const saveModelSettings = (connection: ConnectionSummary, fields: {model:string;categories?:string[]|null;custom?:boolean;defaultSeconds?:number}) => read<ConnectionModels>('/api/nova/connections/'+encodeURIComponent(connection.connectionId)+'/model-settings',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({connectionVersionId:connection.connectionVersionId,...fields})});

/** Public fixed-per-image numbers; no currency or account-group inference. */
export interface ConnectionPricing {
  connectionVersionId: string; route: TransportRoute | null; routeRevision: number | null;
  model: string; group: string | null; displayRevision?: number; stale: boolean; cached: boolean; reason: string | null;
  estimate: { perImage: number } | null;
}
export const getConnectionPricing = (connectionId: string, signal?: AbortSignal, model?: string) =>
  read<ConnectionPricing>('/api/nova/connections/' + encodeURIComponent(connectionId) + '/pricing' + (model ? '?model=' + encodeURIComponent(model) : ''), { signal });
export const getToapisAccount = (connectionId: string, refresh = false, signal?: AbortSignal) =>
  read<ToapisAccountSnapshot>('/api/nova/connections/' + encodeURIComponent(connectionId) + '/toapis/account' + (refresh ? '?refresh=1' : ''), { signal });
export const getToapisModelDocs = (connectionId: string, model: string, refresh = false, signal?: AbortSignal) =>
  read<ToapisModelDocsResponse>('/api/nova/connections/' + encodeURIComponent(connectionId) + '/toapis/docs?model=' + encodeURIComponent(model) + (refresh ? '&refresh=1' : ''), { signal });
export const getModelDisplay = (connectionId: string) => read<ConnectionModels>('/api/nova/connections/' + encodeURIComponent(connectionId) + '/model-display');
export const saveModelDisplay = (connection: ConnectionSummary, value: ModelDisplaySettings, options?: { displayOnly?: boolean }) => read<ConnectionModels>('/api/nova/connections/' + encodeURIComponent(connection.connectionId) + '/model-display', {
  method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
    connectionVersionId: connection.connectionVersionId, expectedRouteRevision: connection.routeRevision ?? null,
    expectedRevision: value.revision, imageModels: value.imageModels, videoModels: value.videoModels,
    defaultImageModel: value.defaultImageModel, defaultVideoModel: value.defaultVideoModel, pricingGroup: value.pricingGroup,
    ...(options?.displayOnly ? { displayOnly: true } : {}),
  }),
});
